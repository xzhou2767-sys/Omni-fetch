import {loginDeadline, loginSignal} from '../../core/login-control.js';
import {dispatchOperation} from '../../core/admission.js';
import {opsBusinessSuccess, opsIdentity} from '../../core/ops-audit.js';
import {hashPrincipal} from '../../core/principal-digest.js';
import type { ContentAdapter, AdapterSearchOptions, AdapterListOptions, AdapterCommentOptions, AdapterPage, NativeCursor } from '../contract.js';
import type { ContentRef, CommentRef, SourceV2, SearchV2, ListV2, DetailV2, MediaV2, CommentsV2 } from '../../core/contract-v2.js';
import type { CallOptions } from '../../core/types.js';
import { AppError } from '../../core/errors.js';
import { randomUUID } from 'node:crypto';
import { Deadline } from '../../core/deadline.js';
import { presets } from '../../core/config.js';
import { sessionLeaseDeadline, revokeStrategyAccount, strategyAccountBindingStatus, type SessionLease } from '../../core/session.js';
import { createPlatformRuntime, type GuardedOperation } from '../runtime.js';
import { createXAuthenticationStrategy } from './authentication.js';
import { createXBrowserDriver, type XBrowserSession } from './browser.js';
import { readXNativeBatch, type XNativeBatch, type XNativeRequest } from './page.js';
import { extractXTimeline, selectXDetail, extractXComments } from './timeline.js';
import { normalizeXRef, normalizeXParent, xStatusUrl } from './refs.js';
import { isXAccessChallenge, xAccessChallengeError } from './access.js';
import { xCapabilities } from './capabilities.js';
import { fetchXPublicDetail } from './public-detail.js';
import type { PublicFetch } from '../public-http.js';

type InternalOptions = CallOptions & { signal?: AbortSignal };
const batchIds = new WeakMap<XNativeBatch, string>();
function batchRaw(batch: XNativeBatch) {
  let batchId = batchIds.get(batch); if (!batchId) { batchId = 'x-batch-' + randomUUID(); batchIds.set(batch, batchId); }
  return { batchId, batchSource: batch.source, native: batch.json, ancillaryFocusResponses: batch.ancillaryFocusResponses ?? [], requestVariables: batch.variables, observation: batch.observation };
}
function timeout(options: CallOptions = {}): number {
  if (options.timeoutMs !== undefined) { if (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0) throw new AppError('invalid_argument', 'timeoutMs 必须为有限正数'); return options.timeoutMs; }
  if (options.preset !== undefined && !Object.hasOwn(presets.timeoutMs, options.preset)) throw new AppError('invalid_argument', '未知时间预算 preset');
  return presets.timeoutMs[options.preset ?? 'balanced'];
}
function transactionBudget(lease: SessionLease, options: CallOptions = {}, provided?: Deadline): Deadline { return sessionLeaseDeadline(lease, 'x') ?? provided ?? new Deadline(timeout(options)); }
export function nativeSource(batch: XNativeBatch, tab: string, limitations: string[] = []): SourceV2 {
  return { method: 'xhr', pageUrl: batch.source.pageUrl, tab, collectedAt: batch.source.capturedAt, limitations: ['页面原生 GraphQL 批次；DOM 可能仅渲染前缀，未按 DOM 可见量裁剪原料', ...(batch.source.bootstrap ? ['页面恢复使用历史本地 seed，不是当次平台首批读取；返回原料仅为新取得批次'] : []), ...batch.observation.limitations, ...(batch.source.ancillaryFocus.requests ? ['另有同焦点附属读取，可能含帖子内容；单独计数及原料/不可用说明见 raw.ancillaryFocusResponses'] : []), ...limitations] };
}
function pageEnd(batch: XNativeBatch): boolean { return batch.observation.native.terminate.some((item: Record<string, unknown>) => item.type === 'TimelineTerminateTimeline' && item.direction === 'Bottom'); }
export function pagination(batch: XNativeBatch, executable = true): { hasMore: boolean | null; nextCursor?: NativeCursor } {
  if (pageEnd(batch)) return { hasMore: false };
  if (executable && batch.continuation !== undefined) return { hasMore: true, nextCursor: batch.continuation };
  return { hasMore: null };
}
export function assertXPublicBatch(value: unknown): void {
  const seen = new WeakSet<object>();
  function visit(node: unknown): void {
    if (!node || typeof node !== 'object' || seen.has(node)) return;
    seen.add(node);
    const r = node as Record<string, unknown>;
    if (r.__typename === 'User') {
      const privacy = r.privacy as Record<string, unknown> | undefined, legacy = r.legacy as Record<string, unknown> | undefined;
      if (privacy?.protected === true || legacy?.protected === true) throw new AppError('unsupported', '本适配器仅交付公开内容；本批含受保护作者内容，不返回或缓存该批原料');
    }
    for (const item of Object.values(node)) visit(item);
  }
  visit(value);
}
export function hasXMediaCandidates(attachments: MediaV2['attachments']): boolean {
  const valid = (v: unknown) => { if (typeof v !== 'string') return false; try { return ['https:', 'http:'].includes(new URL(v).protocol); } catch { return false; } };
  return attachments.some(a => {
    if (valid(a.url)) return true;
    const raw = a.raw as {video_info?: {variants?: unknown}} | null | undefined;
    return Array.isArray(raw?.video_info?.variants) && raw.video_info.variants.some(v => !!v && typeof v === 'object' && valid((v as {url?:unknown}).url));
  });
}
function takeTimeline(batch: XNativeBatch, kind: XNativeRequest['kind']) { assertXPublicBatch(batch.json); assertXPublicBatch(batch.ancillaryFocusResponses); const result = extractXTimeline(batch.json, kind); if (result.kind === 'error') throw new AppError(result.error.code, result.error.message); return result; }
function ownKeys(value: Record<string, unknown> | undefined, allowed: string[], message: string): void {
  if (value !== undefined && (value === null || typeof value !== 'object' || Array.isArray(value))) throw new AppError('invalid_argument', '参数需要 JSON 对象');
  if (value && Object.keys(value).some(key => !allowed.includes(key))) throw new AppError('unsupported', message);
}
export function validateSearch(options: AdapterSearchOptions): void {
  if (!options || typeof options.keyword !== 'string' || !options.keyword.trim()) throw new AppError('invalid_argument', '关键词不能为空');
  if (options.paginationMode !== 'cursor') throw new AppError('unsupported', 'X 搜索仅支持显式 cursor 模式');
  if (options.page !== undefined) throw new AppError('invalid_argument', 'X cursor 搜索不接受 page');
  ownKeys(options.filters, ['surface'], 'X 仅交付 search/latest，不自动切换排序或过滤入口');
  if (options.filters?.surface !== undefined && options.filters.surface !== 'search/latest') throw new AppError('unsupported', 'X 搜索仅支持 search/latest');
  timeout(options);
}
export function validateList(options: AdapterListOptions): void {
  if (!options || options.surface !== 'home/recommended') throw new AppError('unsupported', 'X 列表仅支持 home/recommended（For you）');
  ownKeys(options.parameters, [], 'X home/recommended 当前不接受额外栏目参数');
  timeout(options);
}

/** Current-batch emptiness is not a total-zero claim and never causes an automatic fetch. */
export function commentsResult(raw: XNativeBatch, root: ContentRef, parent?: CommentRef): AdapterPage<CommentsV2> {
  const mapped = takeTimeline(raw, 'comments'), state = pagination(raw, !parent);
  const result = extractXComments(mapped, root, parent, { allowEmptyBatch: state.hasMore !== null });
  if (result.kind === 'error') throw new AppError(result.error.code, result.error.message);
  return { contractVersion: 2, operation: 'comments', content: root, comments: result.comments, source: nativeSource(raw, parent ? 'Specified-parent replies / Relevance' : 'Root replies / Relevance', parent ? ['指定父评论原生跨批未交付，余项耗尽后保持未知'] : []), ...state, raw: { ...batchRaw(raw), batchContext: result.context, batchPositions: mapped.descriptors, mappingLimitations: result.limitations } };
}
/** Trusted code-only test seams; never accepted through MCP/CLI or a platform registration payload. */
export interface XRuntimeDependencies {
  driverFactory?: typeof createXBrowserDriver;
  browser?: Parameters<typeof createXBrowserDriver>[1];
  readBatch?: typeof readXNativeBatch;
  probe?: (session: XBrowserSession) => Promise<boolean>;
  probePrincipal?:(session:XBrowserSession)=>Promise<string|null>;
  publicDetailFetch?: PublicFetch;
  enablePublicDetail?: boolean;
  allowFxTwitterFallback?: boolean;
}
/** Code-only production registration. Sessions remain entirely under F03 ownership. */
export function createXRuntime(dependencies: XRuntimeDependencies = {}) {
  let runtime: ReturnType<typeof createPlatformRuntime<XBrowserSession>>;
  const driver = (dependencies.driverFactory ?? createXBrowserDriver)(() => runtime, dependencies.browser);
  const usePublicDetail = dependencies.enablePublicDetail ?? (!dependencies.driverFactory && !dependencies.readBatch);
  const subjects=new WeakMap<XBrowserSession,string>();
  const baseAuthentication = createXAuthenticationStrategy<XBrowserSession>({
    probePrincipal: dependencies.probePrincipal??(async(session):Promise<string|null>=>{const known=subjects.get(session);if(known)return known;if(!await baseAuthentication.probe(session))return null;return subjects.get(session)??null;}),
    openVerification: driver.openVerification, closeVerification: driver.closeVerification,
    probe: dependencies.probe ?? (async session => {
      const page = await session.context.newPage();
      try {
        // Active authentication probing is explicit; suppress content feeds and unrelated APIs.
        await page.route('**/*', async route => {
          const r = route.request(), u = new URL(r.url());
          if (r.resourceType() === 'media') { await route.abort(); return; }
          if (['xhr', 'fetch'].includes(r.resourceType()) && ['https://x.com', 'https://api.x.com'].includes(u.origin)) {
            const staticMetadata = u.origin === 'https://x.com' && (u.pathname === '/i/api/1.1/graphql/viewer_context.json' && r.method() === 'POST' || u.pathname === '/i/api/1.1/hashflags.json' && r.method() === 'GET');
            const graphMetadata = u.origin === 'https://x.com' && r.method() === 'GET' && /^\/i\/api\/graphql\/[^/]+\/(DataSaverMode|ViewerBadgeCounts|CreatorStudioTabBarItemQuery)$/.test(u.pathname);
            const settings = u.origin === 'https://api.x.com' && r.method() === 'GET' && u.pathname === '/1.1/account/settings.json';
            if (!staticMetadata && !graphMetadata && !settings) { await route.abort(); return; }
          }
          await route.continue();
        });
        const deadline = loginDeadline()??new Deadline(presets.timeoutMs.balanced);
        let response; try { response = await page.goto('https://x.com/home', { waitUntil: 'domcontentloaded', timeout: deadline.remaining() }); } catch { throw new AppError('network_error', 'X 登录页面导航失败'); }
        if (response?.status() === 429) throw new AppError('rate_limited', 'X 登录探测被限流');
        if (isXAccessChallenge(page.url())) throw xAccessChallengeError();
        await page.waitForFunction(() => !!document.querySelector('[data-testid=SideNav_AccountSwitcher_Button],input[type=password],input[autocomplete=username]'), undefined, { timeout: deadline.remaining() }).catch(() => {});
        deadline.remaining();
        if (isXAccessChallenge(page.url())) throw xAccessChallengeError();
        const state = await page.evaluate(() => ({ loggedIn: !!document.querySelector('[data-testid=SideNav_AccountSwitcher_Button]'), loginForm: !!document.querySelector('input[type=password],input[autocomplete=username]') }));
        subjects.delete(session);
        if (state.loggedIn && !state.loginForm) {
          const cookies=await session.context.cookies('https://x.com');
          const ids=cookies.filter(c=>c.name==='twid'&&['.x.com','x.com'].includes(c.domain)).map(c=>/^(?:u=|u%3D)([1-9][0-9]*)$/i.exec(c.value)?.[1]);
          if(ids.length===1&&ids[0])subjects.set(session,hashPrincipal('x','x.twid.v1',ids[0]));
          return true;
        }
        if (state.loginForm && !state.loggedIn) return false;
        throw new AppError('parse_failed', 'X 登录证据未知，不将页面未渲染视为注销');
      } finally { await page.close(); }
    }),
  });
  const authentication = { ...baseAuthentication, capture: async (session: XBrowserSession) => {
    if (session.candidateCancelled) throw new AppError('login_required', '人工登录已取消，请显式重新登录');
    const value = await baseAuthentication.capture(session);
    const material = { state: value as import('../../core/authentication.js').AuthenticationMaterial['state'] };

    return value;
  } };
  async function batch<T=XNativeBatch>(request: XNativeRequest, lease: SessionLease, options: InternalOptions = {}, provided?: Deadline, map:(raw:XNativeBatch)=>T=raw=>raw as unknown as T): Promise<T> {
    const deadline = transactionBudget(lease, options, provided);
    if (options.signal?.aborted) throw new AppError('timeout', 'X 调用已取消');
    try {
      return await driver.withLease(lease, deadline, async session => {
        const page = await session.context.newPage();
        return runtime.completeRead(lease,session,async()=>map(await (dependencies.readBatch ?? readXNativeBatch)(page, { ...request, ...(options.signal ? { signal: options.signal } : {}) }, deadline)),options.signal);
      });
    } catch(error){throw error;}
  }
  async function searchBatch(options: AdapterSearchOptions, lease: SessionLease, provided?: Deadline): Promise<AdapterPage<SearchV2>> {
    validateSearch(options);
    const url = new URL('https://x.com/search'); url.searchParams.set('q', options.keyword); url.searchParams.set('src', 'typed_query'); url.searchParams.set('f', 'live');
    return batch({ kind: 'search', pageUrl: url.href, keyword: options.keyword, ...(options.cursor !== undefined ? { continuation: options.cursor } : {}) }, lease, options, provided, raw=>{
    const mapped = takeTimeline(raw, 'search');
    return { contractVersion: 2, operation: 'search', keyword: options.keyword, positions: mapped.positions, source: nativeSource(raw, 'Latest'), ...pagination(raw), raw: { ...batchRaw(raw), positions: mapped.descriptors, mappingLimitations: mapped.limitations } };
    });
  }
  async function listBatch(options: AdapterListOptions, lease: SessionLease, provided?: Deadline): Promise<AdapterPage<ListV2>> {
    validateList(options);
    if (options.cursor !== undefined) throw new AppError('unsupported', 'X 首页推荐原生跨批尚未交付；快照余项由核心离线交付');
    return batch({ kind: 'home', pageUrl: 'https://x.com/home' }, lease, options, provided, raw=>{
    const mapped = takeTimeline(raw, 'home');
    return { contractVersion: 2, operation: 'list', surface: options.surface, positions: mapped.positions, source: nativeSource(raw, 'For you', ['首页原生续批未交付，余项耗尽后结束状态保持未知']), ...pagination(raw, false), raw: { ...batchRaw(raw), positions: mapped.descriptors, mappingLimitations: mapped.limitations } };
    });
  }
  function managedDetailBatch<T>(target: ContentRef, options: CallOptions, lease: SessionLease, finish: (detail: DetailV2) => T): Promise<T> {
    return batch({ kind: 'detail', pageUrl: xStatusUrl(target), focusId: target.id, rankingMode: 'Relevance' }, lease, options, undefined, raw => {
      const mapped = takeTimeline(raw, 'detail'), selected = selectXDetail(mapped, target);
      if (selected.kind === 'error') throw new AppError(selected.error.code, selected.error.message);
      return finish({ contractVersion: 2, operation: 'detail', item: { ...selected.item, url: xStatusUrl(target) }, source: nativeSource(raw, 'Post conversation (Relevance context; no expansion)'), raw: { ...batchRaw(raw), mappingLimitations: mapped.limitations } });
    });
  }
  async function detailWithLease<T=DetailV2>(ref: ContentRef, options: CallOptions, lease: SessionLease | undefined, finish:(detail:DetailV2)=>T=detail=>detail as unknown as T): Promise<T> {
    const target = normalizeXRef(ref); timeout(options);
    if (!usePublicDetail) return managedDetailBatch(target, options, lease!, finish);
    const deadline = lease ? transactionBudget(lease, options) : new Deadline(timeout(options));
    try {
      const publicDetail = await fetchXPublicDetail(target, deadline, {
        ...(dependencies.publicDetailFetch ? { fetch: dependencies.publicDetailFetch } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
        ...(dependencies.allowFxTwitterFallback !== undefined ? { allowFxTwitterFallback: dependencies.allowFxTwitterFallback } : {}),
      });
      opsBusinessSuccess();
      return finish(publicDetail);
    } catch (publicError) {
      if ((publicError instanceof AppError && (publicError.code === 'unsupported' || publicError.code === 'timeout')) || !lease) throw publicError;
      try { return await managedDetailBatch(target, options, lease, finish); }
      catch (managedError) {
        if (managedError instanceof AppError && managedError.code === 'login_required') throw publicError;
        throw managedError;
      }
    }
  }
  async function mediaWithLease(ref: ContentRef, options: CallOptions, lease: SessionLease): Promise<MediaV2> {
    return detailWithLease(ref, options, lease, detail=>{
    if (!detail.item.attachments?.length || !hasXMediaCandidates(detail.item.attachments)) throw new AppError('unsupported', '该 X 帖未观察到可解析的公开媒体候选，详情仍可独立读取');
    return { contractVersion: 2, operation: 'resolve_media', ref: detail.item.ref, attachments: detail.item.attachments, source: detail.source, raw: { ...detail.raw as Record<string, unknown>, mediaAttachmentOrder: detail.item.attachments.map((a, index) => ({ index, type: a.type })), selection: 'none; all observed native variants retained' } };
    });
  }
  async function commentsBatch(ref: ContentRef, options: AdapterCommentOptions = {}, lease: SessionLease, provided?: Deadline): Promise<AdapterPage<CommentsV2>> {
    const root = normalizeXRef(ref), parent = options.parent ? normalizeXParent(options.parent, root) : undefined; timeout(options);
    if (parent && options.cursor !== undefined) throw new AppError('unsupported', '指定父评论仅交付首批与离线余项，原生跨批未验证');
    const focus = parent ?? root;
    return batch({ kind: 'comments', pageUrl: xStatusUrl(focus), focusId: focus.id, rankingMode: 'Relevance', ...(options.cursor !== undefined ? { continuation: options.cursor } : {}) }, lease, options, provided, raw=>commentsResult(raw, root, parent));
  }
  async function runDetailWithAnonymousFallback<T>(deadline: Deadline | undefined, signal: AbortSignal | undefined, operation: (adapter: ContentAdapter, lease: SessionLease) => Promise<T>): Promise<T> {
    try {
      return await baseRuntime.read('detail', operation, deadline);
    } catch (error) {
      if (usePublicDetail && error instanceof AppError && error.code === 'login_required') {
        return dispatchOperation('x', 'detail', deadline, signal ?? loginSignal(), () => {
          opsIdentity('anonymous');
          return operation(baseRuntime.adapter, undefined as unknown as SessionLease);
        });
      }
      throw error;
    }
  }
  const adapter: ContentAdapter = { platform: 'x',
    search: async options => { validateSearch(options); return runtime.read('search', (_a, lease) => searchBatch(options, lease), new Deadline(timeout(options))); },
    list: async options => { validateList(options); return runtime.read('list', (_a, lease) => listBatch(options, lease), new Deadline(timeout(options))); },
    detail: async (ref, options = {}, lease) => {
      const target = normalizeXRef(ref);
      timeout(options);
      if (lease) return detailWithLease(target, options, lease);
      return runDetailWithAnonymousFallback(new Deadline(timeout(options)), options.signal, (_a, owned) => detailWithLease(target, options, owned));
    },
    resolveMedia: async (ref, options = {}, lease) => { const target = normalizeXRef(ref); return lease ? mediaWithLease(target, options, lease) : runtime.read('resolveMedia', (_a, owned) => mediaWithLease(target, options, owned), new Deadline(timeout(options))); },
    comments: async (ref, options = {}) => { const target = normalizeXRef(ref); return runtime.read('comments', (_a, lease) => commentsBatch(target, options, lease), new Deadline(timeout(options))); },
  };
  const baseRuntime = createPlatformRuntime({ adapter, authentication, capabilities: xCapabilities, interactiveLogin: driver.interactiveLogin, closeCandidate: driver.closeCandidate, activeSession: driver.activeSession, closeActiveSession: driver.closeActiveSession, searchBatch, listBatch, commentsBatch });
  runtime = baseRuntime;
  if (!usePublicDetail) return baseRuntime;
  return Object.freeze({
    ...baseRuntime,
    read: <T>(kind: GuardedOperation, operation: (adapter: ContentAdapter, lease: SessionLease) => Promise<T>, deadline?: Deadline): Promise<T> =>
      kind === 'detail' ? runDetailWithAnonymousFallback(deadline, undefined, operation) : baseRuntime.read(kind, operation, deadline),
  });
}
export const xRuntime = createXRuntime();
export const xContentAdapter = xRuntime.adapter;
