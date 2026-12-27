/**
 * F07A Xiaohongshu/Rednote browser acquisition.
 *
 * Evidence (2026-11-06, anonymous Chromium 156, fresh context):
 *   - https://www.rednote.com/ (home) returned 200 and a page state whose
 *     feed.feeds array held 35 note cards in native order.
 *   - A card opened through its own /explore/<id>?xsec_source=pc_feed&xsec_token=...
 *     target returned 200 and note.noteDetailMap[<id>].note with images/video.
 *   - Later repeated browsing from the same host was answered with
 *     /website-login/error?error_code=300012 ("当前网络存在风险"), and the F05
 *     note URL answered error_code=300031 ("当前笔记暂时无法浏览"). Neither is
 *     treated as deletion, logout or an empty page here.
 *
 * This module only navigates and reads the page's own state. It never clicks,
 * types, logs in, writes to an account or downloads media bytes.
 */
import { chromium, type Page } from 'playwright';
import { config } from '../../core/config.js';
import type { Deadline } from '../../core/deadline.js';
import { AppError } from '../../core/errors.js';
import { logger } from '../../core/logger.js';
import { observeXhsOperation, type XhsOwnedOperations, type XhsBusinessObserver } from './owned.js';
import { retainSessionLeaseRoot, type SessionLease } from '../../core/session.js';
import { classifyXhsInput } from './refs.js';

const NOTE_ID = /^[0-9a-f]{24}$/;
const HOME_URL = 'https://www.rednote.com/';
const DEFAULT_STATE_WAIT_MS = 12_000;

export interface XhsPageFailure {
  code: 'login_required' | 'risk_control' | 'not_found' | 'parse_failed' | 'network_error' | 'timeout';
  message: string;
  hint: string;
  facts: Record<string, unknown>;
}

/**
 * Classify a final page URL that is an error/login route. A plain note URL, even
 * one that later renders a login prompt, is not a failure here.
 */
export function classifyXhsFinalUrl(finalUrl: string): XhsPageFailure | undefined {
  let url: URL;
  try { url = new URL(finalUrl); } catch { return undefined; }
  const errorCode = url.searchParams.get('error_code');
  const errorMessage = url.searchParams.get('error_msg') ?? undefined;
  const redirectPath = url.searchParams.get('redirectPath') ?? undefined;
  const onLoginRoute = /^\/(?:login|website-login)(?:\/|$)/.test(url.pathname);
  const onErrorRoute = /^\/website-login\/error(?:\/|$)/.test(url.pathname) || /^\/404(?:\/|$)/.test(url.pathname);
  if (!onLoginRoute && !onErrorRoute && errorCode === null) return undefined;
  const facts: Record<string, unknown> = { finalUrl, errorCode, errorMessage, redirectPath };
  if (errorCode === '300012') {
    return { code: 'risk_control', message: '平台返回当前网络存在风险（error_code=300012）', hint: '匿名浏览器访问被平台风控拦截；这不等于内容删除或登录失效。可稍后重试或更换网络，不要自动重试。', facts };
  }
  if (errorCode === '300031') {
    return { code: 'not_found', message: '平台返回当前笔记暂时无法浏览（error_code=300031）', hint: '平台未说明原因，不代表已删除；若持有该笔记的分享链接可改用分享链接读取。', facts };
  }
  if (onLoginRoute && !onErrorRoute) {
    return { code: 'login_required', message: '平台要求登录（/login 或 /website-login）', hint: '搜索与评论需要已授权的专用账号；匿名路径不提供。', facts };
  }
  if (errorCode !== null) {
    return { code: 'parse_failed', message: '平台未知错误页（error_code=' + errorCode + '）', hint: '保留平台返回的 error_code/error_msg；不要推断删除、无结果或未登录。', facts };
  }
  return { code: 'parse_failed', message: '页面落到未知错误路由', hint: '保留原始 URL 供核对。', facts };
}

export function noteIdFromUrl(raw: string): string | undefined {
  try {
    const match = /^\/(?:explore|discovery\/item)\/([0-9a-f]{24})\/?$/.exec(new URL(raw).pathname);
    return match ? match[1] : undefined;
  } catch { return undefined; }
}

export interface XhsNoteTarget { url: string; expectedNoteId?: string }

/** Turn a caller-supplied note id, note URL or share short link into one navigation target. */
export function noteTargetFromInput(input: string): XhsNoteTarget {
  const raw = typeof input === 'string' ? input.trim() : '';
  if (!raw) throw new AppError('invalid_argument', '需要小红书笔记 ID、笔记 URL 或分享链接');
  if (NOTE_ID.test(raw)) return { url: 'https://www.rednote.com/explore/' + raw, expectedNoteId: raw };
  const classified = classifyXhsInput(raw);
  if (classified.kind === 'share') return { url: classified.url };
  return { url: raw, expectedNoteId: classified.value.id };
}

/** Minimal page surface used here; the real Playwright Page satisfies it. */
export interface XhsPageLike {
  goto(url: string, options: { waitUntil: 'domcontentloaded'; timeout: number }): Promise<{ status(): number } | null>;
  waitForTimeout(ms: number): Promise<void>;
  url(): string;
  evaluate<T>(fn: (...args: any[]) => T, arg?: unknown): Promise<T>;
}

interface NoteProbe { href: string; ids: string[]; entry: unknown | null; loginForm: boolean }
interface FeedProbe { href: string; feed: unknown | null; loginForm: boolean }

/** Never carry an access token or share credential into a public source URL. */
export function publicPageUrl(raw: string): string {
  try {const url=new URL(raw);const share=/^(?:www\.)?xhslink\.(?:cn|com)$/.test(url.hostname);return url.origin+(share?(url.pathname.startsWith('/o/')?'/o/[REDACTED]':url.pathname==='/'?'/':'/[REDACTED-ACCESS-PATH]'):url.pathname);}catch{return '[unavailable-url]';}
}

function redactUrlSecrets(text: string): string {
  return text
    .replace(/https?:\/\/[^\s\"'<>]+/gi, value => publicPageUrl(value))
    .replace(/([?&])xsec_token=[^&\s]*/gi, '$1xsec_token=<redacted>')
    .replace(/"xsecToken"\s*:\s*"[^"]*"/g, '"xsecToken":"<redacted>"');
}

function factText(facts: Record<string, unknown>): string {
  const parts = Object.entries(facts)
    .filter(([, value]) => value !== undefined && value !== null)
    .map(([key, value]) => key + '=' + (['finalUrl','redirectPath'].includes(key) && typeof value === 'string' ? (value.startsWith('http') ? publicPageUrl(value) : value.split('?')[0]) : redactUrlSecrets(typeof value === 'string' ? value : JSON.stringify(value))));
  return parts.length > 0 ? '观察事实: ' + parts.join('; ').slice(0, 500) : '';
}

function toAppError(failure: XhsPageFailure,observeBusiness?:XhsBusinessObserver): AppError {
  observeBusiness?.({kind:'classified_failure',code:failure.code,source:'note_page'});
  const facts = factText(failure.facts);
  return new AppError(failure.code, failure.message, { hint: facts ? failure.hint + ' ' + facts : failure.hint });
}

function navigationError(cause: unknown): AppError {
  const text = cause instanceof Error ? cause.message : String(cause);
  if (/Timeout|timeout/i.test(text)) return new AppError('timeout', '小红书页面加载超时', { hint: '页面在预算内未完成导航；可显式提高 preset/timeout_ms 后重试。', cause });
  return new AppError('network_error', '小红书页面导航失败: ' + redactUrlSecrets(text.split('\n')[0]!), { cause });
}

async function waitForProbe<T>(page: XhsPageLike, probe: () => Promise<T>, ready: (value: T) => boolean, href: (value: T) => string, budgetMs: number,observeBusiness?:XhsBusinessObserver): Promise<T> {
  const startedAt = Date.now();
  for (;;) {
    const value = await probe();
    const failure = classifyXhsFinalUrl(href(value));
    if (failure) throw toAppError(failure,observeBusiness);
    if (ready(value)) return value;
    if (Date.now() - startedAt >= budgetMs) return value;
    await page.waitForTimeout(500);
  }
}

/** Read the note state for exactly one note from the live page. Never guesses from another note. */
export async function acquireNoteState(page: XhsPageLike, target: XhsNoteTarget, options: { deadline?: Deadline; stateWaitMs?: number; observeBusiness?:XhsBusinessObserver } = {}): Promise<{ state: unknown; noteId: string; pageUrl: string; collectedAt: string; loginForm: boolean }> {
  const remaining = () => options.deadline ? options.deadline.remaining() : 45_000;
  let status: number | null = null;
  try {
    const response = await page.goto(target.url, { waitUntil: 'domcontentloaded', timeout: Math.max(1, remaining()) });
    status = response ? response.status() : null;
  } catch (cause) { throw navigationError(cause); }
  const budget = Math.min(options.stateWaitMs ?? DEFAULT_STATE_WAIT_MS, Math.max(1, remaining()));
  const probe = () => page.evaluate<NoteProbe>((expected?: string) => {
    const win = window as unknown as { __INITIAL_STATE__?: { note?: { noteDetailMap?: Record<string, unknown>; noteDetail?: Record<string, unknown> } } };
    const noteRoot = win.__INITIAL_STATE__ ? win.__INITIAL_STATE__.note : undefined;
    const unref = (v: any): any => v && typeof v === 'object' && 'value' in v ? v.value : v;
    const map = noteRoot ? unref(noteRoot.noteDetailMap ?? noteRoot.noteDetail) : undefined;
    const ids = map ? Object.keys(map).filter(key => /^[0-9a-f]{24}$/.test(key)) : [];
    const id = expected && ids.includes(expected) ? expected : ids[0];
    let entry: unknown | null = null;
    try { const value = id && map ? unref(map[id]) : undefined; entry = value?.note ? { note: JSON.parse(JSON.stringify(unref(value.note))) } : null; } catch { entry = null; }
    return { href: location.href, ids, entry, loginForm: Boolean(document.querySelector('input[type=password], [class*="login"], [class*="Login"]')) };
  }, target.expectedNoteId);
  const expected = target.expectedNoteId;
  const observed = await waitForProbe(page, probe, value => value.entry !== null && (expected === undefined || value.ids.includes(expected)), value => value.href, budget,options.observeBusiness);
  const requested = expected ?? noteIdFromUrl(observed.href) ?? (observed.ids.length === 1 ? observed.ids[0] : undefined);
  if (!requested || !observed.entry || !observed.ids.includes(requested)) {
    if (observed.entry && observed.ids.length > 0 && !requested) throw new AppError('parse_failed', '页面状态含多个笔记，无法确定请求目标', { hint: '请传笔记 ID 或带 token 的笔记 URL。' });
    throw new AppError('parse_failed', '页面已加载但未取得请求笔记的页面状态', { hint: '可能被登录提示或客户端渲染覆盖；不要当作删除。' + factText({ finalUrl: observed.href, noteIds: observed.ids, status }) });
  }
  return {
    state: { note: { noteDetailMap: { [requested]: observed.entry } } },
    noteId: requested,
    pageUrl: observed.href,
    collectedAt: new Date().toISOString(),
    loginForm: observed.loginForm,
  };
}

/** Read the observed home-feed batch from the live page. Never scrolls or paginates. */
export async function acquireFeedState(page: XhsPageLike, options: { deadline?: Deadline; stateWaitMs?: number } = {}): Promise<{ feed: unknown; pageUrl: string; collectedAt: string; loginForm: boolean }> {
  const remaining = () => options.deadline ? options.deadline.remaining() : 45_000;
  let status: number | null = null;
  try {
    const response = await page.goto(HOME_URL, { waitUntil: 'domcontentloaded', timeout: Math.max(1, remaining()) });
    status = response ? response.status() : null;
  } catch (cause) { throw navigationError(cause); }
  const budget = Math.min(options.stateWaitMs ?? DEFAULT_STATE_WAIT_MS, Math.max(1, remaining()));
  const probe = () => page.evaluate<FeedProbe>(() => {
    const win = window as unknown as { __INITIAL_STATE__?: { feed?: Record<string, unknown> } };
    const feed = win.__INITIAL_STATE__ ? win.__INITIAL_STATE__.feed : undefined;
    const unref = (v: any): any => v && typeof v === 'object' && 'value' in v ? v.value : v;
    const kept = feed ? {
      feeds: unref(feed.feeds),
      query: unref(feed.query),
      currentChannel: unref(feed.currentChannel),
      validIds: unref(feed.validIds),
      isFirstSuccessFetched: unref(feed.isFirstSuccessFetched),
      ssrRequestStatus: unref(feed.ssrRequestStatus),
    } : null;
    let copy: unknown | null = null;
    try { copy = kept ? JSON.parse(JSON.stringify(kept)) : null; } catch { copy = null; }
    return { href: location.href, feed: copy, loginForm: Boolean(document.querySelector('input[type=password], [class*="login"], [class*="Login"]')) };
  });
  const isReady = (value: FeedProbe) => {
    const feed = value.feed as { feeds?: unknown } | null;
    return Boolean(feed && Array.isArray(feed.feeds) && feed.feeds.length > 0);
  };
  const observed = await waitForProbe(page, probe, isReady, value => value.href, budget);
  if (!observed.feed) throw new AppError('parse_failed', '页面已加载但未取得首页推荐页面状态', { hint: '可能被登录提示或客户端渲染覆盖；不要当作空列表。' + factText({ finalUrl: observed.href, status }) });
  return { feed: observed.feed, pageUrl: observed.href, collectedAt: new Date().toISOString(), loginForm: observed.loginForm };
}

/** Navigation-before-read boundary for SSR-only note/home operations. */
export async function installXhsSsrReadBoundary(page:Page, stopped:()=>boolean=()=>false,owner?:XhsOwnedOperations):Promise<void>{
 await observeXhsOperation(owner,()=>page.route('**/*',route=>observeXhsOperation(owner,async()=>{const r=route.request(),u=new URL(r.url());
  const transport=u.protocol==='https:'&&!u.username&&!u.password&&!u.port;
  const document=r.method()==='GET'&&r.resourceType()==='document'&&['www.rednote.com','rednote.com','www.xiaohongshu.com','xiaohongshu.com','xhslink.cn','xhslink.com','www.xhslink.cn','www.xhslink.com'].includes(u.hostname);
  const asset=r.method()==='GET'&&['script','stylesheet','font'].includes(r.resourceType())&&/(?:^|\.)xhscdn\.com$/.test(u.hostname);
  const configRead=u.hostname==='edith.xiaohongshu.com'&&((r.method()==='POST'&&u.pathname==='/api/sns/web/v1/config'&&!r.postData())||(r.method()==='GET'&&['/api/sns/web/v1/system/config','/api/sns/web/global/config'].includes(u.pathname)));
  if(!stopped()&&transport&&(document||asset||configRead))await route.continue();else await route.abort();
 })));
}
export interface XhsBrowserOptions { deadline?: Deadline; signal?: AbortSignal; lease?: SessionLease; launch?: typeof chromium.launch; cleanupMs?: number }

/** One fresh, isolated Chromium context per call; it is always closed before returning. */
export async function withXhsBrowser<T>(task: (page: Page) => Promise<T>, options: XhsBrowserOptions = {}): Promise<T> {
  if(options.signal?.aborted)throw new AppError('timeout','小红书调用已取消');
  const cleanupMs=options.cleanupMs??10_000;if(!Number.isFinite(cleanupMs)||cleanupMs<=0||cleanupMs>10_000)throw new AppError('invalid_argument','匿名清理预算无效');
  const launchMs=Math.min(options.deadline?.remaining()??30_000,30_000);
  const launch=options.launch??(settings=>chromium.launch(settings));
  let browser: Awaited<ReturnType<typeof chromium.launch>>|undefined,context:Awaited<ReturnType<Awaited<ReturnType<typeof chromium.launch>>['newContext']>>|undefined;
  let aborted=false,timer:ReturnType<typeof setTimeout>|undefined;let rejectStop!:(e:AppError)=>void;
  const stop=new Promise<never>((_,reject)=>{rejectStop=reject;});void stop.catch(()=>{});
  const cancel=()=>{aborted=true;rejectStop(new AppError('timeout','小红书调用已取消'));};
  const bounded=async<V>(p:Promise<V>,ms:number):Promise<V>=>{let t:ReturnType<typeof setTimeout>|undefined;try{return await Promise.race([p,new Promise<never>((_,reject)=>{t=setTimeout(()=>reject(new AppError('internal','小红书资源关闭未确认')),ms);})]);}finally{if(t)clearTimeout(t);}};
  options.signal?.addEventListener('abort',cancel,{once:true});const stages:Promise<void>[]=[],ownedOperations:XhsOwnedOperations=new Set();let launchPending=false,settledStages=0;
  const check=()=>{options.deadline?.remaining();if(aborted||options.signal?.aborted)throw new AppError('timeout','小红书调用已取消或超时');};
  const stage=async<V>(factory:()=>Promise<V>):Promise<V>=>{check();const p=observeXhsOperation(ownedOperations,()=>{check();return factory();});stages.push(p.then(()=>{settledStages++;},()=>{settledStages++;}));const value=await Promise.race([p,stop]);check();return value;};
  try{
    if(options.signal?.aborted)throw new AppError('timeout','小红书调用已取消');
    if(options.deadline)timer=setTimeout(()=>{aborted=true;rejectStop(new AppError('timeout','小红书调用超时'));},options.deadline.remaining());
    const opening=Promise.resolve().then(()=>{check();launchPending=true;return launch({headless:true,timeout:launchMs});});void opening.then(b=>{launchPending=false;if(aborted&&!browser)void observeXhsOperation(ownedOperations,()=>b.close()).catch(()=>{});},()=>{launchPending=false;});
    browser=await stage(()=>opening);
    if(aborted||options.signal?.aborted)throw new AppError('timeout','小红书调用已取消');options.deadline?.remaining();
    context=await stage(()=>browser!.newContext({locale:'zh-CN',timezoneId:'Asia/Shanghai',viewport:{width:1280,height:900},serviceWorkers:'block'}));
    const page=await stage(()=>context!.newPage());
    await stage(()=>installXhsSsrReadBoundary(page,()=>{try{check();return false;}catch{return true;}},ownedOperations));
    return await stage(()=>{check();return task(page);});
  }catch(e){if(e instanceof AppError)throw e;throw new AppError('network_error','小红书匿名浏览器操作未完成');}
  finally{
    aborted=true;if(timer)clearTimeout(timer);options.signal?.removeEventListener('abort',cancel);
    let cleanupPhase='launch-confirmation';
    try{
      // The owned Browser is the finalizer for all fresh contexts. A rejected
      // context.close must never skip the stronger browser.close attempt.
      if(launchPending&&!browser)throw new AppError('internal','匿名启动尚未结束');
      const cleanup=(async()=>{cleanupPhase='browser-close';if(browser)await observeXhsOperation(ownedOperations,()=>browser!.close());else if(context)await observeXhsOperation(ownedOperations,()=>context!.close());cleanupPhase='task-drain';await Promise.all(stages);while(ownedOperations.size)await Promise.allSettled([...ownedOperations]);cleanupPhase='confirmed';})();await bounded(cleanup,cleanupMs);
    }
    catch(error){logger.warn('xiaohongshu anonymous cleanup unconfirmed',{phase:cleanupPhase,stageCount:stages.length,settledStages,browserConnected:browser?.isConnected?.(),errorType:error instanceof Error?error.name:'unknown'});if(options.lease)retainSessionLeaseRoot(options.lease,'xiaohongshu');throw new AppError('internal',options.lease?'小红书匿名资源或任务结束未确认，根锁已保留':'小红书匿名资源或任务结束未确认，须由所属调用方确认');}
  }
}
