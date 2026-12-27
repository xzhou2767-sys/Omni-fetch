import {loginDeadline, loginSignal} from '../../core/login-control.js';
import {dispatchOperation} from '../../core/admission.js';
import {opsBusinessSuccess, opsIdentity} from '../../core/ops-audit.js';
import {currentHandoffRequest} from '../../core/handoff-request.js';
import {observedRedditPrincipal} from './page.js';
import { createHash, randomUUID } from 'node:crypto';
import type {
  AdapterCommentOptions,
  AdapterListOptions,
  AdapterPage,
  AdapterSearchOptions,
  ContentAdapter,
  NativeCursor,
} from '../contract.js';
import type {
  CommentRef,
  CommentV2,
  CommentsV2,
  ContentRef,
  DetailV2,
  ListV2,
  MediaV2,
  PositionV2,
  SearchV2,
  SourceV2,
} from '../../core/contract-v2.js';
import type { CallOptions } from '../../core/types.js';
import { AppError } from '../../core/errors.js';
import { Deadline } from '../../core/deadline.js';
import { presets } from '../../core/config.js';
import {
  revokeStrategyAccount,
  sessionLeaseDeadline,
  strategyAccountBindingStatus,
  type SessionLease,
} from '../../core/session.js';
import { createPlatformRuntime, type PlatformRuntime } from '../runtime.js';
import { createRedditAuthenticationStrategy } from './authentication.js';
import { createRedditBrowserDriver, type RedditBrowserSession } from './browser.js';
import {
  probeRedditLoginPage,
  productionRedditBrowserPageReader,
  validateRedditSearchLoader,
  type RedditBrowserPageReader,
} from './page.js';
import { validateRedditNativeLoader } from './browser-comments.js';
import { parseRedditGallery, redditGalleryEmbedUrl } from './gallery.js';
import { fetchRedditEmbed, type RedditFetch } from './transport.js';
import { fetchArcticShiftComments, fetchArcticShiftSearch } from './arctic-shift.js';
import type { PublicFetch } from '../public-http.js';
import { normalizeRedditParent, normalizeRedditPostRef, normalizeSubredditName } from './refs.js';
import { postSubredditFromUrl } from './feed.js';
import { redditCapabilities, redditPlatform } from './capabilities.js';

type InternalOptions = CallOptions & { signal?: AbortSignal };

export interface RedditBrowserSearchCursorV3 {
  v: 3;
  kind: 'search';
  source: 'browser';
  keyword: string;
  subreddit?: string;
  loaderSrc: string;
  firstId?: string;
}

export interface RedditManagedCommentsCursorV2 {
  v: 2;
  kind: 'comments';
  source: 'native';
  post: string;
  order: 'confidence';
  loaderSrc: string;
  cursor: string;
  firstId?: string;
  count?: number;
}

export interface RedditManagedRuntimeDependencies {
  driverFactory?: typeof createRedditBrowserDriver;
  browser?: Parameters<typeof createRedditBrowserDriver>[1];
  pageReader?: RedditBrowserPageReader;
  probe?: (session: RedditBrowserSession) => Promise<boolean>;
  embedFetch?: RedditFetch;
  arcticShiftFetch?: PublicFetch;
  enablePublicArchiveFallback?: boolean;
}

const ARCHIVE_FALLBACK_CODES = new Set(['login_required', 'risk_control', 'network_error', 'not_found']);
function isMissingAuthStateError(error: unknown): boolean {
  return error instanceof AppError && (
    error.code === 'login_required'
    || (error.code === 'unsupported' && error.message.includes('账号认证状态'))
  );
}
function shouldFallbackToArcticShift(error: unknown): error is AppError {
  return error instanceof AppError && (ARCHIVE_FALLBACK_CODES.has(error.code) || isMissingAuthStateError(error));
}
function isArchiveEligibleBindingRequest(): boolean {
  const req = currentHandoffRequest();
  if (!req) return true;
  if (req.commentsSource === 'native') return false;
  if (typeof req.surface === 'string') return false;
  return true;
}

const LIST_SURFACES: Readonly<Record<string, { url: (sub?: string) => string; requiresSubreddit: boolean; tab: string }>> = Object.freeze({
  'popular/new': { url: () => 'https://www.reddit.com/r/popular/new/', requiresSubreddit: false, tab: 'r/popular new submissions (rendered shreddit-post)' },
  'popular/hot': { url: () => 'https://www.reddit.com/r/popular/hot/', requiresSubreddit: false, tab: 'r/popular hot submissions (rendered shreddit-post)' },
  'subreddit/new': { url: sub => `https://www.reddit.com/r/${sub}/new/`, requiresSubreddit: true, tab: 'community new submissions (rendered shreddit-post)' },
});

function timeout(options: CallOptions = {}): number {
  if (options.timeoutMs !== undefined) {
    if (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0) throw new AppError('invalid_argument', 'Reddit timeoutMs 必须为有限正数');
    return options.timeoutMs;
  }
  if (options.preset !== undefined && !Object.hasOwn(presets.timeoutMs, options.preset)) throw new AppError('invalid_argument', '未知时间预算 preset');
  return presets.timeoutMs[options.preset ?? 'balanced'];
}

function transactionBudget(lease: SessionLease, options: CallOptions = {}, provided?: Deadline): Deadline {
  return sessionLeaseDeadline(lease, redditPlatform) ?? provided ?? new Deadline(timeout(options));
}

function hasOnlyKeys(value: Record<string, unknown> | undefined, allowed: readonly string[]): boolean {
  return value === undefined || Object.keys(value).every(key => allowed.includes(key));
}

function parseSearchSubreddit(filters: Record<string, unknown> | undefined): string | undefined {
  if (filters === undefined) return undefined;
  if (!filters || typeof filters !== 'object' || Array.isArray(filters)) throw new AppError('invalid_argument', 'Reddit filters 必须是 JSON 对象');
  if (!hasOnlyKeys(filters, ['subreddit'])) throw new AppError('unsupported', 'Reddit 搜索只登记了 subreddit 筛选；未取证的排序/时间参数不接受');
  if (filters.subreddit === undefined) return undefined;
  return normalizeSubredditName(filters.subreddit as string);
}

function validateSearchOptions(options: AdapterSearchOptions): string | undefined {
  if (!options || typeof options.keyword !== 'string' || !options.keyword.trim()) throw new AppError('invalid_argument', '关键词不能为空');
  if (options.paginationMode !== 'cursor') throw new AppError('unsupported', 'Reddit 搜索仅支持显式 cursor 模式');
  if (options.page !== undefined) throw new AppError('invalid_argument', 'Reddit cursor 搜索不接受 page');
  const subreddit = parseSearchSubreddit(options.filters);
  timeout(options);
  return subreddit;
}

function validateListOptions(options: AdapterListOptions): { surface: string; subreddit?: string; pageUrl: string; tab: string } {
  if (!options || typeof options.surface !== 'string' || !options.surface.trim()) throw new AppError('invalid_argument', 'Reddit 列表需要 surface');
  const spec = Object.hasOwn(LIST_SURFACES, options.surface) ? LIST_SURFACES[options.surface] : undefined;
  if (!spec) throw new AppError('unsupported', 'Reddit 列表入口未登记: ' + options.surface, { hint: '已登记: ' + Object.keys(LIST_SURFACES).join(', ') });
  const parameters = options.parameters;
  if (parameters !== undefined && (!parameters || typeof parameters !== 'object' || Array.isArray(parameters))) {
    throw new AppError('invalid_argument', 'Reddit parameters 必须是 JSON 对象');
  }
  if (!hasOnlyKeys(parameters, ['subreddit'])) throw new AppError('unsupported', 'Reddit 列表不接受未登记的栏目参数');
  const rawSub = parameters?.subreddit;
  if (spec.requiresSubreddit) {
    if (typeof rawSub !== 'string' || !rawSub.trim()) throw new AppError('invalid_argument', 'subreddit/new 需要 parameters.subreddit');
    const subreddit = normalizeSubredditName(rawSub);
    timeout(options);
    return { surface: options.surface, subreddit, pageUrl: spec.url(subreddit), tab: spec.tab };
  }
  if (rawSub !== undefined) throw new AppError('invalid_argument', `${options.surface} 不接受 parameters.subreddit`);
  timeout(options);
  return { surface: options.surface, pageUrl: spec.url(), tab: spec.tab };
}

function resolvePostTarget(input: ContentRef): { ref: ContentRef; postId: string; subreddit?: string; pageUrl: string } {
  const ref = normalizeRedditPostRef(input);
  const postId = ref.id.slice(3);
  const raw = input.id.trim();
  const subreddit = raw.startsWith('t3_') ? undefined : postSubredditFromUrl(raw);
  // Canonical `/comments/<id>/` always server-redirects to the full slug URL with
  // full SSR `<shreddit-post>`, whereas slugless `/r/<sub>/comments/<id>/` can
  // return a 200 SPA shell without SSR post content.
  let pageUrl = `https://www.reddit.com/comments/${postId}/`;
  if (!raw.startsWith('t3_')) {
    const parsed = new URL(raw);
    if (/^\/r\/[A-Za-z0-9][A-Za-z0-9_]{1,20}\/comments\/[0-9a-z]{1,13}\/[^/]+/i.test(parsed.pathname)) {
      parsed.hostname = 'www.reddit.com';
      parsed.search = '';
      parsed.hash = '';
      pageUrl = parsed.href;
    }
  }
  return { ref, postId, ...(subreddit ? { subreddit } : {}), pageUrl };
}

function parseSearchCursor(
  value: NativeCursor | undefined,
  keyword: string,
  subreddit: string | undefined,
): RedditBrowserSearchCursorV3 | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new AppError('invalid_argument', 'Reddit 搜索原生游标无效');
  const c = value as Record<string, unknown>;
  if (c.v === 1 || c.v === 2) {
    throw new AppError('unsupported', 'Reddit 旧 Atom RSS 搜索原生游标已随平台 .rss 停服失效；请发起新的浏览器搜索');
  }
  const allowed = ['v', 'kind', 'source', 'keyword', 'subreddit', 'loaderSrc', 'firstId'];
  if (Object.keys(c).some(k => !allowed.includes(k))
    || c.v !== 3 || c.kind !== 'search' || c.source !== 'browser'
    || typeof c.keyword !== 'string' || c.keyword !== keyword
    || (c.subreddit !== undefined && typeof c.subreddit !== 'string')
    || (c.subreddit ?? undefined) !== subreddit
    || typeof c.loaderSrc !== 'string'
    || (c.firstId !== undefined && (typeof c.firstId !== 'string' || !/^t3_[0-9a-z]{1,13}$/.test(c.firstId)))) {
    throw new AppError('invalid_argument', 'Reddit 浏览器搜索游标结构或作用域不匹配');
  }
  let validated;
  try {
    validated = validateRedditSearchLoader(c.loaderSrc, keyword, subreddit);
  } catch {
    throw new AppError('invalid_argument', 'Reddit 浏览器搜索游标 loader 无效或作用域不匹配');
  }
  return {
    v: 3,
    kind: 'search',
    source: 'browser',
    keyword,
    ...(subreddit ? { subreddit } : {}),
    loaderSrc: validated.src,
    ...(typeof c.firstId === 'string' ? { firstId: c.firstId } : {}),
  };
}

function parseRootCommentsCursor(
  value: NativeCursor | undefined,
  postId: string,
): RedditManagedCommentsCursorV2 | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new AppError('invalid_argument', 'Reddit 评论原生游标无效');
  const c = value as Record<string, unknown>;
  const allowed = ['v', 'kind', 'source', 'post', 'order', 'loaderSrc', 'cursor', 'firstId', 'count'];
  if (Object.keys(c).some(k => !allowed.includes(k))
    || c.v !== 2 || c.kind !== 'comments' || c.source !== 'native'
    || c.post !== postId || c.order !== 'confidence'
    || typeof c.loaderSrc !== 'string' || typeof c.cursor !== 'string'
    || (c.firstId !== undefined && (typeof c.firstId !== 'string' || !/^t1_[0-9a-z]{1,13}$/.test(c.firstId)))
    || (c.count !== undefined && (typeof c.count !== 'number' || !Number.isSafeInteger(c.count) || c.count < 0))) {
    throw new AppError('invalid_argument', 'Reddit 根评论原生游标结构或目标帖子不匹配');
  }
  let validated;
  try {
    validated = validateRedditNativeLoader(c.loaderSrc, postId, c.cursor);
  } catch {
    throw new AppError('invalid_argument', 'Reddit 根评论原生游标 loader 无效或目标帖子不匹配');
  }
  return {
    v: 2,
    kind: 'comments',
    source: 'native',
    post: postId,
    order: 'confidence',
    loaderSrc: validated.src,
    cursor: validated.cursor,
    ...(typeof c.firstId === 'string' ? { firstId: c.firstId } : {}),
    ...(typeof c.count === 'number' ? { count: c.count } : {}),
  };
}

export function createManagedRedditRuntime(dependencies: RedditManagedRuntimeDependencies = {}): PlatformRuntime {
  let runtime: ReturnType<typeof createPlatformRuntime<RedditBrowserSession>>;
  const driver = (dependencies.driverFactory ?? createRedditBrowserDriver)(() => runtime, dependencies.browser);
  const pageReader = dependencies.pageReader ?? productionRedditBrowserPageReader;
  const useArchiveFallback = dependencies.enablePublicArchiveFallback ?? (!dependencies.driverFactory && !dependencies.pageReader && !dependencies.probe);

  const baseAuthentication = createRedditAuthenticationStrategy<RedditBrowserSession>({
    probePrincipal:async(session):Promise<string|null>=>observedRedditPrincipal(session.context)??(await baseAuthentication.probe(session)?observedRedditPrincipal(session.context):null),
    openVerification: driver.openVerification,
    closeVerification: driver.closeVerification,
    probe: dependencies.probe ?? (session => probeRedditLoginPage(session.context, loginDeadline()??new Deadline(presets.timeoutMs.balanced))),
  });

  const authentication = {
    ...baseAuthentication,
    capture: async (session: RedditBrowserSession) => {
      if (session.candidateCancelled) throw new AppError('login_required', '人工登录已取消，请显式重新登录');
      const value = await baseAuthentication.capture(session);
      const material = { state: value as import('../../core/authentication.js').AuthenticationMaterial['state'] };

      return value;
    },
  };

  async function runInBrowser<T>(
    lease: SessionLease,
    options: InternalOptions,
    provided: Deadline | undefined,
    task: (session: RedditBrowserSession, deadline: Deadline) => Promise<T>,
  ): Promise<T> {
    const deadline = transactionBudget(lease, options, provided);
    if (options.signal?.aborted) throw new AppError('timeout', 'Reddit 调用已取消');
    return driver.withLease(lease,deadline,session=>runtime.completeRead(lease,session,()=>task(session,deadline),options.signal));
  }

  async function hasValidManagedRedditBinding(lease: SessionLease): Promise<boolean> {
    try {
      const status = await strategyAccountBindingStatus(lease, redditPlatform, authentication);
      return status.status === 'valid';
    } catch (error) {
      if (isMissingAuthStateError(error)) return false;
      throw error;
    }
  }

  const archiveSearch = (options: AdapterSearchOptions, subreddit: string | undefined, deadline: Deadline, fallbackReason: string) =>
    fetchArcticShiftSearch({
      keyword: options.keyword,
      ...(subreddit ? { subreddit } : {}),
      ...(options.limit !== undefined ? { limit: options.limit } : {}),
      deadline,
      ...(options.signal ? { signal: options.signal } : {}),
      ...(dependencies.arcticShiftFetch ? { fetch: dependencies.arcticShiftFetch } : {}),
      fallbackReason,
    });

  const archiveComments = (
    target: { ref: ContentRef; postId: string },
    parent: CommentRef | undefined,
    options: AdapterCommentOptions,
    deadline: Deadline,
    fallbackReason: string,
  ) =>
    fetchArcticShiftComments({
      postRef: target.ref,
      postId: target.postId,
      ...(parent ? { parent } : {}),
      ...(options.limit !== undefined ? { limit: options.limit } : {}),
      deadline,
      ...(options.signal ? { signal: options.signal } : {}),
      ...(dependencies.arcticShiftFetch ? { fetch: dependencies.arcticShiftFetch } : {}),
      fallbackReason,
    });

  async function withArchiveFallback<T>(
    lease: SessionLease,
    options: InternalOptions,
    provided: Deadline | undefined,
    config: { eligible: boolean; missingCapMs: number; onMissingBeforeFetch?: () => void },
    runBrowser: () => Promise<T>,
    runArchive: (deadline: Deadline, fallbackReason: string) => Promise<T>,
  ): Promise<T> {
    if (useArchiveFallback && config.eligible && !(await hasValidManagedRedditBinding(lease))) {
      config.onMissingBeforeFetch?.();
      const deadline = new Deadline(Math.min(transactionBudget(lease, options, provided).remaining(), config.missingCapMs));
      opsIdentity('anonymous');
      try {
        return await runArchive(deadline, 'missing_local_reddit_binding');
      } catch (fallbackError) {
        if (!options.signal?.aborted && fallbackError instanceof AppError && (fallbackError.code === 'network_error' || fallbackError.code === 'timeout')) {
          throw new AppError('login_required', 'Reddit 未登录且公开存档暂不可达', { cause: fallbackError });
        }
        throw fallbackError;
      }
    }
    try {
      return await runBrowser();
    } catch (error) {
      if (useArchiveFallback && config.eligible && shouldFallbackToArcticShift(error)) {
        return runArchive(transactionBudget(lease, options, provided), `${error.code}: ${error.message}`);
      }
      throw error;
    }
  }

  async function withAdapterArchiveFallback<T>(
    operation: 'search' | 'comments',
    eligible: boolean,
    deadline: Deadline,
    signal: AbortSignal | undefined,
    runManaged: () => Promise<T>,
    runArchive: (fallbackReason: string) => Promise<T>,
  ): Promise<T> {
    try {
      return await runManaged();
    } catch (error) {
      if (useArchiveFallback && eligible && shouldFallbackToArcticShift(error)) {
        return dispatchOperation(redditPlatform, operation, deadline, signal ?? loginSignal(), async () => {
          opsIdentity('anonymous');
          const res = await runArchive(`${error.code}: ${error.message}`);
          opsBusinessSuccess();
          return res;
        });
      }
      throw error;
    }
  }

  async function searchBatch(options: AdapterSearchOptions, lease: SessionLease, provided?: Deadline): Promise<AdapterPage<SearchV2>> {
    const subreddit = validateSearchOptions(options);
    const continuation = parseSearchCursor(options.cursor, options.keyword, subreddit);
    return withArchiveFallback<AdapterPage<SearchV2>>(
      lease,
      options,
      provided,
      {
        eligible: !continuation,
        missingCapMs: 12_000,
        onMissingBeforeFetch: () => {
          if (!subreddit && !dependencies.arcticShiftFetch) {
            throw new AppError('login_required', 'Reddit 未登录；零浏览器公开存档搜索需指定 filters.subreddit 或先登录受管账号');
          }
        },
      },
      () => runInBrowser(lease, options, provided, async(session, deadline) => { const page = await pageReader.readSearch(session.context, {
      keyword: options.keyword,
      ...(subreddit ? { subreddit } : {}),
      ...(continuation ? { continuation: { loaderSrc: continuation.loaderSrc, ...(continuation.firstId ? { previousFirstId: continuation.firstId } : {}) } } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    }, deadline);
    const positions: PositionV2[] = page.items.map(item => ({ kind: 'content', item }));
    const nextCursor: RedditBrowserSearchCursorV3 | undefined = page.loader
      ? {
        v: 3,
        kind: 'search',
        source: 'browser',
        keyword: options.keyword,
        ...(subreddit ? { subreddit } : {}),
        loaderSrc: page.loader.src,
        ...(page.items[0]?.ref.id ? { firstId: page.items[0].ref.id } : {}),
      }
      : undefined;
    const source: SourceV2 = {
      method: 'dom',
      pageUrl: page.finalUrl,
      tab: subreddit ? `r/${subreddit} search (SDUI browser native)` : 'site search (SDUI browser native)',
      collectedAt: page.collectedAt,
      limitations: [
        '来自已登录受管浏览器渲染的 SDUI 搜索卡片或同源 /svc/shreddit/search/ partial 投影',
        '单批条数由平台动态决定；保留原序与重复，无 loader 时 hasMore 保持未知',
      ],
    };
    return {
      contractVersion: 2,
      operation: 'search',
      keyword: options.keyword,
      positions,
      source,
      hasMore: nextCursor ? true : null,
      ...(nextCursor ? { nextCursor: nextCursor as unknown as NativeCursor } : {}),
      raw: {
        batchId: 'reddit-search-' + randomUUID(),
        sourceKind: 'reddit-browser-native',
        batchKind: page.batchKind,
        requestedUrl: page.requestedUrl,
        finalUrl: page.finalUrl,
        ...(subreddit ? { subreddit } : {}),
        loader: page.loader ? { path: new URL(page.loader.src, 'https://www.reddit.com').pathname, cursorLength: page.loader.cursorLength, cursorSha256: page.loader.cursorSha256 } : null,
        ...(page.partialContentType ? { partialContentType: page.partialContentType } : {}),
        requestPolicy: page.requestPolicy,
      },
    };
    }),
      (deadline, fallbackReason) => archiveSearch(options, subreddit, deadline, fallbackReason),
    );
  }

  async function listBatch(options: AdapterListOptions, lease: SessionLease, provided?: Deadline): Promise<AdapterPage<ListV2>> {
    const query = validateListOptions(options);
    if (options.cursor !== undefined) {
      throw new AppError('unsupported', 'Reddit 列表原生跨批尚未开放；快照余项由核心离线交付');
    }
    if (useArchiveFallback && !(await hasValidManagedRedditBinding(lease))) {
      throw new AppError('login_required', 'Reddit 未登录，列表读取需要受管登录态');
    }
    return runInBrowser(lease, options, provided, async(session, deadline) => { const page = await pageReader.readList(session.context, {
      surface: query.surface,
      pageUrl: query.pageUrl,
      ...(query.subreddit ? { subreddit: query.subreddit } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    }, deadline);
    const positions: PositionV2[] = page.items.map(item => ({ kind: 'content', item }));
    return {
      contractVersion: 2,
      operation: 'list',
      surface: query.surface,
      positions,
      source: {
        method: 'dom',
        pageUrl: page.finalUrl,
        tab: query.tab,
        collectedAt: page.collectedAt,
        limitations: [
          '来自已登录受管浏览器渲染的 shreddit-post 首批投影',
          '动态列表原生跨批未开放；余项耗尽后 hasMore 保持未知（null）',
        ],
      },
      hasMore: null,
      raw: {
        batchId: 'reddit-list-' + randomUUID(),
        sourceKind: 'reddit-browser-native',
        requestedUrl: page.requestedUrl,
        finalUrl: page.finalUrl,
        surface: query.surface,
        ...(query.subreddit ? { subreddit: query.subreddit } : {}),
        requestPolicy: page.requestPolicy,
      },
    };
    });
  }

  async function detailWithLease(target: ReturnType<typeof resolvePostTarget>, options: InternalOptions, lease: SessionLease): Promise<DetailV2> {
    return runInBrowser(lease, options, undefined, async(session, deadline) => { const page = await pageReader.readDetail(session.context, {
      postId: target.ref.id,
      pageUrl: target.pageUrl,
      ...(options.signal ? { signal: options.signal } : {}),
    }, deadline);
    return {
      contractVersion: 2,
      operation: 'detail',
      item: page.item,
      source: {
        method: 'dom',
        pageUrl: page.finalUrl,
        tab: 'rendered shreddit-post detail',
        collectedAt: page.collectedAt,
        limitations: [
          '来自已登录受管浏览器渲染的 shreddit-post 节点与正文投影',
          ...(page.isGallery ? ['图集逐项预览候选请通过 resolve_media 读取官方 embed 表示'] : []),
        ],
      },
      raw: {
        batchId: 'reddit-detail-' + randomUUID(),
        sourceKind: 'reddit-browser-native',
        requestedUrl: page.requestedUrl,
        finalUrl: page.finalUrl,
        permalink: page.permalink,
        isGallery: page.isGallery,
        ...(page.playerRaw ? { player: page.playerRaw } : {}),
        requestPolicy: page.requestPolicy,
      },
    };
    });
  }

  async function mediaWithLease(target: ReturnType<typeof resolvePostTarget>, options: InternalOptions, lease: SessionLease): Promise<MediaV2> {
    const deadline = transactionBudget(lease, options);
    return runInBrowser(lease, options, deadline, async(session, budget) => { const page = await pageReader.readDetail(session.context, {
      postId: target.ref.id,
      pageUrl: target.pageUrl,
      ...(options.signal ? { signal: options.signal } : {}),
    }, budget);

    if (page.isGallery) {
      const embedUrl = redditGalleryEmbedUrl(page.permalink, target.ref);
      const embed = await fetchRedditEmbed(embedUrl, deadline, {
        ...(dependencies.embedFetch ? { fetch: dependencies.embedFetch } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
      });
      const gallery = parseRedditGallery(embed.html, target.ref);
      return {
        contractVersion: 2,
        operation: 'resolve_media',
        ref: target.ref,
        attachments: gallery.attachments,
        source: {
          method: 'dom',
          pageUrl: page.finalUrl,
          tab: 'shreddit-post gallery fact + official embed ordered preview carousel',
          collectedAt: embed.collectedAt,
          limitations: [
            '帖子图集身份由受管浏览器 shreddit-post 确认，有序预览项来自官方 embed.reddit.com HTML 投影',
            '候选为平台预览表示并保留 srcset；不推断原图或缺失附件 ID，不自动下载媒体字节',
            ...gallery.raw.losses,
          ],
        },
        raw: {
          batchId: 'reddit-media-' + randomUUID(),
          sourceKind: 'reddit-browser-native+official-embed',
          detailCollectedAt: page.collectedAt,
          embedCollectedAt: embed.collectedAt,
          embedUrl: embed.finalUrl,
          carouselPostId: gallery.raw.postId,
          gallery: gallery.raw,
          slotCount: gallery.attachments.length,
          requestPolicy: page.requestPolicy,
        },
      };
    }

    if (!page.attachments.length) {
      throw new AppError('unsupported', '该 Reddit 帖未观察到可解析的公开媒体候选，详情仍可独立读取');
    }
    return {
      contractVersion: 2,
      operation: 'resolve_media',
      ref: target.ref,
      attachments: page.attachments,
      source: {
        method: 'dom',
        pageUrl: page.finalUrl,
        tab: 'rendered shreddit-post / shreddit-player media candidates',
        collectedAt: page.collectedAt,
        limitations: [
          '媒体候选来自受管浏览器渲染的 shreddit-post / shreddit-player 属性，保留原序不代选最优变体',
          '仅返回候选地址与元数据；不自动下载文件或验证完整播放',
        ],
      },
      raw: {
        batchId: 'reddit-media-' + randomUUID(),
        sourceKind: 'reddit-browser-native',
        requestedUrl: page.requestedUrl,
        finalUrl: page.finalUrl,
        ...(page.playerRaw ? { player: page.playerRaw } : {}),
        requestPolicy: page.requestPolicy,
      },
    };
    });
  }

  async function commentsBatch(
    ref: ContentRef,
    options: AdapterCommentOptions = {},
    lease: SessionLease,
    provided?: Deadline,
  ): Promise<AdapterPage<CommentsV2>> {
    timeout(options);
    const target = resolvePostTarget(ref);
    const parent = options.parent ? normalizeRedditParent(options.parent, target.ref) : undefined;
    if (options.source === 'atom') {
      throw new AppError('unsupported', 'Reddit 公开 .rss（Atom）端点已于 2026-11-22 返回 404；请省略 commentsSource 或使用 native 走受管浏览器路线');
    }
    if (options.source !== undefined && options.source !== 'native') {
      throw new AppError('invalid_argument', 'Reddit commentsSource 必须为 native 或省略');
    }
    if (parent) {
      if (options.source === 'native') {
        throw new AppError('unsupported', 'Reddit 指定父回复请省略 commentsSource；native 仅用于根评论原生继续');
      }
      if (options.cursor !== undefined) {
        throw new AppError('unsupported', 'Reddit 指定父回复仅交付首批与零网络快照余项，原生续批尚未开放');
      }
      const parentShort = parent.id.slice(3);
      const parentUrl = target.subreddit
        ? `https://www.reddit.com/r/${target.subreddit}/comments/${target.postId}/comment/${parentShort}/`
        : `https://www.reddit.com/comments/${target.postId}/comment/${parentShort}/`;
      return withArchiveFallback<AdapterPage<CommentsV2>>(
        lease,
        options,
        provided,
        { eligible: true, missingCapMs: 8_000 },
        () => runInBrowser(lease, options, provided, async(session, deadline) => {const page = await pageReader.readParentComments(session.context, {
        postId: target.ref.id,
        parentId: parent.id,
        pageUrl: parentUrl,
        ...(options.signal ? { signal: options.signal } : {}),
      }, deadline);
      const comments: CommentV2[] = page.replies.map(node => ({
        ref: { platform: 'reddit', id: node.id, content: target.ref, parent },
        ...(node.text ? { text: node.text } : {}),
        ...(node.author ? { author: node.author } : {}),
        ...(node.createdAt ? { publishedAt: node.createdAt } : {}),
        raw: node.raw,
      }));
      return {
        contractVersion: 2,
        operation: 'comments',
        content: target.ref,
        comments,
        source: {
          method: 'dom',
          pageUrl: page.finalUrl,
          tab: 'rendered specified-parent comment permalink (direct replies)',
          collectedAt: page.collectedAt,
          limitations: [
            '指定父评论本身仅保留在 raw.parent 上下文，不作为自身回复交付',
            '仅交付 DOM/开放 Shadow DOM 中已验证同帖同父的直接回复首批；未点击展开折叠分支，原生续批未开放',
          ],
        },
        hasMore: null,
        raw: {
          batchId: 'reddit-parent-comments-' + randomUUID(),
          sourceKind: 'reddit-browser-native',
          requestedUrl: page.requestedUrl,
          finalUrl: page.finalUrl,
          parent: page.parentContext,
          requestPolicy: page.requestPolicy,
        },
      };
      }),
        (deadline, fallbackReason) => archiveComments(target, parent, options, deadline, fallbackReason),
      );
    }

    const continuation = parseRootCommentsCursor(options.cursor, target.ref.id);
    if (options.source === 'native' && useArchiveFallback && !(await hasValidManagedRedditBinding(lease))) {
      throw new AppError('login_required', 'Reddit 未登录，native 根评论需要受管登录态');
    }
    return withArchiveFallback<AdapterPage<CommentsV2>>(
      lease,
      options,
      provided,
      { eligible: !continuation && options.source !== 'native', missingCapMs: 8_000 },
      () => runInBrowser(lease, options, provided, async(session, deadline) => {const page = await pageReader.readRootComments(session.context, {
      postId: target.ref.id,
      pageUrl: target.pageUrl,
      ...(continuation ? { continuation: { loaderSrc: continuation.loaderSrc, cursor: continuation.cursor, ...(continuation.firstId ? { previousFirstRootId: continuation.firstId } : {}) } } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    }, deadline);
    const comments: CommentV2[] = page.roots.map(node => ({
      ref: { platform: 'reddit', id: node.id, content: target.ref },
      ...(node.text ? { text: node.text } : {}),
      ...(node.author ? { author: node.author } : {}),
      ...(node.createdAt ? { publishedAt: node.createdAt } : {}),
      raw: node.raw,
    }));
    const nextCursor: RedditManagedCommentsCursorV2 | undefined = page.loader
      ? {
        v: 2,
        kind: 'comments',
        source: 'native',
        post: target.ref.id,
        order: 'confidence',
        loaderSrc: page.loader.src,
        cursor: page.loader.cursor,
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
        tab: continuation ? 'rendered comment page + same-origin more-comments partial' : 'rendered comment page (confidence order)',
        collectedAt: page.collectedAt,
        limitations: [
          '根评论来自已登录受管浏览器渲染 DOM 或同源 POST more-comments partial 投影；默认排序为置信度',
          '长评论文本为当前渲染投影；无 loader 时 hasMore 保持未知',
          '缺少帖子定位的空根槽仅保留在 raw.unresolvedRoots，不伪造归属关系',
        ],
      },
      hasMore: nextCursor ? true : null,
      ...(nextCursor ? { nextCursor: nextCursor as unknown as NativeCursor } : {}),
      raw: {
        batchId: 'reddit-comments-' + randomUUID(),
        sourceKind: 'reddit-browser-native',
        batchKind: page.batchKind,
        roots: page.roots.map(node => ({ id: node.id, ...(node.permalink ? { permalink: node.permalink } : {}), raw: node.raw })),
        ...(page.nativeRootCount !== undefined ? { nativeRootCount: page.nativeRootCount } : {}),
        ...(page.unresolvedRoots ? { unresolvedRoots: page.unresolvedRoots } : {}),
        loader: page.loader ? { src: page.loader.src, cursorLength: page.loader.cursor.length, cursorSha256 } : null,
        ...(page.partialContentType ? { partialContentType: page.partialContentType } : {}),
        ...(page.requestPolicy ? { requestPolicy: page.requestPolicy } : {}),
      },
    };
    }),
      (deadline, fallbackReason) => archiveComments(target, undefined, options, deadline, fallbackReason),
    );
  }

  const adapter: ContentAdapter = {
    platform: redditPlatform,
    search: async options => {
      const subreddit = validateSearchOptions(options);
      const deadline = new Deadline(timeout(options));
      return withAdapterArchiveFallback(
        'search',
        options.cursor === undefined,
        deadline,
        options.signal,
        () => runtime.read('search', (_a, lease) => searchBatch(options, lease), deadline),
        fallbackReason => archiveSearch(options, subreddit, deadline, fallbackReason),
      );
    },
    list: async options => {
      validateListOptions(options);
      return runtime.read('list', (_a, lease) => listBatch(options, lease), new Deadline(timeout(options)));
    },
    detail: async (ref, options = {}, lease) => {
      const target = resolvePostTarget(ref);
      timeout(options);
      return lease
        ? detailWithLease(target, options, lease)
        : runtime.read('detail', (_a, owned) => detailWithLease(target, options, owned), new Deadline(timeout(options)));
    },
    resolveMedia: async (ref, options = {}, lease) => {
      const target = resolvePostTarget(ref);
      timeout(options);
      return lease
        ? mediaWithLease(target, options, lease)
        : runtime.read('resolveMedia', (_a, owned) => mediaWithLease(target, options, owned), new Deadline(timeout(options)));
    },
    comments: async (ref, options = {}) => {
      const target = resolvePostTarget(ref);
      const parent = options.parent ? normalizeRedditParent(options.parent, target.ref) : undefined;
      timeout(options);
      const deadline = new Deadline(timeout(options));
      return withAdapterArchiveFallback(
        'comments',
        options.cursor === undefined && options.source !== 'native',
        deadline,
        options.signal,
        () => runtime.read('comments', (_a, lease) => commentsBatch(ref, options, lease), deadline),
        fallbackReason => archiveComments(target, parent, options, deadline, fallbackReason),
      );
    },
  };

  const baseRuntime = createPlatformRuntime({
    adapter,
    authentication,
    capabilities: redditCapabilities,
    interactiveLogin: driver.interactiveLogin,
    closeCandidate: driver.closeCandidate,
    activeSession: driver.activeSession,
    closeActiveSession: driver.closeActiveSession,
    searchBatch,
    listBatch,
    commentsBatch,
  });
  runtime = baseRuntime;

  if (!useArchiveFallback) return baseRuntime;

  return Object.freeze({
    ...baseRuntime,
    binding: async (lease: SessionLease) => {
      if (isArchiveEligibleBindingRequest() && !(await hasValidManagedRedditBinding(lease))) {
        return 'reddit.public-archive.v1';
      }
      return baseRuntime.binding(lease);
    },
    principalBinding: async (lease: SessionLease) => {
      if (isArchiveEligibleBindingRequest() && !(await hasValidManagedRedditBinding(lease))) {
        return undefined;
      }
      return baseRuntime.principalBinding?.(lease);
    },
  });
}
