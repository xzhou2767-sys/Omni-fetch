import { chromium, type BrowserContext, type Page } from 'playwright';
import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { AppError } from '../../core/errors.js';
import { browserProfileDir, config } from '../../core/config.js';
import { acquireProfileLock } from '../../core/profile-lock.js';
import { Deadline } from '../../core/deadline.js';
import { isRedditBlockedBody, isRedditChallengeUrl, isRedditHumanChallengeTitle } from './access.js';

/** Dedicated, logged-out browser profile. It is created by `reddit-verify` and
 * keeps only the platform's normal anti-bot trust; never an account session. */
export const REDDIT_NATIVE_PROFILE_DIR = path.join(browserProfileDir('reddit'), 'anonymous-profile');
export const REDDIT_NATIVE_MARKER_PATH = path.join(browserProfileDir('reddit'), 'anonymous-verification.json');
export const REDDIT_NATIVE_VERIFY_TARGET = 'https://www.reddit.com/r/cats/comments/1xvmmzg/first_time_owning_a_cat_is_this_normal/';
export const REDDIT_NATIVE_VERIFY_HINT = '先运行 npm.cmd run cli -- reddit-verify 完成一次专用匿名浏览器中的 Reddit 正常人机验证（不要登录），然后重试。';

export interface RedditNativeLoader {
  /** Page-issued same-origin partial path plus query; never a full off-site URL. */
  src: string;
  /** Opaque page-issued cursor. It is kept only in the signed F03 snapshot. */
  cursor: string;
}

export interface RedditNativeCommentNode {
  id: string;
  parentId?: string;
  depth: 0;
  permalink?: string;
  author?: string;
  createdAt?: string;
  score?: string;
  text?: string;
  raw: Record<string, string>;
}

export interface RedditNativePage {
  postId: string;
  roots: RedditNativeCommentNode[];
  loader?: RedditNativeLoader;
  requestedUrl: string;
  collectedAt: string;
  finalUrlHadChallengeQuery: boolean;
  loggedOut: boolean;
  batchKind: 'first' | 'continuation';
  /** Observed continuation response content type; absent on the first page. */
  partialContentType?: string;
  requestPolicy?: { pageContextReads: number; partialRequests: number; blockedRequests: number; observation: string };
  nativeRootCount?: number;
  firstNativeRootId?: string;
  unresolvedRoots?: Array<{ index: number; id: string; raw: Record<string, string>; reason: 'empty-root-without-post-reference' }>;
}

export interface RedditNativeBrowser {
  first(input: { postUrl: string; timeoutMs: number; signal?: AbortSignal }): Promise<RedditNativePage>;
  next(input: { postUrl: string; loaderSrc: string; cursor: string; previousFirstRootId?: string; timeoutMs: number; signal?: AbortSignal }): Promise<RedditNativePage>;
  close(): Promise<void>;
}

export interface RedditNativeDriverFactory {
  open(input: { profileDir: string }): Promise<RedditNativeBrowser>;
}

export interface RedditNativeVerificationMarker {
  version: 1;
  verifiedAt: string;
  profile: 'anonymous-profile';
  target: string;
  mode: 'headed';
  loggedOut: true;
}

const LOADER_PATH = /^\/svc\/shreddit\/more-comments\/(?:r\/)?([A-Za-z0-9][A-Za-z0-9_]{1,20})\/(t3_[0-9a-z]{1,13})$/;
const COMMENT_ID = /^t1_[0-9a-z]{1,13}$/;
const LOADER_KEYS = new Set(['top-level', 'comments-remaining', 'rootCommentOffset', 'commentPositionOffset']);
const CURSOR = /^[A-Za-z0-9+/=_%-]{1,2048}$/;

function challengeError(message: string): AppError {
  return new AppError('risk_control', message, { hint: REDDIT_NATIVE_VERIFY_HINT });
}

function proxyOption(): { server: string } | undefined {
  const raw = process.env.HTTPS_PROXY ?? process.env.https_proxy ?? process.env.HTTP_PROXY ?? process.env.http_proxy;
  if (!raw) return undefined;
  let url: URL;
  try { url = new URL(raw); } catch { throw new AppError('invalid_argument', 'HTTPS_PROXY/HTTP_PROXY 不是合法 URL'); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new AppError('invalid_argument', 'Reddit 专用浏览器只接受 http/https 代理');
  return { server: raw };
}

async function launch(profileDir: string, options: { headless: boolean; timeoutMs?: number }): Promise<BrowserContext> {
  const proxy = proxyOption();
  const context = await chromium.launchPersistentContext(profileDir, {
    headless: options.headless,
    viewport: { width: 1280, height: 900 },
    locale: 'en-US',
    serviceWorkers: 'block',
    ...(options.timeoutMs ? { timeout: options.timeoutMs } : {}),
    ...(proxy ? { proxy } : {}),
    args: ['--disable-quic'],
  });
  return context;
}

/** Dispatch gate for the observed public page and exactly one caller-selected
 * continuation. Automatic partials and account/telemetry POSTs are never admitted. */
export function redditNativeRequestAllowed(input: { url: string; method: string; type: string; postUrl: string; body?: string | null; partial?: RedditNativeLoader; }): boolean {
  let url: URL;
  let post: URL;
  try { url = new URL(input.url); post = new URL(input.postUrl); } catch { return false; }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hash) return false;
  if (input.method === 'POST') return !!input.partial && url.origin === post.origin
    && url.pathname + url.search === input.partial.src
    && input.body === 'cursor=' + encodeURIComponent(input.partial.cursor);
  if (input.method !== 'GET' || url.searchParams.has('js_challenge') || url.searchParams.has('solution') || url.pathname.startsWith('/svc/')) return false;
  if (input.type === 'document') return url.origin === post.origin && url.pathname === post.pathname && url.search === post.search;
  if (input.type !== 'script' && input.type !== 'stylesheet') return false;
  return ['www.redditstatic.com', 'styles.redditmedia.com'].includes(url.hostname)
    || url.origin === post.origin && /\.(?:js|css)$/.test(url.pathname);
}

export function assertRedditNativePageUrl(actual: string, requested: string): void {
  const url = new URL(actual), expected = new URL(requested);
  if (url.origin !== 'https://www.reddit.com' || url.origin !== expected.origin || url.pathname !== expected.pathname || url.search !== expected.search || url.hash) {
    throw new AppError('parse_failed', 'Reddit 评论页最终 URL 不属于请求的公开帖子，停止续取');
  }
}

/** Validates the page-issued root loader. It never accepts a constructed endpoint:
 * the path, post identity, query keys and opaque cursor must all come from the page. */
export function validateRedditNativeLoader(src: unknown, expectedPostId: string, cursor?: unknown): RedditNativeLoader {
  if (typeof src !== 'string' || !src) throw new AppError('parse_failed', 'Reddit 评论 loader 缺少 src');
  let url: URL;
  try { url = new URL(src, 'https://www.reddit.com'); } catch { throw new AppError('parse_failed', 'Reddit 评论 loader URL 无效'); }
  if (url.protocol !== 'https:' || url.hostname !== 'www.reddit.com' || url.username || url.password || url.port || url.hash) throw new AppError('parse_failed', 'Reddit 评论 loader 不属于公开 Reddit 范围');
  const pathMatch = LOADER_PATH.exec(url.pathname);
  if (!pathMatch) throw new AppError('parse_failed', 'Reddit 评论 loader 路径不是已观察的 more-comments 形状');
  if (pathMatch[2] !== expectedPostId) throw new AppError('parse_failed', 'Reddit 评论 loader 属于另一帖子');
  const rawKeys: string[] = [];
  for (const part of url.search.slice(1).split('&').filter(Boolean)) {
    let key: string;
    try { key = decodeURIComponent(part.split('=')[0] ?? ''); } catch { throw new AppError('parse_failed', 'Reddit 评论 loader 查询键编码无效'); }
    rawKeys.push(key);
  }
  if (new Set(rawKeys).size !== rawKeys.length || rawKeys.some(key => !LOADER_KEYS.has(key))) throw new AppError('parse_failed', 'Reddit 评论 loader 含未登记查询键');
  if (url.searchParams.get('top-level') !== '1') throw new AppError('parse_failed', 'Reddit 评论 loader 不是根级继续');
  for (const key of ['comments-remaining', 'rootCommentOffset', 'commentPositionOffset']) {
    const value = url.searchParams.get(key);
    if (value !== null && !/^(0|[1-9][0-9]*)$/.test(value)) throw new AppError('parse_failed', 'Reddit 评论 loader 位置参数不是非负整数');
  }
  if (!url.searchParams.has('commentPositionOffset')) throw new AppError('parse_failed', 'Reddit 评论 loader 缺少回复位置');
  if (typeof cursor !== 'string' || !CURSOR.test(cursor)) throw new AppError('parse_failed', 'Reddit 评论 loader 缺少有效的不透明 cursor');
  return { src: url.pathname + url.search, cursor };
}

export function validateRedditNativeRoot(value: unknown, expectedPostId: string): RedditNativeCommentNode {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new AppError('parse_failed', 'Reddit 评论节点形状无效');
  const node = value as Record<string, unknown>;
  if (typeof node.id !== 'string' || !COMMENT_ID.test(node.id)) throw new AppError('parse_failed', 'Reddit 评论节点 ID 无效');
  if (node.depth !== 0) throw new AppError('parse_failed', 'Reddit 根评论节点 depth 不是 0');
  if (node.parentId !== undefined && node.parentId !== null && node.parentId !== '') throw new AppError('parse_failed', 'Reddit depth=0 评论出现父身份，拒绝冒充根评论');
  const raw = node.raw;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new AppError('parse_failed', 'Reddit 评论节点缺少原生属性');
  const attrs = raw as Record<string, unknown>;
  const postAttr = typeof attrs.postid === 'string' ? attrs.postid : undefined;
  if (postAttr !== undefined && postAttr !== expectedPostId) throw new AppError('parse_failed', 'Reddit 评论节点属于另一帖子');
  let permalink: string | undefined;
  let permalinkPost: string | undefined;
  if (typeof node.permalink === 'string' && node.permalink) {
    let parsed: URL;
    try { parsed = new URL(node.permalink, 'https://www.reddit.com'); } catch { throw new AppError('parse_failed', 'Reddit 评论 permalink 无效'); }
    const match = /^(?:\/r\/[A-Za-z0-9][A-Za-z0-9_]{1,20})?\/comments\/([0-9a-z]{1,13})\/comment\/([0-9a-z]{1,13})\/?$/.exec(parsed.pathname);
    if (!match || 't3_' + match[1] !== expectedPostId || 't1_' + match[2] !== node.id) throw new AppError('parse_failed', 'Reddit 评论 permalink 与节点身份不一致');
    permalink = parsed.pathname;
    permalinkPost = 't3_' + match[1];
  }
  // A root must carry at least one strong target-post identity; display order or
  // a bare comment id is not enough to prove it belongs to this post.
  if (postAttr !== expectedPostId && permalinkPost !== expectedPostId) throw new AppError('parse_failed', 'Reddit 评论节点缺少目标帖子身份');
  let createdAt: string | undefined;
  if (typeof node.createdAt === 'string' && node.createdAt) {
    const date = Date.parse(node.createdAt);
    if (!Number.isFinite(date)) throw new AppError('parse_failed', 'Reddit 评论创建时间无效');
    createdAt = new Date(date).toISOString();
  }
  const text = typeof node.text === 'string' && node.text.trim() ? node.text.trim() : undefined;
  const author = typeof node.author === 'string' && node.author.trim() ? node.author.trim() : undefined;
  const score = typeof node.score === 'string' && node.score.trim() ? node.score.trim() : undefined;
  const projected: Record<string, string> = {};
  for (const key of ['thingid', 'postid', 'depth', 'permalink', 'author', 'created', 'score', 'content-type', 'comment-position', 'comment-parent-positions']) {
    const rawValue = attrs[key];
    if (typeof rawValue === 'string') projected[key] = rawValue.slice(0, 500);
  }
  return { id: node.id, depth: 0, ...(permalink ? { permalink } : {}), ...(author ? { author } : {}), ...(createdAt ? { createdAt } : {}), ...(score ? { score } : {}), ...(text ? { text } : {}), raw: projected };
}

/** Observed 2026-11-20: a native partial can include an empty depth=0 slot
 * without postid/permalink. Preserve that slot as unresolved raw evidence;
 * never fabricate its post relation or call it a deleted/delivered comment. */
export function projectRedditNativeRoots(values: unknown[], expectedPostId: string): Pick<RedditNativePage, 'roots' | 'unresolvedRoots' | 'nativeRootCount' | 'firstNativeRootId'> {
  const roots: RedditNativeCommentNode[] = [];
  const unresolvedRoots: NonNullable<RedditNativePage['unresolvedRoots']> = [];
  for (const [index, value] of values.entries()) {
    const node = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
    const attrs = node?.raw && typeof node.raw === 'object' && !Array.isArray(node.raw) ? node.raw as Record<string, unknown> : undefined;
    const emptySlot = node && attrs && typeof node.id === 'string' && COMMENT_ID.test(node.id) && node.depth === 0
      && (node.parentId === undefined || node.parentId === null || node.parentId === '')
      && attrs.thingid === node.id && attrs.depth === '0' && attrs.postid === undefined && node.permalink === undefined && attrs.permalink === undefined
      && (node.text === undefined || typeof node.text === 'string' && !node.text.trim());
    if (emptySlot) {
      const raw: Record<string, string> = {};
      for (const key of ['thingid', 'depth', 'author', 'created', 'comment-position', 'comment-parent-positions']) {
        if (typeof attrs[key] === 'string') raw[key] = attrs[key].slice(0, 500);
      }
      unresolvedRoots.push({ index, id: node.id as string, raw, reason: 'empty-root-without-post-reference' });
    } else roots.push(validateRedditNativeRoot(value, expectedPostId));
  }
  const first = values[0] as { id?: unknown } | undefined;
  return { roots, unresolvedRoots, nativeRootCount: values.length, ...(typeof first?.id === 'string' ? { firstNativeRootId: first.id } : {}) };
}

async function readFailure(page: Page, timeoutMs: number): Promise<never> {
  const title = await page.title().catch(() => '');
  const url = page.url();
  if (isRedditHumanChallengeTitle(title) || isRedditChallengeUrl(url)) throw challengeError('Reddit 返回人机验证页；专用配置未完成验证或信任已失效');
  const body = await page.locator('body').innerText({ timeout: Math.min(timeoutMs, 3000) }).catch(() => '');
  if (isRedditBlockedBody(body)) throw new AppError('risk_control', 'Reddit 返回网络封禁页；本次不重试');
  if (/\/login\/?$/.test(new URL(url).pathname)) throw challengeError('Reddit 要求登录；专用配置必须保持未登录的匿名状态');
  throw new AppError('parse_failed', 'Reddit 评论页未出现可识别的评论树', { hint: '保留页面状态；重新验证专用配置后再试' });
}

async function extractLive(page: Page, expectedPostId: string, batchKind: 'first' | 'continuation', requestedUrl: string): Promise<RedditNativePage> {
  assertRedditNativePageUrl(page.url(), requestedUrl);
  const raw = await page.evaluate(() => {
    const tree = document.querySelector('shreddit-comment-tree');
    const roots: Array<Record<string, unknown>> = [];
    if (tree) {
      for (const el of Array.from(tree.querySelectorAll('shreddit-comment'))) {
        if (el.getAttribute('depth') !== '0') continue;
        const slot = el.querySelector('[slot="comment"]');
        const attrs: Record<string, string> = {};
        for (const name of ['thingid', 'postid', 'parentid', 'depth', 'permalink', 'author', 'created', 'score', 'content-type', 'comment-position', 'comment-parent-positions']) {
          const value = el.getAttribute(name);
          if (value !== null) attrs[name] = value;
        }
        roots.push({
          id: el.getAttribute('thingid') ?? '',
          parentId: el.getAttribute('parentid') ?? undefined,
          depth: 0,
          permalink: el.getAttribute('permalink') ?? undefined,
          author: el.getAttribute('author') ?? undefined,
          createdAt: el.getAttribute('created') ?? undefined,
          score: el.getAttribute('score') ?? undefined,
          text: slot ? (slot.textContent ?? '').replace(/\s+/g, ' ').trim() : undefined,
          raw: attrs,
        });
      }
    }
    const loader = tree ? Array.from(tree.querySelectorAll('faceplate-partial')).find(partial => /top-level=1/.test(partial.getAttribute('src') ?? '')) : undefined;
    const loaderSrc = loader?.getAttribute('src') ?? undefined;
    const cursor = loader?.querySelector('input[name="cursor"]')?.getAttribute('value') ?? undefined;
    return {
      postId: tree?.getAttribute('post-id') ?? null,
      roots,
      loaderSrc,
      cursor,
      loggedOut: !!document.querySelector('a[href*="/login/"]'),
      title: document.title.slice(0, 120),
      urlHasChallenge: /[?&]js_challenge=1/.test(location.href),
    };
  });
  assertRedditNativePageUrl(page.url(), requestedUrl);
  if (!raw.postId) throw new AppError('parse_failed', 'Reddit 评论树缺少帖子身份');
  if (raw.postId !== expectedPostId) throw new AppError('parse_failed', 'Reddit 评论树属于另一帖子');
  if (!raw.loggedOut) throw challengeError('Reddit 专用配置当前不是未登录状态；请退出登录并重新验证');
  const projection = projectRedditNativeRoots(raw.roots, expectedPostId);
  const loader = raw.roots.length && raw.loaderSrc && raw.cursor ? validateRedditNativeLoader(raw.loaderSrc, expectedPostId, raw.cursor) : undefined;
  return {
    postId: expectedPostId,
    ...projection,
    ...(loader ? { loader } : {}),
    requestedUrl,
    collectedAt: new Date().toISOString(),
    finalUrlHadChallengeQuery: raw.urlHasChallenge,
    loggedOut: true,
    batchKind,
  };
}

export interface RedditPartialRaw {
  status: number;
  contentType: string;
  retryAfter?: string;
  responseUrl?: string;
  urlMismatch?: boolean;
  roots: Array<Record<string, unknown>>;
  loaderSrc?: string;
  cursor?: string;
  loggedOut: boolean;
  redirected?: boolean;
  timedOut?: boolean;
  networkError?: boolean;
  tooLarge?: boolean;
  fullDocument?: boolean;
  challenge?: boolean;
  block?: boolean;
  loginText?: boolean;
}

const PARTIAL_EXTRACT = async ({ loaderSrc, cursor, timeoutMs }: { loaderSrc: string; cursor: string; timeoutMs: number }): Promise<RedditPartialRaw> => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.min(20000, timeoutMs));
  let response: Response;
  try {
    response = await fetch(loaderSrc, {
      method: 'POST',
      credentials: 'include',
      redirect: 'error',
      signal: controller.signal,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'cursor=' + encodeURIComponent(cursor),
    });
  } catch (error) {
    clearTimeout(timer);
    const name = (error as { name?: string })?.name;
    return {
      status: 0, contentType: '', roots: [], loaderSrc: undefined, cursor: undefined,
      loggedOut: !!document.querySelector('a[href*="/login/"]'),
      timedOut: name === 'AbortError',
      networkError: name !== 'AbortError',
    };
  }
  let text: string;
  try { text = await response.text(); }
  catch (error) {
    return {
      status: response.status, contentType: response.headers.get('content-type') ?? '', roots: [], loaderSrc: undefined, cursor: undefined,
      loggedOut: !!document.querySelector('a[href*="/login/"]'),
      timedOut: (error as { name?: string })?.name === 'AbortError',
    };
  } finally { clearTimeout(timer); }
  if (new TextEncoder().encode(text).byteLength > 4 * 1024 * 1024) {
    return { status: response.status, contentType: response.headers.get('content-type') ?? '', tooLarge: true, roots: [], loaderSrc: undefined, cursor: undefined, loggedOut: !!document.querySelector('a[href*="/login/"]') };
  }
  const doc = new DOMParser().parseFromString(text, 'text/html');
  const container = doc.body;
  const roots: Array<Record<string, unknown>> = [];
  for (const el of Array.from(container.querySelectorAll('shreddit-comment'))) {
    if (el.getAttribute('depth') !== '0') continue;
    const slot = el.querySelector('[slot="comment"]');
    const attrs: Record<string, string> = {};
    for (const name of ['thingid', 'postid', 'parentid', 'depth', 'permalink', 'author', 'created', 'score', 'content-type', 'comment-position', 'comment-parent-positions']) {
      const value = el.getAttribute(name);
      if (value !== null) attrs[name] = value;
    }
    roots.push({
      id: el.getAttribute('thingid') ?? '',
      parentId: el.getAttribute('parentid') ?? undefined,
      depth: 0,
      permalink: el.getAttribute('permalink') ?? undefined,
      author: el.getAttribute('author') ?? undefined,
      createdAt: el.getAttribute('created') ?? undefined,
      score: el.getAttribute('score') ?? undefined,
      text: slot ? (slot.textContent ?? '').replace(/\s+/g, ' ').trim() : undefined,
      raw: attrs,
    });
  }
  const loader = Array.from(container.querySelectorAll('faceplate-partial')).find(partial => /top-level=1/.test(partial.getAttribute('src') ?? ''));
  const fullDocument = /<html[\s>]/i.test(text);
  const title = doc.title || '';
  const bodyText = (doc.body.textContent ?? '').slice(0, 8000);
  const requested = new URL(loaderSrc, location.origin);
  const actual = new URL(response.url, location.origin);
  return {
    status: response.status,
    contentType: response.headers.get('content-type') ?? '',
    retryAfter: response.headers.get('retry-after') ?? '',
    responseUrl: actual.href,
    urlMismatch: actual.origin !== requested.origin || actual.pathname !== requested.pathname || actual.search !== requested.search,
    roots,
    loaderSrc: loader?.getAttribute('src') ?? undefined,
    cursor: loader?.querySelector('input[name="cursor"]')?.getAttribute('value') ?? undefined,
    loggedOut: !!document.querySelector('a[href*="/login/"]'),
    fullDocument,
    challenge: !roots.length && fullDocument && /prove your humanity/i.test(title + ' ' + bodyText),
    block: !roots.length && fullDocument && /you've been blocked by network security/i.test(bodyText),
    loginText: !roots.length && fullDocument && /log in|登录|sign in/i.test(bodyText),
  };
};

export interface RedditPartialResponse {
  status: number;
  contentType: string;
  redirected?: boolean;
  timedOut?: boolean;
  networkError?: boolean;
  tooLarge?: boolean;
  fullDocument?: boolean;
  challenge?: boolean;
  block?: boolean;
  loginText?: boolean;
  urlMismatch?: boolean;
  rootCount?: number;
}

/** A 200 login/challenge/block document is not an empty native batch. */
export function assertRedditPartialResponse(input: RedditPartialResponse): void {
  if (input.redirected) throw challengeError('Reddit 评论继续请求发生重定向；专用配置可能需要重新验证');
  if (input.timedOut) throw new AppError('timeout', 'Reddit 评论继续请求超时');
  if (input.networkError) throw new AppError('network_error', 'Reddit 评论继续请求网络失败');
  if (input.tooLarge) throw new AppError('unsupported', 'Reddit 评论继续响应超过 4 MiB 本地保留上限');
  if (input.status === 429) throw new AppError('rate_limited', 'Reddit 评论继续请求被限流');
  if (input.status >= 500) throw new AppError('network_error', 'Reddit 评论继续请求服务端错误（HTTP ' + input.status + '）');
  if (input.status === 404) throw new AppError('not_found', 'Reddit 评论继续请求目标不存在（HTTP 404）');
  if (input.status !== 200) throw challengeError('Reddit 评论继续请求未返回公开 partial（HTTP ' + input.status + '）；专用配置可能需要重新验证');
  if (input.challenge || input.block || input.loginText) throw challengeError('Reddit 评论继续响应是验证/封禁/登录页；专用配置可能需要重新验证');
  if (input.urlMismatch) throw new AppError('parse_failed', 'Reddit 评论继续响应 URL 与请求的 loader 不符，可能是跳转/回退页面');
  // The observed partial has appeared as both the vendor type and text/html with
  // real roots. A text/html login/challenge/block shell has no root comments and
  // is rejected here; the same-loader/first-root guards in the driver reject a
  // re-served first page.
  const hasVendorPartial = input.contentType.includes('text/vnd.reddit.partial+html');
  const htmlWithRoots = input.contentType.includes('text/html') && (input.rootCount ?? 0) > 0;
  if (!hasVendorPartial && !htmlWithRoots) throw new AppError('parse_failed', 'Reddit 评论继续响应不是已观察的 partial 内容类型', { hint: 'content-type=' + input.contentType + '; urlMismatch=' + String(input.urlMismatch) + '; rootCount=' + String(input.rootCount ?? '?') });
  if (input.fullDocument && input.rootCount === 0) throw new AppError('parse_failed', 'Reddit 评论继续响应是完整 HTML 文档但没有根评论');
}

/** The page first paints a few roots, then fills the native first batch and adds
 * its root loader. A stable 25-root page without a loader is an unknown end,
 * never a fabricated continuation. */
export function rootBatchDecision(input: { roots: number; loader: boolean; elapsedMs: number; stableMs: number }): 'wait' | 'done' {
  if (input.loader) return 'done';
  if (input.roots >= 25 && input.stableMs >= 5000) return 'done';
  if (input.elapsedMs >= 30000 && input.stableMs >= 5000) return 'done';
  return 'wait';
}

/** Reject a continuation that re-serves the first page or does not advance the
 * page-issued loader. Old cursors without firstId cannot run the root check. */
export function assertNativeContinuationAdvance(input: { requestLoaderSrc: string; nextLoaderSrc?: string; previousFirstRootId?: string; firstRootId?: string }): void {
  if (input.nextLoaderSrc && input.nextLoaderSrc === input.requestLoaderSrc) throw new AppError('parse_failed', 'Reddit 评论继续响应仍指向同一 loader，疑似回退首批');
  if (input.previousFirstRootId && input.firstRootId === input.previousFirstRootId) throw new AppError('parse_failed', 'Reddit 评论继续批首根与上一批相同，疑似回退首批');
}

function createPlaywrightBrowser(profileDir: string, headless: boolean): RedditNativeBrowser {
  let contextTask: Promise<BrowserContext> | undefined;
  let closing: Promise<void> | undefined;
  let active = false;
  let permittedPartial: RedditNativeLoader | undefined;
  let pageContextReads = 0, partialRequests = 0, blockedRequests = 0;
  let challengeRedirect = false;

  function close(): Promise<void> {
    if (!closing) {
      active = false;
      // Keep this exact settlement, including a rejected launch/close. Retrying
      // must not turn an unknown resource into an apparent successful cleanup.
      closing = (async () => { if (contextTask) await (await contextTask).close(); })();
    }
    return closing;
  }

  async function run(input: { postUrl: string; timeoutMs: number; signal?: AbortSignal }, operation: (page: Page, remaining: () => number) => Promise<RedditNativePage>): Promise<RedditNativePage> {
    const deadline = new Deadline(input.timeoutMs);
    let stopped = false;
    let stopClose: Promise<void> | undefined;
    const stop = () => {
      stopped = true;
      active = false;
      stopClose ??= close();
      void stopClose.catch(() => {});
    };
    const remaining = () => {
      if (stopped || input.signal?.aborted) throw new AppError('timeout', 'Reddit 调用已取消或超时');
      return deadline.remaining();
    };
    remaining();
    if (closing || contextTask) throw new AppError('internal', 'Reddit 浏览器读取已执行或已关闭');
    active = true;
    const timer = setTimeout(stop, remaining());
    input.signal?.addEventListener('abort', stop, { once: true });
    try {
      contextTask = launch(profileDir, { headless, timeoutMs: remaining() });
      const context = await contextTask;
      remaining();
      await context.route('**/*', async route => {
        const request = route.request();
        const allowed = active && !input.signal?.aborted && redditNativeRequestAllowed({
          url: request.url(), method: request.method(), type: request.resourceType(), postUrl: input.postUrl,
          body: request.postData(), ...(permittedPartial ? { partial: permittedPartial } : {}),
        });
        if (!allowed) {
          if (request.resourceType() === 'document' && (isRedditChallengeUrl(request.url()) || /\/login(?:\/|\?|$)/.test(request.url()))) challengeRedirect = true;
          blockedRequests++; await route.abort(); return;
        }
        try { remaining(); } catch { blockedRequests++; await route.abort(); return; }
        if (request.method() === 'POST') { permittedPartial = undefined; partialRequests++; }
        if (request.resourceType() === 'document') pageContextReads++;
        await route.continue();
      });
      if (typeof context.routeWebSocket === 'function') await context.routeWebSocket('**/*', socket => socket.close());
      remaining();
      const page = context.pages()[0] ?? await context.newPage();
      page.setDefaultTimeout(remaining());
      const result = await operation(page, remaining);
      remaining();
      return { ...result, requestPolicy: { pageContextReads, partialRequests, blockedRequests, observation: 'Playwright routed requests only; service workers disabled; page initialization and selected partial counted separately' } };
    } catch (error) {
      if (challengeRedirect) throw challengeError('Reddit 跳转至验证或登录入口；专用配置需要所有者重新验证');
      remaining();
      if (error instanceof AppError) throw error;
      throw new AppError((error as { name?: string })?.name === 'TimeoutError' ? 'timeout' : 'network_error', 'Reddit 专用浏览器读取失败；未自动重试');
    } finally {
      active = false;
      permittedPartial = undefined;
      clearTimeout(timer);
      input.signal?.removeEventListener('abort', stop);
      if (stopClose) await stopClose;
    }
  }

  async function loadPost(page: Page, postUrl: string, remaining: () => number): Promise<void> {
    await page.goto(postUrl, { waitUntil: 'domcontentloaded', timeout: remaining() });
    assertRedditNativePageUrl(page.url(), postUrl);
    if (isRedditHumanChallengeTitle(await page.title())) await readFailure(page, remaining());
    const found = await page.waitForSelector('shreddit-comment-tree', { timeout: remaining() }).then(() => true).catch(() => false);
    remaining();
    if (!found) await readFailure(page, remaining());
  }

  /** The page first paints a few roots, then fills the native first batch and adds
   * its root loader (observed ~12s after DOMContentLoaded for t3_1xvmmzg). */
  async function waitForRootBatch(page: Page, remaining: () => number): Promise<void> {
    const started = Date.now();
    let lastCount = -1;
    let stableSince = Date.now();
    for (;;) {
      remaining();
      const state = await page.evaluate(() => {
        const tree = document.querySelector('shreddit-comment-tree');
        const roots = tree ? tree.querySelectorAll('shreddit-comment[depth="0"]').length : 0;
        const loader = tree ? Array.from(tree.querySelectorAll('faceplate-partial')).some(partial => /top-level=1/.test(partial.getAttribute('src') ?? '')) : false;
        return { roots, loader };
      });
      remaining();
      if (state.roots !== lastCount) { lastCount = state.roots; stableSince = Date.now(); }
      const decision = rootBatchDecision({ roots: state.roots, loader: state.loader, elapsedMs: Date.now() - started, stableMs: Date.now() - stableSince });
      if (decision === 'done') return;
      await page.waitForTimeout(Math.min(500, remaining()));
    }
  }

  return {
    first(input) {
      return run(input, async (page, remaining) => {
        await loadPost(page, input.postUrl, remaining);
        await waitForRootBatch(page, remaining);
        remaining();
        return extractLive(page, expectedPostId(input.postUrl), 'first', input.postUrl);
      });
    },
    next(input) {
      const loader = validateRedditNativeLoader(input.loaderSrc, expectedPostId(input.postUrl), input.cursor);
      return run(input, async (page, remaining) => {
      await loadPost(page, input.postUrl, remaining);
      // The seeker session must have rendered its first batch/loader before the
      // stored cursor is posted; otherwise the endpoint can serve a document shell.
      await waitForRootBatch(page, remaining);
      // Verify the target and logged-out page before any continuation dispatch.
      await extractLive(page, expectedPostId(input.postUrl), 'first', input.postUrl);
      remaining();
      permittedPartial = loader;
      const raw = await page.evaluate(PARTIAL_EXTRACT, { loaderSrc: loader.src, cursor: loader.cursor, timeoutMs: remaining() });
      permittedPartial = undefined;
      remaining();
      if (raw.status === 429) throw new AppError('rate_limited', 'Reddit 评论继续请求被限流', { ...(raw.retryAfter && Number.isFinite(Number(raw.retryAfter)) ? { retryAfterMs: Number(raw.retryAfter) * 1000 } : {}) });
      assertRedditPartialResponse({
        status: raw.status,
        contentType: raw.contentType,
        redirected: raw.redirected,
        timedOut: raw.timedOut,
        networkError: raw.networkError,
        tooLarge: raw.tooLarge,
        fullDocument: raw.fullDocument,
        challenge: raw.challenge,
        block: raw.block,
        loginText: raw.loginText,
        urlMismatch: raw.urlMismatch,
        rootCount: raw.roots.length,
      });
      if (!raw.loggedOut) throw challengeError('Reddit 专用配置当前不是未登录状态；请退出登录并重新验证');
      const projection = projectRedditNativeRoots(raw.roots, expectedPostId(input.postUrl));
      const nextLoader = raw.roots.length && raw.loaderSrc && raw.cursor ? validateRedditNativeLoader(raw.loaderSrc, expectedPostId(input.postUrl), raw.cursor) : undefined;
      assertNativeContinuationAdvance({ requestLoaderSrc: loader.src, nextLoaderSrc: nextLoader?.src, previousFirstRootId: input.previousFirstRootId, firstRootId: projection.firstNativeRootId });
      return {
        postId: expectedPostId(input.postUrl),
        ...projection,
        ...(nextLoader ? { loader: nextLoader } : {}),
        requestedUrl: input.postUrl,
        collectedAt: new Date().toISOString(),
        finalUrlHadChallengeQuery: false,
        loggedOut: true,
        batchKind: 'continuation',
        partialContentType: raw.contentType,
      };
      });
    },
    close,
  };
}

function expectedPostId(postUrl: string): string {
  const match = /\/comments\/([0-9a-z]{1,13})(?:\/|$)/.exec(new URL(postUrl).pathname);
  if (!match) throw new AppError('invalid_argument', 'Reddit 评论页 URL 缺少帖子 ID');
  return 't3_' + match[1];
}

export const productionRedditNativeDriverFactory: RedditNativeDriverFactory = {
  async open(input) {
    const marker = await readRedditNativeVerificationMarker();
    if (!marker) throw challengeError('Reddit 根评论原生续取需要先完成专用匿名浏览器的一次人机验证');
    return createPlaywrightBrowser(input.profileDir, marker.mode === 'headed' ? false : config.headless);
  },
};

export async function readRedditNativeVerificationMarker(markerPath = REDDIT_NATIVE_MARKER_PATH): Promise<RedditNativeVerificationMarker | undefined> {
  let text: string;
  try { text = await readFile(markerPath, 'utf8'); } catch { return undefined; }
  try {
    const value = JSON.parse(text) as Record<string, unknown>;
    if (value.version !== 1 || typeof value.verifiedAt !== 'string' || !Number.isFinite(Date.parse(value.verifiedAt))
      || value.profile !== 'anonymous-profile' || value.loggedOut !== true) return undefined;
    return { version: 1, verifiedAt: new Date(Date.parse(value.verifiedAt)).toISOString(), profile: 'anonymous-profile', target: typeof value.target === 'string' ? value.target.slice(0, 300) : REDDIT_NATIVE_VERIFY_TARGET, mode: 'headed', loggedOut: true };
  } catch { return undefined; }
}

export async function writeRedditNativeVerificationMarker(marker: RedditNativeVerificationMarker, markerPath = REDDIT_NATIVE_MARKER_PATH): Promise<void> {
  await mkdir(path.dirname(markerPath), { recursive: true });
  const temp = markerPath + '.' + process.pid + '.tmp';
  await writeFile(temp, JSON.stringify(marker), { encoding: 'utf8', mode: 0o600 });
  await rename(temp, markerPath);
}

/** One owner-visible normal verification on the dedicated profile. The agent never
 * solves or reads the challenge; success is the public comment tree plus a logged-out UI. */
export async function verifyRedditAnonymousProfile(options: { waitMs?: number; target?: string } = {}): Promise<{ verified: true; profileDir: string; verifiedAt: string; target: string; mode: 'headed'; loggedOut: true }> {
  const waitMs = options.waitMs ?? config.loginWaitMs;
  const target = options.target ?? REDDIT_NATIVE_VERIFY_TARGET;
  const expected = expectedPostId(target);
  const root = browserProfileDir('reddit');
  const release = await acquireProfileLock(root, waitMs + 60000);
  let context: BrowserContext | undefined;
  let closeTask: Promise<void> | undefined;
  const close = () => closeTask ??= context ? context.close() : Promise.reject(new AppError('internal', 'Reddit 验证浏览器启动状态不确定'));
  try {
    context = await launch(REDDIT_NATIVE_PROFILE_DIR, { headless: false, timeoutMs: waitMs });
    const page = context.pages()[0] ?? await context.newPage();
    await page.goto(target, { waitUntil: 'domcontentloaded', timeout: 60000 });
    process.stderr.write('请在弹出的 Reddit 窗口完成正常人机验证；不要登录。命令会自动检查评论页。\n');
    const deadline = Date.now() + waitMs;
    let lastNotice = Date.now();
    while (Date.now() < deadline) {
      await page.waitForTimeout(2000);
      if (await page.locator('shreddit-comment-tree').count().catch(() => 0)) {
        const info = await page.evaluate(() => {
          const tree = document.querySelector('shreddit-comment-tree');
          return {
            postId: tree?.getAttribute('post-id') ?? null,
            roots: tree ? Array.from(tree.querySelectorAll('shreddit-comment')).filter(el => el.getAttribute('depth') === '0').length : 0,
            loggedOut: !!document.querySelector('a[href*="/login/"]'),
            loginText: /log in|登录|sign in/i.test((document.body.innerText || '').slice(0, 4000)),
          };
        });
        if (info.postId !== expected) throw new AppError('parse_failed', '验证页目标帖子身份不符');
        if (!info.loggedOut) throw challengeError('专用配置处于登录状态；请退出登录后重新验证（本项目只使用匿名公开内容）');
        const verifiedAt = new Date().toISOString();
        await close();
        await writeRedditNativeVerificationMarker({ version: 1, verifiedAt, profile: 'anonymous-profile', target, mode: 'headed', loggedOut: true });
        return { verified: true, profileDir: REDDIT_NATIVE_PROFILE_DIR, verifiedAt, target, mode: 'headed', loggedOut: true };
      }
      const pageClass = await page.evaluate(() => {
        const body = (document.body.innerText || '').slice(0, 8000);
        return {
          block: /You've been blocked by network security/i.test(body),
          challenge: /Prove your humanity/i.test(document.title + ' ' + body),
          login: /log in|登录|sign in/i.test(body),
        };
      }).catch(() => ({ block: false, challenge: false, login: false }));
      if (pageClass.block) throw new AppError('risk_control', 'Reddit 返回网络封禁页；请检查出口/浏览器条件后重新验证，不自动重试');
      if (isRedditChallengeUrl(page.url()) || pageClass.challenge) {
        if (Date.now() - lastNotice > 30000) { process.stderr.write('仍在等待 Reddit 人机验证…\n'); lastNotice = Date.now(); }
        continue;
      }
      if (pageClass.login && Date.now() - lastNotice > 30000) { process.stderr.write('页面要求登录；本项目只使用匿名公开内容，请不要登录。等待正常公开页面…\n'); lastNotice = Date.now(); }
    }
    throw new AppError('timeout', '等待 Reddit 人机验证超时', { hint: '重新运行 reddit-verify；不要登录' });
  } finally {
    try { await close(); }
    catch { throw new AppError('internal', 'Reddit 验证浏览器关闭状态不确定，未发布新验证标记，profile 锁已保留'); }
    await release();
  }
}
