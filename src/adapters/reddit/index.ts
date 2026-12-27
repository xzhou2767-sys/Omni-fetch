import {opsIdentity} from '../../core/ops-audit.js';
import {dispatchOperation} from '../../core/admission.js';
import { randomUUID, createHash } from 'node:crypto';
import type {
  AdapterCommentOptions, AdapterListOptions, AdapterPage, AdapterSearchOptions, ContentAdapter, NativeCursor,
} from '../contract.js';
import type {
  CommentRef, CommentV2, CommentsV2, ContentRef, DetailV2, ListV2, MediaV2, SearchV2, SourceV2,
} from '../../core/contract-v2.js';
import type { CallOptions } from '../../core/types.js';
import { AppError } from '../../core/errors.js';
import type { PageDelivery } from '../../core/list.js';
import { Deadline } from '../../core/deadline.js';
import { browserProfileDir, presets } from '../../core/config.js';
import { localAccountStatus } from '../../core/accounts.js';
import { assertSessionLease, leaseOperation, retainSessionLeaseRoot, sessionLeaseDeadline, withSessionLease, type SessionLease } from '../../core/session.js';
import type { GuardedOperation, PlatformRuntime } from '../runtime.js';
import { attachRuntimeRiskAndHandoff } from '../../core/runtime-risk.js';
import { REDDIT_USER_AGENT, fetchRedditEmbed, fetchRedditRss, type RedditFetch, type RedditRssResponse } from './transport.js';
import { parseRedditGallery, redditGalleryEmbedUrl } from './gallery.js';
import {
  postSubredditFromUrl, redditFeedPage, redditPostFromEntry,
  type RedditFeedPage,
} from './feed.js';
import { mapRedditComments } from './comments.js';
import {
  productionRedditNativeDriverFactory, REDDIT_NATIVE_PROFILE_DIR, REDDIT_NATIVE_VERIFY_HINT, validateRedditNativeLoader,
  type RedditNativeDriverFactory,
} from './browser-comments.js';
import { normalizeRedditParent, normalizeRedditPostRef, normalizeSubredditName } from './refs.js';
import { redditCapabilities, redditPlatform, type RedditOperation } from './capabilities.js';
import { createManagedRedditRuntime, type RedditManagedRuntimeDependencies } from './managed.js';

export { redditCapabilities, redditPlatform } from './capabilities.js';
export type { RedditOperation } from './capabilities.js';
export { createManagedRedditRuntime, type RedditManagedRuntimeDependencies, type RedditBrowserSearchCursorV3, type RedditManagedCommentsCursorV2 } from './managed.js';
export { normalizeRedditParent, normalizeRedditPostRef, normalizeSubredditName, parseFullname, fullnameKind, sameRedditPost } from './refs.js';
export { assertRedditPageUsable, classifyRedditPage, isRedditBlockedBody, isRedditChallengeUrl, redditBlockedError, redditChallengeError } from './access.js';

const baseRoots = () => ({ [redditPlatform]: browserProfileDir(redditPlatform, 'default') });
const accountRoots = () => ({ [redditPlatform]: browserProfileDir(redditPlatform) });

/**
 * Anonymous identity used to scope cursors.
 *
 * No managed authentication generation exists: this adapter deliberately delivers
 * the anonymous public RSS route only. The constant is not a credential
 * fingerprint; it keeps the cursor scope stable and fails closed only when a
 * future authorized binding replaces it.
 */
export const redditAnonymousBinding = 'reddit.anonymous.v1';
export const REDDIT_PUBLIC_FEED_NOTE = 'Reddit 公开 Atom feed（.rss）只交付其实际字段；score、评论数、图集逐项 URL 等缺失字段不伪造。';

/** Old full RSS snapshots advertised an unproven native continuation.
 * Keep their observed remainder, raw and timestamp, but retire that claim when
 * the remainder is exhausted. Core pagination stays platform-independent. */
export function projectRedditPageDelivery<T>(delivery: PageDelivery<T>): PageDelivery<T> {
  if (!delivery.cached || delivery.delivery.remaining !== 0 || delivery.hasMore !== true) return delivery;
  const raw = (delivery.metadata as { raw?: { sourceKind?: unknown } } | undefined)?.raw;
  if (raw?.sourceKind === 'reddit-browser-native') return delivery;
  return { ...delivery, hasMore: null, nextCursor: null, delivery: { ...delivery.delivery, boundary: 'unknown' } };
}

const DEFAULT_FEED_LIMIT = 25;
const MAX_FEED_LIMIT = 100;
const LEGACY_INPUTS = ['bvid', 'cid', 'page', 'kind', 'partitionId'] as const;

export interface RedditListSurface {
  kind: 'popular' | 'subreddit';
  sort: 'new' | 'hot';
  requiresSubreddit: boolean;
  tab: string;
}
/**
 * Surfaces with separate real 2026-11-06 Atom-feed head evidence. Native after
 * continuation remains unverified on every surface. The feed path itself is not a
 * claim about recommendation meaning or all-community coverage.
 */
export const REDDIT_LIST_SURFACES: Readonly<Record<string, RedditListSurface>> = Object.freeze({
  'popular/new': { kind: 'popular', sort: 'new', requiresSubreddit: false, tab: 'r/popular new submissions' },
  'popular/hot': { kind: 'popular', sort: 'hot', requiresSubreddit: false, tab: 'r/popular hot feed order (not a recommendation claim)' },
  'subreddit/new': { kind: 'subreddit', sort: 'new', requiresSubreddit: true, tab: 'community new submissions' },
});

export interface RedditCursorV1 {
  v: 1;
  kind: 'search' | 'list' | 'comments';
  after: string;
  [key: string]: unknown;
}

/** Only the first site-search crossing is supported by the 2026-11-10 method.
 * count includes every native position (including t5), never delivery limit. */
export interface RedditSearchCursorV2 {
  v: 2;
  kind: 'search';
  keyword: string;
  after: string;
  batchLimit: 25;
  count: 25;
}

/** Explicit native root-comment continuation from the dedicated public page. */
export interface RedditNativeCommentsCursorV2 {
  v: 2;
  kind: 'comments';
  source: 'native';
  post: string;
  order: 'confidence';
  loaderSrc: string;
  cursor: string;
  /** First root of the batch that issued this cursor, for fallback detection. */
  firstId?: string;
  /** Root count of the batch that issued this cursor. */
  count?: number;
}

interface RedditFetchedFeed {
  batchId: string;
  response: RedditRssResponse;
  page: RedditFeedPage;
  request: Record<string, unknown>;
}

export interface RedditRuntimeDependencies extends RedditManagedRuntimeDependencies {
  /** Legacy Atom test seam (Reddit retired public .rss on 2026-11-22). */
  fetch?: RedditFetch;
  /** Legacy anonymous dedicated-profile native root comments test seam. */
  browserComments?: RedditNativeDriverFactory;
}

function timeout(options: CallOptions = {}): number {
  if (options.timeoutMs !== undefined) {
    if (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0) throw new AppError('invalid_argument', 'Reddit timeoutMs 必须为有限正数');
    return options.timeoutMs;
  }
  if (options.preset !== undefined && !Object.hasOwn(presets.timeoutMs, options.preset)) throw new AppError('invalid_argument', '未知时间预算 preset');
  return presets.timeoutMs[options.preset ?? 'balanced'];
}

function batchDeadline(lease: SessionLease, options: CallOptions, provided?: Deadline): Deadline {
  return sessionLeaseDeadline(lease, redditPlatform) ?? provided ?? new Deadline(timeout(options));
}

function feedLimit(limit: number | undefined, fallback = DEFAULT_FEED_LIMIT): number {
  return Math.min(MAX_FEED_LIMIT, Math.max(fallback, limit ?? fallback));
}

function hasOnlyKeys(value: Record<string, unknown> | undefined, allowed: readonly string[]): boolean {
  return value === undefined || Object.keys(value).every(key => allowed.includes(key));
}

function searchSubreddit(filters: Record<string, unknown> | undefined): string | undefined {
  if (filters === undefined) return undefined;
  if (!filters || typeof filters !== 'object' || Array.isArray(filters)) throw new AppError('invalid_argument', 'Reddit filters 必须是 JSON 对象');
  if (!hasOnlyKeys(filters, ['subreddit'])) throw new AppError('unsupported', 'Reddit 搜索只登记了 subreddit 筛选；未取证的排序/时间参数不接受');
  if (filters.subreddit === undefined) return undefined;
  return normalizeSubredditName(filters.subreddit as string);
}

function validateAdapterSearch(options: AdapterSearchOptions): void {
  if (!options || typeof options.keyword !== 'string' || !options.keyword.trim()) throw new AppError('invalid_argument', '关键词不能为空');
  if (options.paginationMode !== 'cursor') throw new AppError('unsupported', 'Reddit 搜索仅支持显式 cursor 模式');
  if (options.page !== undefined) throw new AppError('invalid_argument', 'Reddit cursor 搜索不接受 page');
  searchSubreddit(options.filters);
  timeout(options);
}

interface ListQuery { surface: string; subreddit?: string }
function validateAdapterList(options: AdapterListOptions): ListQuery {
  if (!options || typeof options.surface !== 'string' || !options.surface.trim()) throw new AppError('invalid_argument', 'Reddit 列表需要 surface');
  const surface = Object.hasOwn(REDDIT_LIST_SURFACES, options.surface) ? REDDIT_LIST_SURFACES[options.surface] : undefined;
  if (!surface) throw new AppError('unsupported', 'Reddit 列表入口未登记: ' + options.surface, { hint: '已登记: ' + Object.keys(REDDIT_LIST_SURFACES).join(', ') });
  const parameters = options.parameters;
  if (parameters !== undefined && (!parameters || typeof parameters !== 'object' || Array.isArray(parameters))) throw new AppError('invalid_argument', 'Reddit parameters 必须是 JSON 对象');
  if (!hasOnlyKeys(parameters, ['subreddit'])) throw new AppError('unsupported', 'Reddit 列表不接受未登记的栏目参数');
  const rawSubreddit = parameters?.subreddit;
  if (surface.requiresSubreddit) {
    if (typeof rawSubreddit !== 'string' || !rawSubreddit.trim()) throw new AppError('invalid_argument', 'subreddit/new 需要 parameters.subreddit');
    return { surface: options.surface, subreddit: normalizeSubredditName(rawSubreddit) };
  }
  if (rawSubreddit !== undefined) throw new AppError('invalid_argument', 'popular/new 不接受 parameters.subreddit');
  return { surface: options.surface };
}

function validateNativeCursor(value: NativeCursor, expected: Record<string, unknown>): RedditCursorV1 {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new AppError('invalid_argument', 'Reddit 原生游标无效');
  const cursor = value as Record<string, unknown>;
  if (cursor.v !== 1 || typeof cursor.kind !== 'string' || typeof cursor.after !== 'string' || !cursor.after) throw new AppError('invalid_argument', 'Reddit 原生游标结构无效');
  if (Object.keys(cursor).some(key => !['v', 'after', ...Object.keys(expected)].includes(key))) throw new AppError('invalid_argument', 'Reddit 原生游标含范围外字段');
  for (const [key, expectedValue] of Object.entries(expected)) {
    if (cursor[key] !== expectedValue) throw new AppError('invalid_argument', 'Reddit 原生游标作用域不匹配: ' + key);
  }
  return cursor as RedditCursorV1;
}

/** Preserve old scope errors, but never replay an unverified native after.
 * Public signed snapshot remainders are handled before this batch seam. */
function rejectUnverifiedContinuation(value: NativeCursor | undefined, expected: Record<string, unknown>): void {
  if (value === undefined) return;
  validateNativeCursor(value, expected);
  throw new AppError('unsupported', 'Reddit 旧 v1 搜索/列表原生 after 不具备当前获准续取保证；不执行该原生游标', { hint: '已有快照余项仍可读取；不会静默重拉首批。仅新 v2 无筛选站搜首个跨批可按已证范围续取。' });
}

function searchContinuation(options: AdapterSearchOptions, subreddit: string | undefined): RedditSearchCursorV2 | undefined {
  if (options.cursor === undefined) return undefined;
  const value = options.cursor;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new AppError('invalid_argument', 'Reddit 搜索原生游标无效');
  const cursor = value as Record<string, unknown>;
  // A valid old v1 remains unsupported, while its old scope/shape errors remain invalid.
  if (cursor.v === 1) rejectUnverifiedContinuation(value, { kind: 'search', keyword: options.keyword, ...(subreddit ? { subreddit } : {}) });
  const keys = ['v', 'kind', 'keyword', 'after', 'batchLimit', 'count'];
  if (Object.keys(cursor).length !== keys.length || Object.keys(cursor).some(key => !keys.includes(key))
    || cursor.v !== 2 || cursor.kind !== 'search' || typeof cursor.keyword !== 'string'
    || cursor.keyword !== options.keyword || typeof cursor.after !== 'string' || !/^t3_[0-9a-z]{1,13}$/.test(cursor.after)
    || cursor.batchLimit !== DEFAULT_FEED_LIMIT || cursor.count !== DEFAULT_FEED_LIMIT) {
    throw new AppError('invalid_argument', 'Reddit 搜索 v2 原生游标结构或查询作用域不匹配');
  }
  if (options.filters !== undefined || subreddit !== undefined) throw new AppError('invalid_argument', 'Reddit 搜索 v2 原生游标仅适用于无筛选的站内搜索');
  return cursor as unknown as RedditSearchCursorV2;
}

function sourceOf(fetched: RedditFetchedFeed, tab: string, limitations: string[] = []): SourceV2 {
  return {
    method: 'unknown',
    pageUrl: fetched.response.finalUrl,
    tab,
    collectedAt: fetched.response.collectedAt,
    limitations: [
      '来源是 Reddit 公开 Atom feed（.rss）的 HTTP 响应，不是页面 XHR、页面状态或 DOM',
      '公开 feed 不含 score、评论数、图集逐项 URL 等字段；完整 XML 保留在 raw',
      ...limitations,
    ],
  };
}

function rawOf(fetched: RedditFetchedFeed): Record<string, unknown> {
  return {
    batchId: fetched.batchId,
    sourceKind: 'reddit-public-atom-feed',
    userAgent: REDDIT_USER_AGENT,
    requestedUrl: fetched.response.requestedUrl,
    finalUrl: fetched.response.finalUrl,
    status: fetched.response.status,
    contentType: fetched.response.contentType,
    collectedAt: fetched.response.collectedAt,
    request: fetched.request,
    feed: fetched.page.raw.feed,
    xml: fetched.page.raw.xml,
  };
}

function feedUrlForSearch(keyword: string, subreddit: string | undefined, limit: number, continuation?: RedditSearchCursorV2): string {
  const base = subreddit
    ? 'https://www.reddit.com/r/' + subreddit + '/search.rss'
    : 'https://www.reddit.com/search.rss';
  const url = new URL(base);
  url.searchParams.set('q', keyword);
  url.searchParams.set('limit', String(limit));
  if (subreddit) url.searchParams.set('restrict_sr', 'on');
  if (continuation) {
    url.searchParams.set('after', continuation.after);
    url.searchParams.set('count', String(continuation.count));
  }
  return url.href;
}

function feedUrlForList(surface: RedditListSurface, subreddit: string | undefined, limit: number): string {
  const base = subreddit
    ? 'https://www.reddit.com/r/' + subreddit + '/' + surface.sort + '/.rss'
    : 'https://www.reddit.com/r/popular/' + surface.sort + '/.rss';
  const url = new URL(base);
  url.searchParams.set('limit', String(limit));
  return url.href;
}

interface PostTarget { ref: ContentRef; postId: string; subreddit?: string; pageUrl?: string }
function resolvePostTarget(input: ContentRef): PostTarget {
  const ref = normalizeRedditPostRef(input);
  const postId = ref.id.slice(3);
  const subreddit = input.id.startsWith('t3_') ? undefined : postSubredditFromUrl(input.id);
  // Keep the caller's already validated public permalink for the native browser.
  // The shortened /comments/id/ representation can serve a different shell;
  // stripping an observed slug discards the working page locator.
  const pageUrl = input.id.trim().startsWith('t3_') ? undefined : new URL(input.id.trim());
  if (pageUrl) pageUrl.hostname = 'www.reddit.com';
  return { ref, postId, ...(subreddit ? { subreddit } : {}), ...(pageUrl ? { pageUrl: pageUrl.href } : {}) };
}

function postFeedUrl(target: PostTarget, limit: number): string {
  const base = target.subreddit
    ? 'https://www.reddit.com/r/' + target.subreddit + '/comments/' + target.postId + '/.rss'
    : 'https://www.reddit.com/comments/' + target.postId + '/.rss';
  const url = new URL(base);
  url.searchParams.set('limit', String(limit));
  return url.href;
}

function commentsFeedUrl(target: PostTarget, limit: number, parent?: CommentRef): string {
  if (!parent) {
    const url = new URL(postFeedUrl(target, limit));
    url.searchParams.set('depth', '1');
    return url.href;
  }
  const url = new URL('https://www.reddit.com/comments/' + target.postId + '/post/' + parent.id.slice(3) + '/.rss');
  url.searchParams.set('limit', String(limit));
  url.searchParams.set('depth', '2');
  return url.href;
}

function nativePostUrl(target: PostTarget): string {
  if (target.pageUrl) return target.pageUrl;
  return target.subreddit
    ? 'https://www.reddit.com/r/' + target.subreddit + '/comments/' + target.postId + '/'
    : 'https://www.reddit.com/comments/' + target.postId + '/';
}

function nativeCommentsCursor(value: NativeCursor, target: PostTarget): RedditNativeCommentsCursorV2 {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new AppError('invalid_argument', 'Reddit 原生评论游标结构无效');
  const cursor = value as Record<string, unknown>;
  const required = ['v', 'kind', 'source', 'post', 'order', 'loaderSrc', 'cursor'];
  const allowed = new Set([...required, 'firstId', 'count']);
  if (required.some(key => !(key in cursor)) || Object.keys(cursor).some(key => !allowed.has(key))) throw new AppError('invalid_argument', 'Reddit 原生评论游标含范围外字段');
  if (cursor.v !== 2 || cursor.kind !== 'comments' || cursor.source !== 'native' || cursor.post !== target.ref.id
    || cursor.order !== 'confidence' || typeof cursor.loaderSrc !== 'string' || typeof cursor.cursor !== 'string') {
    throw new AppError('invalid_argument', 'Reddit 原生评论游标作用域不匹配');
  }
  if (cursor.firstId !== undefined && (typeof cursor.firstId !== 'string' || !/^t1_[0-9a-z]{1,13}$/.test(cursor.firstId))) throw new AppError('invalid_argument', 'Reddit 原生评论游标首根身份无效');
  if (cursor.count !== undefined && (typeof cursor.count !== 'number' || !Number.isSafeInteger(cursor.count) || cursor.count < 1)) throw new AppError('invalid_argument', 'Reddit 原生评论游标批尺寸无效');
  const loader = validateRedditNativeLoader(cursor.loaderSrc, target.ref.id, cursor.cursor);
  return {
    v: 2, kind: 'comments', source: 'native', post: target.ref.id, order: 'confidence', loaderSrc: loader.src, cursor: loader.cursor,
    ...(typeof cursor.firstId === 'string' ? { firstId: cursor.firstId } : {}),
    ...(typeof cursor.count === 'number' ? { count: cursor.count } : {}),
  };
}

function commentPathScope(pathname: string): { post: string; parent?: string } | undefined {
  const match = /^\/(?:r\/[A-Za-z0-9][A-Za-z0-9_]{1,20}\/)?comments\/([0-9a-z]{1,13})(?:\/[A-Za-z0-9_-]+)?(?:\/([0-9a-z]{1,13}))?\/\.rss$/.exec(pathname);
  return match ? { post: 't3_' + match[1], ...(match[2] ? { parent: 't1_' + match[2] } : {}) } : undefined;
}

function assertCommentFeedScope(fetched: RedditFetchedFeed, requestedUrl: string): void {
  const expected = new URL(requestedUrl);
  const expectedPath = commentPathScope(expected.pathname);
  const expectedQuery = [...expected.searchParams.keys()].sort();
  const candidates = [fetched.response.finalUrl, fetched.page.raw.feed.self, fetched.page.raw.feed.id];
  const valid = Boolean(expectedPath) && candidates.every(candidate => {
    if (!candidate) return false;
    let actual: URL;
    try { actual = new URL(candidate, expected); } catch { return false; }
    const path = commentPathScope(actual.pathname);
    const query = [...actual.searchParams.keys()].sort();
    return actual.origin === expected.origin && !actual.username && !actual.password && !actual.port
      && path?.post === expectedPath!.post && path?.parent === expectedPath!.parent
      && JSON.stringify(query) === JSON.stringify(expectedQuery)
      && expectedQuery.every(key => actual.searchParams.getAll(key).length === 1 && actual.searchParams.get(key) === expected.searchParams.get(key));
  });
  if (!valid) throw new AppError('parse_failed', 'Reddit feed 的最终URL、feed.self或feed.id未闭合目标帖子、父评论及depth范围');
}

/**
 * Response-scope guard for search and list batches.
 *
 * The 2026-11-10 search observation and every list fixture echo the request in
 * the final URL, `feed.self` and `feed.id` (the feed id is a relative path such
 * as `/search.rss?q=weather&limit=25`). Those three must therefore close the
 * same entry (path), keyword/community flag and continuation position
 * (after/count) that this batch asked for. A response that describes another
 * entry or another query shape is refused instead of being delivered as this
 * batch.
 *
 * Batch size is recorded rather than required to equal the request: a platform
 * may serve a different native size, the number actually delivered is already
 * taken from the response, and hiding the difference would be worse than
 * keeping it visible in the source limitations.
 */
function assertFeedScope(fetched: RedditFetchedFeed, requestedUrl: string): { echoedLimit: number } {
  const expected = new URL(requestedUrl);
  const candidates = [fetched.response.finalUrl, fetched.page.raw.feed.self, fetched.page.raw.feed.id];
  const echoedLimits: number[] = [];
  const valid = candidates.every((candidate, position) => {
    if (!candidate) return false;
    let actual: URL;
    try { actual = new URL(candidate, expected); } catch { return false; }
    if (actual.origin !== expected.origin || actual.username || actual.password || actual.port) return false;
    if (actual.pathname !== expected.pathname) return false;
    if ([...actual.searchParams.keys()].some(key => !expected.searchParams.has(key))) return false;
    for (const key of expected.searchParams.keys()) {
      if (key === 'limit') continue; // Batch size is recorded, not treated as scope.
      const values = actual.searchParams.getAll(key);
      if (values.length !== 1 || values[0] !== expected.searchParams.get(key)) return false;
    }
    // Batch size must be a single, unambiguous positive integer echo.
    const limitValues = actual.searchParams.getAll('limit');
    if (limitValues.length !== 1 || !/^[1-9][0-9]*$/.test(limitValues[0]!)) return false;
    // The feed's own echo is the batch-size fact; the transport-level final URL
    // may be the requested URL itself when a server omits it.
    if (position > 0) echoedLimits.push(Number(limitValues[0]));
    return true;
  });
  if (!valid) throw new AppError('parse_failed', 'Reddit feed 的最终URL、feed.self或feed.id未闭合本次请求的入口、查询及续取位置');
  if (echoedLimits.length !== 2 || echoedLimits[0] !== echoedLimits[1]) {
    throw new AppError('parse_failed', 'Reddit feed 的 feed.self 与 feed.id 对原生批尺寸的回显不一致');
  }
  return { echoedLimit: echoedLimits[0]! };
}

function scopeNotes(requestedUrl: string, echoedLimit: number): string[] {
  const requested = Number(new URL(requestedUrl).searchParams.get('limit'));
  return requested === echoedLimit
    ? []
    : ['响应回显的原生批尺寸 limit=' + echoedLimit + ' 与请求 limit=' + requested + ' 不同；交付仍按调用方 limit 与快照余项，并保留该差异'];
}

function selectPost(page: RedditFeedPage, root: ContentRef) {
  const entry = page.raw.feed.entries.find(item => item.id === root.id);
  if (!entry) throw new AppError('parse_failed', 'Reddit feed 未包含目标帖子；删除、权限或版面改版均未知', { hint: '保留源 URL 与原始 feed 事实；不把缺失推测为已删除' });
  const item = redditPostFromEntry(entry);
  if (!item) throw new AppError('parse_failed', 'Reddit 目标条目不是可映射的 t3 帖子');
  return item;
}

/** Public input validation shared by MCP and CLI; validates shape only. */
export function validateRedditRequest(operation: RedditOperation, input: Record<string, unknown>): void {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new AppError('invalid_argument', 'Reddit 请求参数必须是对象');
  if (input.contractVersion !== 2) throw new AppError('unsupported', 'Reddit 内容需要 contractVersion: 2', { hint: 'Reddit 只提供 v2 契约；旧版接口不适用' });
  for (const key of LEGACY_INPUTS) if (input[key] !== undefined) throw new AppError('invalid_argument', 'Reddit 不接受旧参数 ' + key);
  if (input.limit !== undefined && (typeof input.limit !== 'number' || !Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > 1000)) throw new AppError('invalid_argument', 'Reddit limit 必须为 1..1000 的安全整数');
  if (input.cursor !== undefined && (typeof input.cursor !== 'string' || !input.cursor.trim())) throw new AppError('invalid_argument', 'Reddit cursor 必须为非空字符串');
  if (input.timeout_ms !== undefined && (typeof input.timeout_ms !== 'number' || !Number.isFinite(input.timeout_ms) || input.timeout_ms <= 0)) throw new AppError('invalid_argument', 'Reddit timeout_ms 必须为有限正数');
  if (operation === 'search') {
    if (typeof input.keyword !== 'string' || !input.keyword.trim()) throw new AppError('invalid_argument', 'Reddit 搜索关键词不能为空');
    if (input.paginationMode !== 'cursor') throw new AppError('unsupported', 'Reddit 搜索需要显式 paginationMode: cursor');
    searchSubreddit(input.filters as Record<string, unknown> | undefined);
  }
  if (operation === 'list') {
    if (typeof input.surface !== 'string' || !input.surface.trim()) throw new AppError('invalid_argument', 'Reddit 列表需要 surface');
    const surface = Object.hasOwn(REDDIT_LIST_SURFACES, input.surface) ? REDDIT_LIST_SURFACES[input.surface] : undefined;
    if (!surface) throw new AppError('unsupported', 'Reddit 列表入口未登记: ' + input.surface);
    if (input.parameters !== undefined && (!input.parameters || typeof input.parameters !== 'object' || Array.isArray(input.parameters))) throw new AppError('invalid_argument', 'Reddit parameters 必须是 JSON 对象');
    const parameters = input.parameters as Record<string, unknown> | undefined;
    if (!hasOnlyKeys(parameters, ['subreddit'])) throw new AppError('unsupported', 'Reddit 列表不接受未登记的栏目参数');
    const subreddit = parameters?.subreddit;
    if (surface.requiresSubreddit) {
      if (typeof subreddit !== 'string' || !subreddit.trim()) throw new AppError('invalid_argument', 'subreddit/new 需要 parameters.subreddit');
      normalizeSubredditName(subreddit);
    } else if (subreddit !== undefined) throw new AppError('invalid_argument', 'popular/new 不接受 parameters.subreddit');
  }
  if (operation === 'detail' || operation === 'resolveMedia' || operation === 'comments') {
    if (typeof input.id !== 'string' || !input.id.trim()) throw new AppError('invalid_argument', 'Reddit 需要内容 ID 或帖子 URL');
    const root = normalizeRedditPostRef({ platform: redditPlatform, id: input.id });
    if (operation === 'comments' && input.parent !== undefined) normalizeRedditParent(input.parent as CommentRef, root);
  }
}

export function createRedditRuntime(dependencies: RedditRuntimeDependencies = {}): PlatformRuntime {
  if (!dependencies.fetch && !dependencies.browserComments) {
    return createManagedRedditRuntime(dependencies);
  }
  const fetchImpl = dependencies.fetch;
  let runtime: PlatformRuntime;

  async function fetchFeed(url: string, options: CallOptions, lease: SessionLease, provided?: Deadline, request: Record<string, unknown> = {}): Promise<RedditFetchedFeed> {
    const deadline = batchDeadline(lease, options, provided);
    const response = await fetchRedditRss(url, deadline, { ...(fetchImpl ? { fetch: fetchImpl } : {}), ...(options.signal ? { signal: options.signal } : {}) });
    let page: RedditFeedPage;
    try { page = redditFeedPage(response.xml); }
    catch (error) { throw new AppError('parse_failed', 'Reddit Atom feed 解析失败', { cause: error }); }
    deadline.remaining(); // Parsing shares the original call budget; it is not an independent allowance.
    if (options.signal?.aborted) throw new AppError('timeout', 'Reddit 调用已取消');
    return { batchId: 'reddit-batch-' + randomUUID(), response, page, request: { ...request, url } };
  }

  async function searchBatch(options: AdapterSearchOptions, lease: SessionLease, provided?: Deadline): Promise<AdapterPage<SearchV2>> {
    validateAdapterSearch(options);
    const subreddit = searchSubreddit(options.filters);
    const continuation = searchContinuation(options, subreddit);
    const siteSearch = options.filters === undefined && subreddit === undefined;
    // Native batch size is independent of the caller's per-delivery limit.
    const limit = siteSearch ? DEFAULT_FEED_LIMIT : feedLimit(options.limit);
    const url = feedUrlForSearch(options.keyword, subreddit, limit, continuation);
    const fetched = await fetchFeed(url, options, lease, provided, { kind: 'search', keyword: options.keyword, limit, ...(subreddit ? { subreddit } : {}), ...(continuation ? { after: continuation.after, count: continuation.count } : {}) });
    const scope = assertFeedScope(fetched, url);
    const entries = fetched.page.raw.feed.entries;
    const lastNativeId = entries.at(-1)?.id;
    // The first crossing is only evidenced at the fixed native size of 25; a
    // response echoing another size cannot bind after/count=25 to it.
    const nativeSizeProven = scope.echoedLimit === DEFAULT_FEED_LIMIT;
    if (continuation && !nativeSizeProven) {
      throw new AppError('parse_failed', 'Reddit 搜索原生跨批的响应批尺寸回显与已证的 25 不一致；不按 count=25 继续');
    }
    // Never skip trailing t5/unknown entries to manufacture a t3 anchor.
    const native: RedditSearchCursorV2 | undefined = siteSearch && !continuation && nativeSizeProven && entries.length === DEFAULT_FEED_LIMIT
      && typeof lastNativeId === 'string' && /^t3_[0-9a-z]{1,13}$/.test(lastNativeId)
      ? { v: 2, kind: 'search', keyword: options.keyword, after: lastNativeId, batchLimit: 25, count: 25 }
      : undefined;
    return {
      contractVersion: 2,
      operation: 'search',
      keyword: options.keyword,
      positions: fetched.page.positions,
      source: sourceOf(fetched, subreddit ? 'subreddit search: r/' + subreddit : 'site-wide search', [
        '搜索结果是 Atom feed 的原生顺序；未按相关性、时间或本地规则重排',
        ...(siteSearch ? [
          '无筛选站搜原生批次固定25，首个跨批使用 after+count=25 配对定位；2026-11-10 weather方法与独立生产CLI首批/余项/首跨链已留证，实际MCP仅验证快照回放，适用范围仍有限',
          continuation ? '本次为首个原生跨批；更深原生续取未验证，只保留本批快照余项'
            : native ? '首批恰25个原生位置且实际末项为合法t3；原生游标count包含全部位置，不按帖子数或交付limit计算'
              : '本批不满足首个原生跨批的条件（恰25个原生位置、实际末项为合法t3、回显批尺寸为25）；仅交付本批与快照余项',
        ] : ['筛选或社区搜索的原生续批未验证；仅提供本批与快照余项']),
        ...(subreddit ? ['r/<sub>/search.rss?restrict_sr=on 的社区内搜索结果'] : []),
        '最终URL、feed.self与feed.id已闭合本次请求的入口、查询及续取位置；批尺寸单独记录',
        ...scopeNotes(url, scope.echoedLimit),
      ]),
      hasMore: fetched.page.positions.length === 0 ? false : null,
      ...(native ? { nextCursor: native as unknown as NativeCursor } : {}),
      raw: { ...rawOf(fetched), positions: fetched.page.records.map(record => ({ index: record.index, id: record.id, kind: record.kind })) },
    };
  }

  async function listBatch(options: AdapterListOptions, lease: SessionLease, provided?: Deadline): Promise<AdapterPage<ListV2>> {
    const query = validateAdapterList(options);
    const surface = REDDIT_LIST_SURFACES[query.surface]!;
    const limit = feedLimit(options.limit);
    rejectUnverifiedContinuation(options.cursor, { kind: 'list', surface: query.surface, ...(query.subreddit ? { subreddit: query.subreddit } : {}) });
    const url = feedUrlForList(surface, query.subreddit, limit);
    const fetched = await fetchFeed(url, options, lease, provided, { kind: 'list', surface: query.surface, ...(query.subreddit ? { subreddit: query.subreddit } : {}) });
    const scope = assertFeedScope(fetched, url);
    return {
      contractVersion: 2,
      operation: 'list',
      surface: query.surface,
      positions: fetched.page.positions,
      source: sourceOf(fetched, surface.tab, ['排序为平台路径 /' + surface.sort + ' 的原生顺序；不改写为其它排序', '该入口的原生 after 续批尚无同范围真实链证据；只提供本批及快照余项', '最终URL、feed.self与feed.id已闭合本次请求的入口路径；批尺寸单独记录', ...scopeNotes(url, scope.echoedLimit)]),
      hasMore: fetched.page.positions.length === 0 ? false : null,
      raw: { ...rawOf(fetched), positions: fetched.page.records.map(record => ({ index: record.index, id: record.id, kind: record.kind })) },
    };
  }

  async function detailWithLease(target: PostTarget, options: CallOptions, lease: SessionLease, provided?: Deadline): Promise<DetailV2> {
    timeout(options);
    const fetched = await fetchFeed(postFeedUrl(target, feedLimit(100, 100)), options, lease, provided, { kind: 'detail', post: target.ref.id, ...(target.subreddit ? { subreddit: target.subreddit } : {}) });
    const item = selectPost(fetched.page, target.ref);
    return {
      contractVersion: 2,
      operation: 'detail',
      item,
      source: sourceOf(fetched, 'post + comments Atom feed', ['详情来自帖子与评论共用的公开 feed；该 feed 不提供 score、评论数等字段']),
      raw: { ...rawOf(fetched), post: item.raw },
    };
  }

  async function mediaWithLease(target: PostTarget, options: CallOptions, lease: SessionLease, provided?: Deadline): Promise<MediaV2> {
    const detail = await detailWithLease(target, options, lease, provided);
    const attachments = detail.item.attachments ?? [];
    const galleryUrl = (detail.item.raw as { galleryUrl?: unknown } | undefined)?.galleryUrl;
    if (typeof galleryUrl === 'string') {
      // An explicit resolve_media call follows a positive same-post gallery
      // fact; this is not an error fallback or an automatic media download.
      const gallery = new URL(galleryUrl);
      if (gallery.origin !== 'https://www.reddit.com' || gallery.pathname.replace(/\/$/, '') !== '/gallery/' + target.postId || gallery.search || gallery.hash) {
        throw new AppError('parse_failed', 'Atom 图集链接与目标帖子不符');
      }
      const url = redditGalleryEmbedUrl(detail.item.url ?? '', target.ref);
      const deadline = batchDeadline(lease, options, provided);
      const embed = await leaseOperation(lease, redditPlatform, () => fetchRedditEmbed(url, deadline, { fetch: dependencies.fetch, signal: options.signal }));
      const mapped = parseRedditGallery(embed.html, target.ref);
      if (options.signal?.aborted) throw new AppError('timeout', 'Reddit 调用已取消');
      deadline.remaining();
      return {
        contractVersion: 2, operation: 'resolve_media', ref: target.ref,
        attachments: mapped.attachments,
        source: { method: 'unknown', pageUrl: embed.finalUrl, tab: 'official embed gallery HTML projection', collectedAt: embed.collectedAt, limitations: mapped.raw.losses },
        raw: { atom: detail.raw, atomSource: detail.source, galleryUrl, requestedUrl: embed.requestedUrl, finalUrl: embed.finalUrl, status: embed.status, contentType: embed.contentType, collectedAt: embed.collectedAt, gallery: mapped.raw, selection: 'native img.src for every page in order; srcset retained; no best pick or media fetch' },
      };
    }
    if (!attachments.length) throw new AppError('unsupported', '该 Reddit 帖在已取得 feed 中没有可解析的图片/视频候选；详情仍可独立读取');
    return {
      contractVersion: 2,
      operation: 'resolve_media',
      ref: detail.item.ref,
      attachments,
      source: detail.source,
      raw: {
        ...detail.raw as Record<string, unknown>,
        mediaAttachmentOrder: attachments.map((attachment, index) => ({ index, type: attachment.type, url: attachment.url })),
        selection: 'none; all observed feed attachments in order; no best pick',
        ...(detail.item.raw && typeof detail.item.raw === 'object' && 'galleryUrl' in detail.item.raw ? { galleryUrl: (detail.item.raw as Record<string, unknown>).galleryUrl } : {}),
      },
    };
  }

  async function nativeCommentsBatch(target: PostTarget, options: AdapterCommentOptions, lease: SessionLease, provided?: Deadline): Promise<AdapterPage<CommentsV2>> {
    const deadline = batchDeadline(lease, options, provided);
    const cursor = options.cursor === undefined ? undefined : nativeCommentsCursor(options.cursor, target);
    const factory = dependencies.browserComments ?? productionRedditNativeDriverFactory;
    const driver = await factory.open({ profileDir: REDDIT_NATIVE_PROFILE_DIR });
    try {
      const page = cursor
        ? await driver.next({ postUrl: nativePostUrl(target), loaderSrc: cursor.loaderSrc, cursor: cursor.cursor, ...(cursor.firstId ? { previousFirstRootId: cursor.firstId } : {}), timeoutMs: deadline.remaining(), ...(options.signal ? { signal: options.signal } : {}) })
        : await driver.first({ postUrl: nativePostUrl(target), timeoutMs: deadline.remaining(), ...(options.signal ? { signal: options.signal } : {}) });
      deadline.remaining();
      if (options.signal?.aborted) throw new AppError('timeout', 'Reddit 调用已取消');
      if (!page.loggedOut) throw new AppError('risk_control', 'Reddit 专用配置当前不是未登录状态；请退出登录并重新验证', { hint: REDDIT_NATIVE_VERIFY_HINT });
      const comments: CommentV2[] = page.roots.map(node => ({
        ref: { platform: 'reddit', id: node.id, content: target.ref },
        ...(node.text ? { text: node.text } : {}),
        ...(node.author ? { author: node.author } : {}),
        ...(node.createdAt ? { publishedAt: node.createdAt } : {}),
        raw: node.raw,
      }));
      const native: RedditNativeCommentsCursorV2 | undefined = page.loader
        ? {
          v: 2, kind: 'comments', source: 'native', post: target.ref.id, order: 'confidence', loaderSrc: page.loader.src, cursor: page.loader.cursor,
          ...(page.firstNativeRootId ?? page.roots[0]?.id ? { firstId: page.firstNativeRootId ?? page.roots[0]!.id } : {}),
          count: page.nativeRootCount ?? page.roots.length,
        }
        : undefined;
      const cursorSha256 = page.loader ? createHash('sha256').update(page.loader.cursor).digest('hex') : undefined;
      return {
        contractVersion: 2,
        operation: 'comments',
        content: target.ref,
        comments,
        source: {
          method: 'dom',
          pageUrl: page.requestedUrl,
          tab: cursor ? 'rendered public comment page + same-page more-comments partial' : 'rendered public comment page (confidence order)',
          collectedAt: page.collectedAt,
          limitations: [
            '根评论来自公开评论页的渲染 DOM/同源 partial 投影；页面默认排序为置信度，未选择其它排序',
            '首批通常是页面渲染的 25 个根评论；后续批只使用页面签发 loader 与不透明 cursor，不把首批重读、快照余项或不同排序当作原生前进',
            '长评论可能受页面“阅读更多”控件影响；本模式不点击展开，文本是当前渲染投影',
            '无 loader 时 hasMore 保持未知，不推断评论已全部结束',
            '缺少帖子定位的空根槽保留在 raw.unresolvedRoots，不作为已证明所属关系的评论交付；不推断其删除或隐藏原因',
            '本模式使用已验证的专用有头浏览器配置；2026-11-17 无头模式被 Reddit 网络封禁页拦截，原生调用会短暂打开可见浏览器窗口',
            '指定父回复、任意深度和折叠分支不在本模式；它们继续使用默认 Atom 路径或保持未证',
          ],
        },
        hasMore: page.loader ? true : null,
        ...(native ? { nextCursor: native as unknown as NativeCursor } : {}),
        raw: {
          batchKind: page.batchKind,
          roots: page.roots.map(node => ({ id: node.id, permalink: node.permalink, raw: node.raw })),
          ...(page.nativeRootCount !== undefined ? { nativeRootCount: page.nativeRootCount } : {}),
          ...(page.unresolvedRoots ? { unresolvedRoots: page.unresolvedRoots } : {}),
          loader: page.loader ? { src: page.loader.src, cursorLength: page.loader.cursor.length, cursorSha256 } : null,
          profile: 'anonymous-profile',
          projection: 'DOM/text projection; no Cookie, challenge token, screenshot or full page HTML retained',
          finalUrlHadChallengeQuery: page.finalUrlHadChallengeQuery,
          ...(page.partialContentType ? { partialContentType: page.partialContentType } : {}),
          ...(page.requestPolicy ? { requestPolicy: page.requestPolicy } : {}),
        },
      };
    } finally {
      try { await driver.close(); }
      catch {
        retainSessionLeaseRoot(lease, redditPlatform);
        throw new AppError('internal', 'Reddit 专用浏览器关闭状态不确定，profile 锁已保留');
      }
    }
  }

  async function commentsBatch(ref: ContentRef, options: AdapterCommentOptions = {}, lease: SessionLease, provided?: Deadline): Promise<AdapterPage<CommentsV2>> {
    timeout(options);
    const target = resolvePostTarget(ref);
    const parent = options.parent ? normalizeRedditParent(options.parent, target.ref) : undefined;
    const source = options.source ?? 'atom';
    if (source !== 'atom' && source !== 'native') throw new AppError('invalid_argument', 'Reddit commentsSource 必须为 atom 或 native');
    if (source === 'native') {
      if (parent) throw new AppError('unsupported', 'Reddit 指定父回复不使用 native 根评论模式；请使用默认 atom 模式', { hint: 'native 只交付根评论原生继续；指定父继续使用 atom depth=2 首批与快照余项' });
      return nativeCommentsBatch(target, options, lease, provided);
    }
    const limit = feedLimit(options.limit, 100);
    if (options.cursor !== undefined) throw new AppError('unsupported', 'Reddit 默认 Atom 评论不提供原生续取；已证 after 会被忽略', { hint: '若专用匿名浏览器配置已完成验证，可显式使用 commentsSource: native 读取根评论原生继续' });
    const url = commentsFeedUrl(target, limit, parent);
    const fetched = await fetchFeed(url, options, lease, provided, { kind: 'comments', post: target.ref.id, depth: parent ? 2 : 1, ...(parent ? { parent: parent.id } : {}) });
    assertCommentFeedScope(fetched, url);
    selectPost(fetched.page, target.ref);
    let mapping: ReturnType<typeof mapRedditComments>;
    try { mapping = mapRedditComments(fetched.page, target.ref, { ...(parent ? { parent } : {}) }); }
    catch (error) { throw new AppError('parse_failed', 'Reddit feed 不符合目标帖子或父评论的已验证 depth 范围', { cause: error }); }
    return {
      contractVersion: 2,
      operation: 'comments',
      content: target.ref,
      comments: mapping.comments,
      source: sourceOf(fetched, parent ? 'direct replies in a specified-parent depth=2 Atom feed' : 'root comments in a depth=1 Atom feed', mapping.limitations),
      hasMore: null,
      raw: { ...rawOf(fetched), context: mapping.context, post: mapping.post?.raw, ...(mapping.parent ? { parent: mapping.parent.raw } : {}), mappingLimitations: mapping.limitations },
    };
  }

  const adapter: ContentAdapter = {
    platform: redditPlatform,
    search: async (options: AdapterSearchOptions) => {
      validateAdapterSearch(options);
      return runtime.read('search', (_adapter, lease) => searchBatch(options, lease), new Deadline(timeout(options)));
    },
    list: async (options: AdapterListOptions) => {
      validateAdapterList(options);
      return runtime.read('list', (_adapter, lease) => listBatch(options, lease), new Deadline(timeout(options)));
    },
    detail: async (ref: ContentRef, options: CallOptions = {}, lease?: SessionLease) => {
      const target = resolvePostTarget(ref);
      timeout(options);
      return lease
        ? leaseOperation(lease, redditPlatform, () => detailWithLease(target, options, lease))
        : runtime.read('detail', (_adapter, owned) => detailWithLease(target, options, owned), new Deadline(timeout(options)));
    },
    resolveMedia: async (ref: ContentRef, options: CallOptions = {}, lease?: SessionLease) => {
      const target = resolvePostTarget(ref);
      timeout(options);
      return lease
        ? leaseOperation(lease, redditPlatform, () => mediaWithLease(target, options, lease))
        : runtime.read('resolveMedia', (_adapter, owned) => mediaWithLease(target, options, owned), new Deadline(timeout(options)));
    },
    comments: async (ref: ContentRef, options: AdapterCommentOptions = {}) => {
      const target = resolvePostTarget(ref);
      timeout(options);
      return runtime.read('comments', (_adapter, lease) => commentsBatch(ref, options, lease), new Deadline(timeout(options)));
    },
  };

  const binding = async (lease: SessionLease): Promise<string> => { assertSessionLease(lease, redditPlatform); return redditAnonymousBinding; };
  const transaction = <T>(task: (lease: SessionLease) => Promise<T>, deadline?: Deadline): Promise<T> => withSessionLease(redditPlatform, task, deadline, baseRoots());

  runtime = Object.freeze({
    adapter,
    capabilities: () => JSON.parse(JSON.stringify(redditCapabilities)) as unknown,
    transaction,
    binding,
    read: <T>(kind: GuardedOperation, operation: (adapter: ContentAdapter, lease: SessionLease) => Promise<T>, deadline?: Deadline) => {
      return transaction(async lease => {
        const before = await binding(lease);
        let value: T;
        opsIdentity('anonymous');try { value = await dispatchOperation(redditPlatform,kind,deadline,undefined,()=>operation(adapter, lease)); }
        catch (error) {
          throw await attachRuntimeRiskAndHandoff(redditPlatform, error, {
            operation: kind,
            identity: 'anonymous',
            stoppedStage: kind,
            recordTicket: false,
          });
        }
        const after = await binding(lease);
        if (before !== after) throw new AppError('login_required', 'Reddit 匿名身份代次已改变，旧游标失效');
        return value;
      }, deadline);
    },
    accountStatus: () => localAccountStatus(redditPlatform, accountRoots()),
    loginStatus: async () => {
      throw new AppError('unsupported', 'Reddit 适配器仅交付匿名公开 RSS，没有可主动探测的授权身份', {
        hint: '当前仅交付 agent 可自主重复的匿名公开 RSS；无授权身份或官方 API 路线，详见 specs/F07E-reddit-adapter/validation.md',
      });
    },
    login: async () => { throw new AppError('unsupported', 'Reddit 当前仅支持 agent 自主匿名公开 RSS，无授权登录路线'); },
    revoke: async () => { throw new AppError('unsupported', 'Reddit 适配器未持有认证材料，没有可撤销的本地会话'); },
    bindingStatus: async () => ({ status: 'missing' as const }),
    searchBatch: (options: AdapterSearchOptions, lease: SessionLease, deadline?: Deadline) => leaseOperation(lease, redditPlatform, async () => {
      try { return await dispatchOperation(redditPlatform,'search',deadline,options.signal,()=>searchBatch(options,lease,deadline)); }
      catch (error) { throw await attachRuntimeRiskAndHandoff(redditPlatform, error, { operation: 'search', identity: 'anonymous', stoppedStage: 'search', recordTicket: false }); }
    }),
    listBatch: (options: AdapterListOptions, lease: SessionLease, deadline?: Deadline) => leaseOperation(lease, redditPlatform, async () => {
      try { return await dispatchOperation(redditPlatform,'list',deadline,options.signal,()=>listBatch(options,lease,deadline)); }
      catch (error) { throw await attachRuntimeRiskAndHandoff(redditPlatform, error, { operation: 'list', identity: 'anonymous', stoppedStage: 'list', recordTicket: false }); }
    }),
    commentsBatch: (ref: ContentRef, options: AdapterCommentOptions, lease: SessionLease, deadline?: Deadline) => leaseOperation(lease, redditPlatform, async () => {
      try { return await dispatchOperation(redditPlatform,'comments',deadline,options.signal,()=>commentsBatch(ref, options,lease,deadline)); }
      catch (error) { throw await attachRuntimeRiskAndHandoff(redditPlatform, error, { operation: 'comments', identity: 'anonymous', stoppedStage: 'comments', recordTicket: false }); }
    }),
  } as PlatformRuntime);

  return runtime;
}

export const redditRuntime: PlatformRuntime = createRedditRuntime();
export const redditContentAdapter: ContentAdapter = redditRuntime.adapter;
