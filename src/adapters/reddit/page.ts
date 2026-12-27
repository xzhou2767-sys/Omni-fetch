import type { BrowserContext, Page } from 'playwright';
import { createHash } from 'node:crypto';
import type { Attachment, ContentRef, ContentType, ContentV2 } from '../../core/contract-v2.js';
import type { Deadline } from '../../core/deadline.js';
import { AppError } from '../../core/errors.js';
import { isRedditBlockedBody, isRedditChallengeUrl, isRedditHumanChallengeTitle } from './access.js';
import {
  assertNativeContinuationAdvance,
  projectRedditNativeRoots,
  validateRedditNativeLoader,
  type RedditNativeCommentNode,
  type RedditNativeLoader,
  type RedditNativePage,
} from './browser-comments.js';

const MAX_PARTIAL_BYTES = 4 * 1024 * 1024;
const POST_ID_RE = /^t3_[0-9a-z]{1,13}$/;
const COMMENT_ID_RE = /^t1_[0-9a-z]{1,13}$/;
const SUBREDDIT_RE = /^[A-Za-z0-9][A-Za-z0-9_]{1,20}$/;

export interface RedditRequestPolicy {
  pageContextReads: number;
  partialRequests: number;
  blockedRequests: number;
  observation: string;
}

export interface RedditSearchLoader {
  /** Same-origin `/svc/shreddit/search/?...` or `/svc/shreddit/r/<sub>/search/?...`. */
  src: string;
  /** Redacted length/hash metadata helper; raw cursor stays inside signed F03 snapshot. */
  cursorLength: number;
  cursorSha256: string;
}

export interface RawRedditSearchNode {
  id: string;
  title?: string;
  permalink?: string;
  subreddit?: string;
  subredditId?: string;
  author?: string;
  authorId?: string;
  createdAt?: string;
  score?: number | string | null;
  commentCount?: number | string | null;
  snippet?: string;
}

export interface RawRedditPostNode {
  id: string;
  permalink?: string;
  title?: string;
  author?: string;
  authorId?: string;
  subreddit?: string;
  subredditId?: string;
  createdAt?: string;
  score?: string | number | null;
  commentCount?: string | number | null;
  postType?: string;
  contentHref?: string;
  domain?: string;
  upvoteRatio?: string;
  bodyText?: string;
  isGallery?: boolean;
  player?: RawRedditPlayerNode;
}

export interface RawRedditPlayerNode {
  src?: string;
  packagedMediaJson?: string;
  preview?: string;
  poster?: string;
  captionUrl?: string;
}

export interface RawRedditParentReplyNode {
  id: string;
  parentId?: string;
  postId?: string;
  depth?: number | string;
  permalink?: string;
  author?: string;
  createdAt?: string;
  score?: string;
  text?: string;
  raw: Record<string, string>;
}

export interface RedditSearchBrowserPage {
  keyword: string;
  subreddit?: string;
  requestedUrl: string;
  finalUrl: string;
  collectedAt: string;
  batchKind: 'first' | 'continuation';
  items: ContentV2[];
  loader?: RedditSearchLoader;
  partialContentType?: string;
  requestPolicy: RedditRequestPolicy;
}

export interface RedditListBrowserPage {
  surface: string;
  subreddit?: string;
  requestedUrl: string;
  finalUrl: string;
  collectedAt: string;
  items: ContentV2[];
  requestPolicy: RedditRequestPolicy;
}

export interface RedditDetailBrowserPage {
  requestedUrl: string;
  finalUrl: string;
  collectedAt: string;
  item: ContentV2;
  permalink: string;
  isGallery: boolean;
  attachments: Attachment[];
  playerRaw?: Record<string, unknown>;
  requestPolicy: RedditRequestPolicy;
}

export interface RedditParentCommentsBrowserPage {
  postId: string;
  parentId: string;
  requestedUrl: string;
  finalUrl: string;
  collectedAt: string;
  parentContext: RawRedditParentReplyNode;
  replies: RawRedditParentReplyNode[];
  requestPolicy: RedditRequestPolicy;
}

export interface RedditBrowserPageReader {
  readSearch(context: BrowserContext, input: {
    keyword: string;
    subreddit?: string;
    continuation?: { loaderSrc: string; previousFirstId?: string };
    signal?: AbortSignal;
  }, deadline: Deadline): Promise<RedditSearchBrowserPage>;
  readList(context: BrowserContext, input: {
    surface: string;
    pageUrl: string;
    subreddit?: string;
    signal?: AbortSignal;
  }, deadline: Deadline): Promise<RedditListBrowserPage>;
  readDetail(context: BrowserContext, input: {
    postId: string;
    pageUrl: string;
    signal?: AbortSignal;
  }, deadline: Deadline): Promise<RedditDetailBrowserPage>;
  readRootComments(context: BrowserContext, input: {
    postId: string;
    pageUrl: string;
    continuation?: { loaderSrc: string; cursor: string; previousFirstRootId?: string };
    signal?: AbortSignal;
  }, deadline: Deadline): Promise<RedditNativePage>;
  readParentComments(context: BrowserContext, input: {
    postId: string;
    parentId: string;
    pageUrl: string;
    signal?: AbortSignal;
  }, deadline: Deadline): Promise<RedditParentCommentsBrowserPage>;
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function intOrUndefined(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) {
    const n = Number.parseInt(value.trim(), 10);
    return Number.isSafeInteger(n) ? n : undefined;
  }
  return undefined;
}

function isoOrUndefined(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  const ms = Date.parse(value.trim());
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}

function safeHttpsUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  try {
    const url = new URL(value.trim(), 'https://www.reddit.com');
    if (url.protocol !== 'https:' || url.username || url.password) return undefined;
    return url.href;
  } catch { return undefined; }
}

function normalizeSubredditLabel(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const cleaned = value.trim().replace(/^\/?r\//i, '').replace(/\/+$/, '');
  return SUBREDDIT_RE.test(cleaned) ? cleaned : undefined;
}

export function validateRedditSearchLoader(
  src: unknown,
  expectedKeyword: string,
  expectedSubreddit?: string,
): RedditSearchLoader {
  if (typeof src !== 'string' || !src.trim()) throw new AppError('parse_failed', 'Reddit 搜索续批 loader 缺少 src');
  let url: URL;
  try { url = new URL(src, 'https://www.reddit.com'); } catch { throw new AppError('parse_failed', 'Reddit 搜索 loader URL 无效'); }
  if (url.protocol !== 'https:' || url.hostname !== 'www.reddit.com' || url.username || url.password || url.port || url.hash) {
    throw new AppError('parse_failed', 'Reddit 搜索 loader 不属于公开 Reddit 范围');
  }
  if (expectedSubreddit) {
    const m = /^\/svc\/shreddit\/r\/([A-Za-z0-9][A-Za-z0-9_]{1,20})\/search\/?$/.exec(url.pathname);
    if (!m || m[1]!.toLowerCase() !== expectedSubreddit.toLowerCase()) {
      throw new AppError('parse_failed', 'Reddit 社区搜索 loader 路径与目标社区不匹配');
    }
  } else if (url.pathname !== '/svc/shreddit/search/' && url.pathname !== '/svc/shreddit/search') {
    throw new AppError('parse_failed', 'Reddit 站内搜索 loader 路径不符合已观察形状');
  }
  const q = url.searchParams.get('q');
  if (q === null || q.trim() !== expectedKeyword.trim()) {
    throw new AppError('parse_failed', 'Reddit 搜索 loader 的关键词与请求不匹配');
  }
  const cursor = url.searchParams.get('cursor');
  if (!cursor || cursor.length > 4096) {
    throw new AppError('parse_failed', 'Reddit 搜索 loader 缺少有效 cursor');
  }
  return {
    src: url.pathname + url.search,
    cursorLength: cursor.length,
    cursorSha256: sha256(cursor),
  };
}

export function parseRedditSearchNodes(nodes: unknown[], expectedSubreddit?: string): ContentV2[] {
  const items: ContentV2[] = [];
  for (const entry of nodes) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const node = entry as RawRedditSearchNode;
    if (typeof node.id !== 'string' || !POST_ID_RE.test(node.id)) {
      throw new AppError('parse_failed', 'Reddit 搜索结果包含无效帖子 ID');
    }
    const shortId = node.id.slice(3);
    let permalink: string | undefined;
    let permalinkSubreddit: string | undefined;
    if (typeof node.permalink === 'string' && node.permalink.trim()) {
      let parsed: URL;
      try { parsed = new URL(node.permalink.trim(), 'https://www.reddit.com'); } catch {
        throw new AppError('parse_failed', 'Reddit 搜索结果 permalink 无效');
      }
      const m = /^\/r\/([A-Za-z0-9][A-Za-z0-9_]{1,20})\/comments\/([0-9a-z]{1,13})(?:\/|$)/.exec(parsed.pathname);
      if (!m || m[2] !== shortId) {
        throw new AppError('parse_failed', 'Reddit 搜索结果 permalink 与帖子 ID 不一致');
      }
      permalinkSubreddit = m[1];
      permalink = 'https://www.reddit.com' + parsed.pathname;
    }
    const subreddit = normalizeSubredditLabel(node.subreddit) ?? permalinkSubreddit;
    if (expectedSubreddit && subreddit && subreddit.toLowerCase() !== expectedSubreddit.toLowerCase()) {
      throw new AppError('parse_failed', 'Reddit 社区搜索结果社区与请求作用域不匹配');
    }
    const title = typeof node.title === 'string' && node.title.trim() ? node.title.trim() : undefined;
    const author = typeof node.author === 'string' && node.author.trim() ? node.author.trim() : undefined;
    const publishedAt = isoOrUndefined(node.createdAt);
    const likes = intOrUndefined(node.score);
    const comments = intOrUndefined(node.commentCount);
    const snippet = typeof node.snippet === 'string' && node.snippet.trim() ? node.snippet.trim() : undefined;
    const stats = (likes !== undefined || comments !== undefined)
      ? { ...(likes !== undefined ? { like: likes } : {}), ...(comments !== undefined ? { reply: comments } : {}) }
      : undefined;
    items.push({
      ref: { platform: 'reddit', id: node.id },
      type: 'unknown',
      ...(title ? { title } : {}),
      ...(snippet ? { text: snippet } : {}),
      ...(author ? { author } : {}),
      ...(publishedAt ? { publishedAt } : {}),
      url: permalink ?? 'https://www.reddit.com/comments/' + shortId + '/',
      ...(stats ? { stats } : {}),
      raw: {
        sourceKind: 'reddit-browser-native',
        id: node.id,
        ...(subreddit ? { subreddit } : {}),
        ...(node.subredditId ? { subredditId: node.subredditId } : {}),
        ...(node.authorId ? { authorId: node.authorId } : {}),
        ...(permalink ? { permalink } : {}),
        ...(likes !== undefined ? { score: likes } : {}),
        ...(comments !== undefined ? { commentCount: comments } : {}),
      },
    });
  }
  return items;
}

export function extractRedditVideoAttachments(
  player: RawRedditPlayerNode,
  fallbackUrl: string,
): { attachments: Attachment[]; playerRaw: Record<string, unknown> } {
  const attachments: Attachment[] = [];
  const seen = new Set<string>();
  const poster = safeHttpsUrl(player.poster);
  const captionUrl = safeHttpsUrl(player.captionUrl);
  const push = (attachment: Attachment) => {
    if (!attachment.url || seen.has(attachment.url)) return;
    seen.add(attachment.url);
    attachments.push(attachment);
  };

  const hlsUrl = safeHttpsUrl(player.src);
  if (hlsUrl) {
    const u = new URL(hlsUrl);
    if (u.hostname.endsWith('.redd.it') || u.hostname === 'v.redd.it') {
      push({
        type: 'video',
        url: hlsUrl,
        ...(u.pathname.endsWith('.m3u8') ? { mime: 'application/vnd.apple.mpegurl' } : u.pathname.endsWith('.mpd') ? { mime: 'application/dash+xml' } : {}),
        raw: { source: 'shreddit-player.src', format: u.pathname.endsWith('.m3u8') ? 'hls' : u.pathname.endsWith('.mpd') ? 'dash' : 'video', ...(poster ? { poster } : {}), hostname: u.hostname, pathname: u.pathname },
      });
    }
  }

  if (typeof player.packagedMediaJson === 'string' && player.packagedMediaJson.trim()) {
    try {
      const parsed = JSON.parse(player.packagedMediaJson) as {
        playbackMp4s?: { permutations?: Array<{ source?: { url?: unknown; dimensions?: { width?: unknown; height?: unknown } } }> };
      };
      const perms = parsed?.playbackMp4s?.permutations;
      if (Array.isArray(perms)) {
        for (let i = 0; i < perms.length; i++) {
          const srcObj = perms[i]?.source;
          const mp4Url = safeHttpsUrl(srcObj?.url);
          if (!mp4Url) continue;
          const u = new URL(mp4Url);
          if (!u.hostname.endsWith('.redd.it')) continue;
          const width = intOrUndefined(srcObj?.dimensions?.width);
          const height = intOrUndefined(srcObj?.dimensions?.height);
          push({
            type: 'video',
            url: mp4Url,
            mime: 'video/mp4',
            raw: { source: 'shreddit-player.packaged-media-json', index: i, format: 'mp4', ...(width !== undefined ? { width } : {}), ...(height !== undefined ? { height } : {}), ...(poster ? { poster } : {}), hostname: u.hostname, pathname: u.pathname },
          });
        }
      }
    } catch {
      // Malformed packaged-media-json is recorded in raw; never fail if HLS is valid.
    }
  }

  const previewUrl = safeHttpsUrl(player.preview);
  if (previewUrl) {
    const u = new URL(previewUrl);
    if (u.hostname.endsWith('.redd.it') || u.hostname === 'v.redd.it') {
      push({
        type: 'video',
        url: previewUrl,
        ...(u.pathname.endsWith('.mp4') ? { mime: 'video/mp4' } : {}),
        raw: { source: 'shreddit-player.preview', format: u.pathname.endsWith('.mp4') ? 'mp4' : 'video', ...(poster ? { poster } : {}), hostname: u.hostname, pathname: u.pathname },
      });
    }
  }

  return {
    attachments,
    playerRaw: {
      ...(hlsUrl ? { srcHostname: new URL(hlsUrl).hostname, srcPath: new URL(hlsUrl).pathname } : {}),
      ...(poster ? { poster } : {}),
      ...(captionUrl ? { captionUrl } : {}),
      fallbackUrl,
      variantCount: attachments.length,
    },
  };
}

export function parseRedditPostNode(
  node: RawRedditPostNode,
  expectedPostId?: string,
): { item: ContentV2; permalink: string; isGallery: boolean; attachments: Attachment[]; playerRaw?: Record<string, unknown> } {
  if (!node || typeof node.id !== 'string' || !POST_ID_RE.test(node.id)) {
    throw new AppError('parse_failed', 'Reddit 帖子节点缺少合法 t3_ 标识');
  }
  if (expectedPostId && node.id !== expectedPostId) {
    throw new AppError('parse_failed', 'Reddit 帖子页面主节点与请求目标帖子不一致');
  }
  const shortId = node.id.slice(3);
  let permalink = 'https://www.reddit.com/comments/' + shortId + '/';
  let permalinkSubreddit: string | undefined;
  if (typeof node.permalink === 'string' && node.permalink.trim()) {
    let parsed: URL;
    try { parsed = new URL(node.permalink.trim(), 'https://www.reddit.com'); } catch {
      throw new AppError('parse_failed', 'Reddit 帖子 permalink 无效');
    }
    const m = /^\/r\/([A-Za-z0-9][A-Za-z0-9_]{1,20})\/comments\/([0-9a-z]{1,13})(?:\/|$)/.exec(parsed.pathname);
    if (!m || m[2] !== shortId) {
      throw new AppError('parse_failed', 'Reddit 帖子 permalink 与帖子 ID 不一致');
    }
    permalinkSubreddit = m[1];
    permalink = 'https://www.reddit.com' + parsed.pathname;
  }
  const subreddit = normalizeSubredditLabel(node.subreddit) ?? permalinkSubreddit;
  const postTypeRaw = typeof node.postType === 'string' ? node.postType.trim().toLowerCase() : '';
  const isGallery = node.isGallery === true || postTypeRaw === 'gallery';
  const contentHref = safeHttpsUrl(node.contentHref);
  let type: ContentType = 'unknown';
  if (postTypeRaw === 'text' || postTypeRaw === 'self') type = 'text';
  else if (postTypeRaw === 'image' || isGallery) type = 'image';
  else if (postTypeRaw === 'video' || postTypeRaw === 'gif' || node.player) type = 'video';

  const attachments: Attachment[] = [];
  let playerRaw: Record<string, unknown> | undefined;
  if (node.player) {
    const extracted = extractRedditVideoAttachments(node.player, contentHref ?? permalink);
    attachments.push(...extracted.attachments);
    playerRaw = extracted.playerRaw;
  } else if (postTypeRaw === 'image' && contentHref) {
    const u = new URL(contentHref);
    if (u.hostname === 'i.redd.it' || u.hostname === 'preview.redd.it' || u.hostname === 'i.imgur.com') {
      attachments.push({
        type: 'image',
        url: contentHref,
        raw: { source: 'shreddit-post.content-href', hostname: u.hostname, pathname: u.pathname },
      });
    }
  } else if (postTypeRaw === 'video' && contentHref) {
    const m = /^https:\/\/v\.redd\.it\/([A-Za-z0-9_-]+)(?:\/|$)/.exec(contentHref);
    if (m) {
      attachments.push(
        { type: 'video', url: `https://v.redd.it/${m[1]}/HLSPlaylist.m3u8`, mime: 'application/vnd.apple.mpegurl', raw: { source: 'derived-from-v.redd.it', format: 'hls', videoId: m[1] } },
        { type: 'video', url: `https://v.redd.it/${m[1]}/DASHPlaylist.mpd`, mime: 'application/dash+xml', raw: { source: 'derived-from-v.redd.it', format: 'dash', videoId: m[1] } },
      );
    }
  }

  const title = typeof node.title === 'string' && node.title.trim() ? node.title.trim() : undefined;
  const text = typeof node.bodyText === 'string' && node.bodyText.trim() ? node.bodyText.trim() : undefined;
  const author = typeof node.author === 'string' && node.author.trim() ? node.author.trim() : undefined;
  const publishedAt = isoOrUndefined(node.createdAt);
  const likes = intOrUndefined(node.score);
  const comments = intOrUndefined(node.commentCount);
  const stats = (likes !== undefined || comments !== undefined)
    ? { ...(likes !== undefined ? { like: likes } : {}), ...(comments !== undefined ? { reply: comments } : {}) }
    : undefined;
  const item: ContentV2 = {
    ref: { platform: 'reddit', id: node.id },
    type,
    ...(title ? { title } : {}),
    ...(text ? { text } : {}),
    ...(author ? { author } : {}),
    ...(publishedAt ? { publishedAt } : {}),
    url: permalink,
    ...(stats ? { stats } : {}),
    ...(attachments.length ? { attachments } : {}),
    raw: {
      sourceKind: 'reddit-browser-native',
      id: node.id,
      permalink,
      ...(subreddit ? { subreddit } : {}),
      ...(node.subredditId ? { subredditId: node.subredditId } : {}),
      ...(node.authorId ? { authorId: node.authorId } : {}),
      ...(postTypeRaw ? { postType: postTypeRaw } : {}),
      ...(contentHref ? { contentHref } : {}),
      ...(node.domain ? { domain: node.domain } : {}),
      ...(node.upvoteRatio ? { upvoteRatio: node.upvoteRatio } : {}),
      isGallery,
    },
  };
  return { item, permalink, isGallery, attachments, ...(playerRaw ? { playerRaw } : {}) };
}

const PUBLIC_COMMENT_ATTR_KEYS = [
  'thingid', 'postid', 'parentid', 'depth', 'permalink', 'author', 'created',
  'score', 'content-type', 'comment-position', 'comment-parent-positions',
] as const;

function projectPublicCommentAttrs(raw: Record<string, unknown> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const key of PUBLIC_COMMENT_ATTR_KEYS) {
    const val = raw[key];
    if (typeof val === 'string') out[key] = val.slice(0, 500);
  }
  return out;
}

function parseRetryAfterMs(value: string | null | undefined): number | undefined {
  if (!value) return undefined;
  const n = Number(value.trim());
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n * 1000) : undefined;
}

function assertDocumentResponse(
  response: { status(): number; headers?(): Record<string, string> } | null | undefined,
  label: string,
): void {
  const status = response?.status();
  if (status === undefined) return;
  if (status === 429) {
    const retryAfterMs = parseRetryAfterMs(response?.headers?.()['retry-after']);
    throw new AppError('rate_limited', label + '被限流', { ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) });
  }
  if (status === 404) throw new AppError('not_found', label + '目标不存在或不可见');
  if (status === 401) throw new AppError('login_required', label + '要求重新登录');
  if (status >= 500) throw new AppError('network_error', label + '服务端错误（HTTP ' + status + '）');
}

export interface ManagedPartialResponseCheck {
  label: string;
  status: number;
  contentType: string;
  retryAfter?: string | null;
  redirected?: boolean;
  timedOut?: boolean;
  networkError?: boolean;
  tooLarge?: boolean;
  urlMismatch?: boolean;
  fullDocument?: boolean;
  challenge?: boolean;
  block?: boolean;
  loginText?: boolean;
  itemCount: number;
}

/** Fail-closed partial validation for managed logged-in Reddit continuation calls. */
export function assertManagedRedditPartialResponse(input: ManagedPartialResponseCheck): void {
  if (input.tooLarge) throw new AppError('unsupported', input.label + '响应超过 4 MiB 上限');
  if (input.timedOut) throw new AppError('timeout', input.label + '超时');
  if (input.redirected || input.urlMismatch) throw new AppError('parse_failed', input.label + '发生重定向或 URL 不匹配，停止续取');
  if (input.networkError) throw new AppError('network_error', input.label + '请求失败');
  if (input.status === 429) {
    const retryAfterMs = parseRetryAfterMs(input.retryAfter);
    throw new AppError('rate_limited', input.label + '被限流', { ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) });
  }
  if (input.status === 401) {
    throw new AppError('login_required', input.label + '返回未登录（HTTP 401），请重新登录');
  }
  if (input.status === 403) {
    throw new AppError('risk_control', input.label + '被拒绝或命中风控（HTTP 403）');
  }
  if (input.status === 404) {
    throw new AppError('not_found', input.label + '目标不存在（HTTP 404）');
  }
  if (input.status !== 200) {
    throw new AppError('network_error', input.label + '返回异常状态（HTTP ' + input.status + '）');
  }
  const hasVendorPartial = input.contentType.includes('text/vnd.reddit.partial+html');
  // Only classify challenge/block/login text when the payload delivered zero items
  // (prevents false positives on posts/comments that quote challenge/security text).
  if (input.itemCount === 0) {
    if (input.loginText) throw new AppError('login_required', input.label + '返回登录页壳，受管会话已失效');
    if (input.challenge || input.block) throw new AppError('risk_control', input.label + '返回风控或人机验证页，本次已停止');
  }
  const htmlWithItems = input.contentType.includes('text/html') && input.itemCount > 0;
  if (!hasVendorPartial && !htmlWithItems) {
    throw new AppError('parse_failed', input.label + '响应不是已观察的 partial 内容类型');
  }
  if (input.fullDocument && input.itemCount === 0) {
    throw new AppError('parse_failed', input.label + '返回完整空壳 HTML 文档');
  }
}

export function validateRedditParentReplies(
  rawParent: RawRedditParentReplyNode | null | undefined,
  rawReplies: RawRedditParentReplyNode[],
  expectedPostId: string,
  expectedParentId: string,
): { parentContext: RawRedditParentReplyNode; replies: RawRedditParentReplyNode[] } {
  if (!POST_ID_RE.test(expectedPostId)) {
    throw new AppError('parse_failed', 'Reddit 目标帖子 ID 格式无效');
  }
  if (!rawParent || rawParent.id !== expectedParentId) {
    throw new AppError('parse_failed', 'Reddit 父评论永久链接页未找到目标父评论节点');
  }
  const shortPost = expectedPostId.slice(3);
  const parentPermalinkMatches = typeof rawParent.permalink === 'string'
    && new RegExp(`^\\/(?:r\\/[A-Za-z0-9][A-Za-z0-9_]{1,20}\\/)?comments\\/${shortPost}\\/`).test(rawParent.permalink);
  if (rawParent.postId) {
    if (rawParent.postId !== expectedPostId) {
      throw new AppError('parse_failed', 'Reddit 目标父评论属于另一帖子');
    }
  } else if (!parentPermalinkMatches) {
    throw new AppError('parse_failed', 'Reddit 目标父评论缺少与目标帖子一致的归属标识');
  }
  const parentCreatedAt = isoOrUndefined(rawParent.createdAt);
  const parentContext: RawRedditParentReplyNode = {
    id: rawParent.id,
    postId: expectedPostId,
    ...(rawParent.parentId ? { parentId: rawParent.parentId } : {}),
    depth: rawParent.depth ?? 0,
    ...(rawParent.permalink ? { permalink: rawParent.permalink } : {}),
    ...(rawParent.author?.trim() ? { author: rawParent.author.trim() } : {}),
    ...(parentCreatedAt ? { createdAt: parentCreatedAt } : {}),
    ...(rawParent.score?.trim() ? { score: rawParent.score.trim() } : {}),
    ...(rawParent.text?.trim() ? { text: rawParent.text.trim() } : {}),
    raw: projectPublicCommentAttrs(rawParent.raw),
  };
  const replies: RawRedditParentReplyNode[] = [];
  for (const node of rawReplies) {
    if (!node || typeof node.id !== 'string' || !COMMENT_ID_RE.test(node.id)) {
      throw new AppError('parse_failed', 'Reddit 子评论节点缺少合法 t1_ ID');
    }
    if (node.id === expectedParentId) {
      throw new AppError('parse_failed', '目标父评论不能作为自身的直接回复交付');
    }
    if (node.parentId !== expectedParentId) {
      throw new AppError('parse_failed', 'Reddit 子评论 parentId 与请求父评论不匹配');
    }
    if (node.postId !== expectedPostId) {
      throw new AppError('parse_failed', 'Reddit 子评论所属帖子与请求目标不匹配');
    }
    const createdAt = isoOrUndefined(node.createdAt);
    replies.push({
      id: node.id,
      parentId: expectedParentId,
      postId: expectedPostId,
      depth: node.depth ?? 1,
      ...(node.permalink ? { permalink: node.permalink } : {}),
      ...(node.author?.trim() ? { author: node.author.trim() } : {}),
      ...(createdAt ? { createdAt } : {}),
      ...(node.score?.trim() ? { score: node.score.trim() } : {}),
      ...(node.text?.trim() ? { text: node.text.trim() } : {}),
      raw: projectPublicCommentAttrs(node.raw),
    });
  }
  return { parentContext, replies };
}

export interface ManagedRouteGuardSpec {
  targetUrl: string;
  targetPostId?: string;
  targetCommentId?: string;
  partial?: { method: 'GET'; src: string } | { method: 'POST'; src: string; cursor: string };
}

/** Strict navigation & request scope guard for managed Reddit browser reads. */
export function redditManagedRequestAllowed(input: {
  url: string;
  method: string;
  type: string;
  spec: ManagedRouteGuardSpec;
  body?: string | null;
}): boolean {
  let url: URL;
  let target: URL;
  try { url = new URL(input.url); target = new URL(input.spec.targetUrl); } catch { return false; }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hash) return false;
  if (input.method === 'POST') {
    const p = input.spec.partial;
    return !!p && p.method === 'POST'
      && url.origin === 'https://www.reddit.com'
      && url.pathname + url.search === p.src
      && input.body === 'cursor=' + encodeURIComponent(p.cursor);
  }
  if (input.method !== 'GET' || url.searchParams.has('js_challenge') || url.searchParams.has('solution')) return false;
  if (url.pathname.startsWith('/svc/')) {
    const p = input.spec.partial;
    return !!p && p.method === 'GET'
      && url.origin === 'https://www.reddit.com'
      && url.pathname + url.search === p.src;
  }
  if (input.type === 'document') {
    if (url.origin !== 'https://www.reddit.com') return false;
    if (url.pathname === target.pathname && url.search === target.search) return true;
    // Allow canonicalization of `/comments/<id>/` -> `/r/<sub>/comments/<id>/<slug>/` for the SAME post (and parent).
    if (input.spec.targetPostId) {
      if (!POST_ID_RE.test(input.spec.targetPostId)) return false;
      const shortPost = input.spec.targetPostId.slice(3);
      if (input.spec.targetCommentId) {
        if (!COMMENT_ID_RE.test(input.spec.targetCommentId)) return false;
        const shortComment = input.spec.targetCommentId.slice(3);
        const re = new RegExp(`^(?:\\/r\\/[A-Za-z0-9][A-Za-z0-9_]{1,20})?\\/comments\\/${shortPost}\\/(?:[^/]+\\/)?comment\\/${shortComment}\\/?$`);
        return re.test(url.pathname) && url.search === '';
      }
      const re = new RegExp(`^(?:\\/r\\/[A-Za-z0-9][A-Za-z0-9_]{1,20})?\\/comments\\/${shortPost}(?:\\/[^/]+)?\\/?$`);
      return re.test(url.pathname) && url.search === '';
    }
    return false;
  }
  // Block all subresources (scripts, stylesheets, images, fonts, telemetry, XHR)
  // so SSR documents parse cleanly without client hydration retry storms.
  return false;
}

export async function probeRedditLoginPage(context: BrowserContext, deadline: Deadline): Promise<boolean> {
  const page = await context.newPage();
  let challengeRedirect = false;
  let loginRedirect = false;
  try {
    await page.route('**/*', async route => {
      const req = route.request();
      let url: URL;
      try { url = new URL(req.url()); } catch { await route.abort(); return; }
      if (req.resourceType() === 'document') {
        if (isRedditChallengeUrl(req.url())) { challengeRedirect = true; await route.abort(); return; }
        if (url.origin === 'https://www.reddit.com' && /^\/login(?:\/|$)/.test(url.pathname)) { loginRedirect = true; await route.abort(); return; }
        if (req.method() === 'GET' && url.origin === 'https://www.reddit.com' && (url.pathname === '/' || url.pathname === '')) {
          await route.continue();
          return;
        }
        await route.abort();
        return;
      }
      await route.abort();
    });
    if (typeof context.routeWebSocket === 'function') await context.routeWebSocket('**/*', socket => socket.close());
    let response;
    try {
      response = await page.goto('https://www.reddit.com/', { waitUntil: 'domcontentloaded', timeout: deadline.remaining() });
    } catch {
      if (challengeRedirect) throw new AppError('risk_control', 'Reddit 登录探测命中安全验证或拦截');
      if (loginRedirect) return false;
      throw new AppError('network_error', 'Reddit 登录探测页面导航失败');
    }
    deadline.remaining();
    if (response?.status() === 429) {
      const retryAfterMs = parseRetryAfterMs(response.headers()['retry-after']);
      throw new AppError('rate_limited', 'Reddit 登录探测被限流', { ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) });
    }
    if (response && response.status() >= 500) {
      throw new AppError('network_error', 'Reddit 登录探测返回服务端错误（HTTP ' + response.status() + '）');
    }
    if (challengeRedirect || isRedditChallengeUrl(page.url()) || isRedditHumanChallengeTitle(await page.title())) {
      throw new AppError('risk_control', 'Reddit 登录探测命中人机验证或安全拦截');
    }
    await page.waitForSelector('shreddit-app, a[href*="/login"], #login-button', { state: 'attached', timeout: Math.min(10_000, deadline.remaining()) }).catch(() => {});
    deadline.remaining();
    const state = await page.evaluate(() => {
      const app = document.querySelector('shreddit-app');
      const userLoggedInAttr = app?.getAttribute('user-logged-in');
      const userId = app?.getAttribute('logged-in-user-id') ?? '';
      const headerLoggedIn = document.querySelector('reddit-header-large')?.getAttribute('is-logged-in') === 'true';
      const hasLoginLink = !!document.querySelector('a[href*="/login"], #login-button');
      const bodyText = (document.body?.innerText || '').slice(0, 8000);
      return {
        userLoggedInAttr,
        hasValidUserId: /^t2_[0-9a-z]+$/i.test(userId),
        principalId: /^t2_[0-9a-z]+$/i.test(userId)?userId.toLowerCase():undefined,
        headerLoggedIn,
        hasLoginLink,
        bodyText,
      };
    });
    redditPrincipals.delete(context);
    if (state.userLoggedInAttr === 'true' && state.hasValidUserId && !state.hasLoginLink) {if(state.principalId)redditPrincipals.set(context,hashPrincipal('reddit','reddit.user.v1',state.principalId));return true;}
    if (isRedditBlockedBody(state.bodyText)) throw new AppError('risk_control', 'Reddit 返回网络封禁页，不将其视为退出登录');
    if (state.userLoggedInAttr === 'false' || (state.hasLoginLink && !state.hasValidUserId && !state.headerLoggedIn)) return false;
    throw new AppError('parse_failed', 'Reddit 登录证据未知，不将页面未渲染视为注销');
  } finally {
    await page.close().catch(() => {});
  }
}

async function withGuardedPage<T>(
  context: BrowserContext,
  spec: ManagedRouteGuardSpec,
  deadline: Deadline,
  signal: AbortSignal | undefined,
  work: (page: Page, setPartial: (partial: ManagedRouteGuardSpec['partial']) => void) => Promise<T>,
): Promise<{ result: T; policy: RedditRequestPolicy }> {
  const check = () => {
    if (signal?.aborted) throw new AppError('timeout', 'Reddit 调用已取消');
    return deadline.remaining();
  };
  check();
  const page = await context.newPage();
  let pageContextReads = 0;
  let partialRequests = 0;
  let blockedRequests = 0;
  let challengeRedirect = false;
  let loginRedirect = false;
  let active = true;
  let currentPartial: ManagedRouteGuardSpec['partial'] = undefined;
  const onAbort = () => { active = false; };
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    await page.route('**/*', async route => {
      const req = route.request();
      let reqUrl: URL | undefined;
      try { reqUrl = new URL(req.url()); } catch { reqUrl = undefined; }
      const allowed = active && !signal?.aborted && redditManagedRequestAllowed({
        url: req.url(),
        method: req.method(),
        type: req.resourceType(),
        spec: { ...spec, partial: currentPartial },
        body: req.postData(),
      });
      if (!allowed) {
        if (req.resourceType() === 'document') {
          if (isRedditChallengeUrl(req.url())) challengeRedirect = true;
          else if (reqUrl && reqUrl.origin === 'https://www.reddit.com' && /^\/login(?:\/|$)/.test(reqUrl.pathname)) loginRedirect = true;
        }
        blockedRequests++;
        await route.abort();
        return;
      }
      try { check(); } catch { blockedRequests++; await route.abort(); return; }
      if (currentPartial !== undefined && reqUrl && reqUrl.origin === 'https://www.reddit.com' && reqUrl.pathname.startsWith('/svc/')) {
        currentPartial = undefined;
        partialRequests++;
      }
      if (req.resourceType() === 'document') pageContextReads++;
      await route.continue();
    });
    if (typeof context.routeWebSocket === 'function') await context.routeWebSocket('**/*', socket => socket.close());
    page.setDefaultTimeout(check());
    const result = await work(page, p => { currentPartial = p; });
    check();
    return {
      result,
      policy: {
        pageContextReads,
        partialRequests,
        blockedRequests,
        observation: 'Playwright routed requests only; service workers disabled; page initialization and selected partial counted separately',
      },
    };
  } catch (error) {
    if (challengeRedirect) throw new AppError('risk_control', 'Reddit 跳转至人机验证或安全拦截页，本次已停止');
    if (loginRedirect) throw new AppError('login_required', 'Reddit 跳转至登录页，请重新执行 login --platform reddit');
    if (error instanceof AppError) throw error;
    if (signal?.aborted) throw new AppError('timeout', 'Reddit 调用已取消');
    if ((error as { name?: string })?.name === 'TimeoutError') throw new AppError('timeout', 'Reddit 页面读取超时');
    throw new AppError('network_error', 'Reddit 受管浏览器读取失败；未自动重试');
  } finally {
    active = false;
    currentPartial = undefined;
    signal?.removeEventListener('abort', onAbort);
    await page.close().catch(() => {});
  }
}

async function assertLoggedInPage(page: Page, deadline: Deadline): Promise<void> {
  deadline.remaining();
  if (isRedditChallengeUrl(page.url()) || isRedditHumanChallengeTitle(await page.title())) {
    throw new AppError('risk_control', 'Reddit 返回人机验证页，本次已停止');
  }
  const state = await page.evaluate(() => {
    const app = document.querySelector('shreddit-app');
    const body = (document.body?.innerText || '').slice(0, 8000);
    return {
      userLoggedIn: app?.getAttribute('user-logged-in'),
      hasValidUserId: /^t2_[0-9a-z]+$/i.test(app?.getAttribute('logged-in-user-id') ?? ''),
      hasLoginLink: !!document.querySelector('a[href*="/login"], #login-button'),
      body,
    };
  });
  if (state.userLoggedIn === 'true' && state.hasValidUserId && !state.hasLoginLink) return;
  if (isRedditBlockedBody(state.body)) throw new AppError('risk_control', 'Reddit 返回网络安全封禁页');
  if (state.userLoggedIn === 'false' || (state.hasLoginLink && !state.hasValidUserId)) {
    throw new AppError('login_required', 'Reddit 受管会话已退出登录，请重新执行 login --platform reddit');
  }
  throw new AppError('parse_failed', 'Reddit 页面未呈现已确认登录态，拒绝交付未知壳页');
}

export const productionRedditBrowserPageReader: RedditBrowserPageReader = {
  async readSearch(context, input, deadline) {
    const base = input.subreddit
      ? `https://www.reddit.com/r/${input.subreddit}/search/?q=${encodeURIComponent(input.keyword)}&restrict_sr=1`
      : `https://www.reddit.com/search/?q=${encodeURIComponent(input.keyword)}`;
    const continuationLoader = input.continuation
      ? validateRedditSearchLoader(input.continuation.loaderSrc, input.keyword, input.subreddit)
      : undefined;

    const { result, policy } = await withGuardedPage(context, { targetUrl: base }, deadline, input.signal, async (page, setPartial) => {
      const response = await page.goto(base, { waitUntil: 'domcontentloaded', timeout: deadline.remaining() });
      assertDocumentResponse(response, 'Reddit 搜索');
      await assertLoggedInPage(page, deadline);

      if (!continuationLoader) {
        await page.waitForSelector('[data-testid="sdui-post-unit"], [data-testid="search-post-unit"], search-post-with-content-preview, a[data-testid="post-title"], faceplate-partial[src*="/search/"]', {
          state: 'attached',
          timeout: Math.min(10_000, deadline.remaining()),
        }).catch(() => {});
        deadline.remaining();
        const extracted = await page.evaluate(() => {
          const main = document.querySelector('main') ?? document.body;
          const unitSelector = '[data-testid="sdui-post-unit"], [data-testid="search-post-unit"], search-post-with-content-preview';
          let containers = Array.from(main.querySelectorAll(unitSelector))
            .filter(el => !el.parentElement?.closest(unitSelector));
          if (containers.length === 0) {
            const seenFallback = new Set<Element>();
            for (const titleLink of Array.from(main.querySelectorAll('a[data-testid="post-title-text"], a[data-testid="post-title"]'))) {
              const container = titleLink.closest('article, search-telemetry-tracker[data-faceplate-tracking-context]') ?? titleLink.parentElement;
              if (container && !seenFallback.has(container)) {
                seenFallback.add(container);
                containers.push(container);
              }
            }
          }
          const nodes: RawRedditSearchNode[] = [];
          for (const container of containers) {
            let tracking: Record<string, Record<string, unknown>> | undefined;
            const tracker = container.matches('search-telemetry-tracker[data-faceplate-tracking-context]')
              ? container
              : (container.querySelector('search-telemetry-tracker[data-faceplate-tracking-context]')
                ?? container.closest('search-telemetry-tracker[data-faceplate-tracking-context]'));
            const ctxRaw = tracker?.getAttribute('data-faceplate-tracking-context');
            if (ctxRaw) { try { tracking = JSON.parse(ctxRaw) as Record<string, Record<string, unknown>>; } catch { /* ignore */ } }
            const titleAnchor = container.querySelector<HTMLAnchorElement>('a[data-testid="post-title-text"], a[data-testid="post-title"]');
            const href = titleAnchor?.getAttribute('href') ?? undefined;
            let id = typeof tracking?.post?.id === 'string' ? tracking.post.id : undefined;
            if (!id && titleAnchor?.id) { const m = /(t3_[0-9a-z]{1,13})/i.exec(titleAnchor.id); if (m) id = m[1]; }
            if (!id && href) { const m = /\/comments\/([0-9a-z]{1,13})(?:\/|$)/i.exec(href); if (m) id = 't3_' + m[1]; }
            if (!id) continue;
            const title = (typeof tracking?.post?.title === 'string' && tracking.post.title.trim()) ? tracking.post.title.trim() : (titleAnchor?.textContent?.trim() || undefined);
            const subreddit = typeof tracking?.subreddit?.name === 'string' ? tracking.subreddit.name : (container.querySelector<HTMLAnchorElement>('a[href^="/r/"]')?.getAttribute('href')?.match(/^\/r\/([^/]+)/)?.[1] ?? undefined);
            const author = typeof tracking?.profile?.name === 'string' ? tracking.profile.name : undefined;
            const createdAt = container.querySelector('faceplate-timeago')?.getAttribute('ts') ?? container.querySelector('time')?.getAttribute('datetime') ?? undefined;
            const counters = Array.from(container.querySelectorAll('[data-testid="search-counter-row"] faceplate-number')).map(n => n.getAttribute('number'));
            const snippet = typeof tracking?.search?.snippet === 'string' ? tracking.search.snippet : undefined;
            nodes.push({
              id, ...(title ? { title } : {}), ...(href ? { permalink: href } : {}),
              ...(subreddit ? { subreddit } : {}),
              ...(typeof tracking?.subreddit?.id === 'string' ? { subredditId: tracking.subreddit.id } : {}),
              ...(author ? { author } : {}),
              ...(typeof tracking?.profile?.id === 'string' ? { authorId: tracking.profile.id } : {}),
              ...(createdAt ? { createdAt } : {}),
              ...(counters[0] ? { score: counters[0] } : {}),
              ...(counters[1] ? { commentCount: counters[1] } : {}),
              ...(snippet ? { snippet } : {}),
            });
          }
          const partials = Array.from(main.querySelectorAll('faceplate-partial[src*="/svc/shreddit/"]'))
            .map(p => p.getAttribute('src') ?? '')
            .filter(src => /\/svc\/shreddit\/(?:r\/[^/]+\/)?search\/?\?/.test(src));
          return { nodes, loaderSrc: partials[partials.length - 1] ?? null, finalUrl: location.href };
        });
        const items = parseRedditSearchNodes(extracted.nodes, input.subreddit);
        const loader = extracted.loaderSrc ? validateRedditSearchLoader(extracted.loaderSrc, input.keyword, input.subreddit) : undefined;
        return {
          finalUrl: extracted.finalUrl,
          collectedAt: new Date().toISOString(),
          batchKind: 'first' as const,
          items,
          ...(loader ? { loader } : {}),
        };
      }

      // Continuation batch: single same-origin GET partial within the verified logged-in context.
      setPartial({ method: 'GET', src: continuationLoader.src });
      const fetched = await page.evaluate(async ({ src, timeoutMs, maxBytes }) => {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), timeoutMs);
        try {
          const res = await fetch(src, {
            method: 'GET',
            credentials: 'same-origin',
            redirect: 'error',
            headers: { accept: 'text/vnd.reddit.partial+html, text/html;q=0.9' },
            signal: ctrl.signal,
          });
          const text = await res.text();
          const bytes = new TextEncoder().encode(text).byteLength;
          const tooLarge = bytes > maxBytes;
          const expectedUrl = new URL(src, location.origin);
          let urlMismatch = true;
          try {
            const actualUrl = new URL(res.url);
            urlMismatch = actualUrl.origin !== expectedUrl.origin
              || actualUrl.pathname !== expectedUrl.pathname
              || actualUrl.search !== expectedUrl.search;
          } catch { urlMismatch = true; }
          const doc = tooLarge ? null : new DOMParser().parseFromString(text, 'text/html');
          const nodes: RawRedditSearchNode[] = [];
          if (doc) {
            const unitSelector = '[data-testid="sdui-post-unit"], [data-testid="search-post-unit"], search-post-with-content-preview';
            let containers = Array.from(doc.querySelectorAll(unitSelector))
              .filter(el => !el.parentElement?.closest(unitSelector));
            if (containers.length === 0) {
              const seenFallback = new Set<Element>();
              for (const titleLink of Array.from(doc.querySelectorAll('a[data-testid="post-title-text"], a[data-testid="post-title"]'))) {
                const container = titleLink.closest('article, search-telemetry-tracker[data-faceplate-tracking-context]') ?? titleLink.parentElement;
                if (container && !seenFallback.has(container)) {
                  seenFallback.add(container);
                  containers.push(container);
                }
              }
            }
            for (const container of containers) {
              let tracking: Record<string, Record<string, unknown>> | undefined;
              const tracker = container.matches('search-telemetry-tracker[data-faceplate-tracking-context]')
                ? container
                : (container.querySelector('search-telemetry-tracker[data-faceplate-tracking-context]')
                  ?? container.closest('search-telemetry-tracker[data-faceplate-tracking-context]'));
              const ctxRaw = tracker?.getAttribute('data-faceplate-tracking-context');
              if (ctxRaw) { try { tracking = JSON.parse(ctxRaw) as Record<string, Record<string, unknown>>; } catch { /* ignore */ } }
              const titleAnchor = container.querySelector<HTMLAnchorElement>('a[data-testid="post-title-text"], a[data-testid="post-title"]');
              const href = titleAnchor?.getAttribute('href') ?? undefined;
              let id = typeof tracking?.post?.id === 'string' ? tracking.post.id : undefined;
              if (!id && titleAnchor?.id) { const m = /(t3_[0-9a-z]{1,13})/i.exec(titleAnchor.id); if (m) id = m[1]; }
              if (!id && href) { const m = /\/comments\/([0-9a-z]{1,13})(?:\/|$)/i.exec(href); if (m) id = 't3_' + m[1]; }
              if (!id) continue;
              const title = (typeof tracking?.post?.title === 'string' && tracking.post.title.trim()) ? tracking.post.title.trim() : (titleAnchor?.textContent?.trim() || undefined);
              const subreddit = typeof tracking?.subreddit?.name === 'string' ? tracking.subreddit.name : (container.querySelector<HTMLAnchorElement>('a[href^="/r/"]')?.getAttribute('href')?.match(/^\/r\/([^/]+)/)?.[1] ?? undefined);
              const author = typeof tracking?.profile?.name === 'string' ? tracking.profile.name : undefined;
              const createdAt = container.querySelector('faceplate-timeago')?.getAttribute('ts') ?? container.querySelector('time')?.getAttribute('datetime') ?? undefined;
              const counters = Array.from(container.querySelectorAll('[data-testid="search-counter-row"] faceplate-number')).map(n => n.getAttribute('number'));
              const snippet = typeof tracking?.search?.snippet === 'string' ? tracking.search.snippet : undefined;
              nodes.push({
                id, ...(title ? { title } : {}), ...(href ? { permalink: href } : {}),
                ...(subreddit ? { subreddit } : {}),
                ...(typeof tracking?.subreddit?.id === 'string' ? { subredditId: tracking.subreddit.id } : {}),
                ...(author ? { author } : {}),
                ...(typeof tracking?.profile?.id === 'string' ? { authorId: tracking.profile.id } : {}),
                ...(createdAt ? { createdAt } : {}),
                ...(counters[0] ? { score: counters[0] } : {}),
                ...(counters[1] ? { commentCount: counters[1] } : {}),
                ...(snippet ? { snippet } : {}),
              });
            }
          }
          const partials = doc
            ? Array.from(doc.querySelectorAll('faceplate-partial[src*="/svc/shreddit/"]'))
              .map(p => p.getAttribute('src') ?? '')
              .filter(s => /\/svc\/shreddit\/(?:r\/[^/]+\/)?search\/?\?/.test(s))
            : [];
          const bodyHead = text.slice(0, 8000);
          return {
            status: res.status,
            redirected: res.redirected,
            timedOut: false,
            networkError: false,
            tooLarge,
            urlMismatch,
            contentType: res.headers.get('content-type') ?? '',
            retryAfter: res.headers.get('retry-after'),
            fullDocument: /<!doctype\s+html|<html[\s>]/i.test(text.slice(0, 500)),
            challenge: /Prove your humanity|js_challenge/i.test(bodyHead),
            block: /You've been blocked by network security/i.test(bodyHead),
            loginText: /log in to reddit|sign in to continue/i.test(bodyHead) || !!doc?.querySelector('a[href*="/login"], #login-button'),
            nodes,
            loaderSrc: partials[partials.length - 1] ?? null,
            finalUrl: location.href,
          };
        } catch (err) {
          const isAbort = (err as { name?: string })?.name === 'AbortError';
          return {
            status: 0, redirected: false, timedOut: isAbort, networkError: !isAbort,
            tooLarge: false, urlMismatch: false, contentType: '', retryAfter: null,
            fullDocument: false, challenge: false, block: false, loginText: false,
            nodes: [] as RawRedditSearchNode[], loaderSrc: null, finalUrl: location.href,
          };
        } finally { clearTimeout(timer); }
      }, { src: continuationLoader.src, timeoutMs: deadline.remaining(), maxBytes: MAX_PARTIAL_BYTES });
      setPartial(undefined);
      assertManagedRedditPartialResponse({
        label: 'Reddit 搜索续批',
        status: fetched.status,
        contentType: fetched.contentType,
        retryAfter: fetched.retryAfter,
        redirected: fetched.redirected,
        timedOut: fetched.timedOut,
        networkError: fetched.networkError,
        tooLarge: fetched.tooLarge,
        urlMismatch: fetched.urlMismatch,
        fullDocument: fetched.fullDocument,
        challenge: fetched.challenge,
        block: fetched.block,
        loginText: fetched.loginText,
        itemCount: fetched.nodes.length,
      });
      const items = parseRedditSearchNodes(fetched.nodes, input.subreddit);
      const nextLoader = fetched.loaderSrc ? validateRedditSearchLoader(fetched.loaderSrc, input.keyword, input.subreddit) : undefined;
      if (nextLoader && nextLoader.src === continuationLoader.src) {
        throw new AppError('parse_failed', 'Reddit 搜索续批仍返回相同 loader，疑似停滞');
      }
      if (input.continuation?.previousFirstId && items[0]?.ref.id === input.continuation.previousFirstId) {
        throw new AppError('parse_failed', 'Reddit 搜索续批首条与上一批相同，疑似回退首批');
      }
      return {
        finalUrl: fetched.finalUrl,
        collectedAt: new Date().toISOString(),
        batchKind: 'continuation' as const,
        items,
        ...(nextLoader ? { loader: nextLoader } : {}),
        partialContentType: fetched.contentType,
      };
    });
    return {
      keyword: input.keyword,
      ...(input.subreddit ? { subreddit: input.subreddit } : {}),
      requestedUrl: base,
      ...result,
      requestPolicy: policy,
    };
  },

  async readList(context, input, deadline) {
    const { result, policy } = await withGuardedPage(context, { targetUrl: input.pageUrl }, deadline, input.signal, async page => {
      const response = await page.goto(input.pageUrl, { waitUntil: 'domcontentloaded', timeout: deadline.remaining() });
      assertDocumentResponse(response, 'Reddit 列表');
      await assertLoggedInPage(page, deadline);
      await page.waitForSelector('shreddit-post', { state: 'attached', timeout: Math.min(10_000, deadline.remaining()) }).catch(() => {});
      deadline.remaining();
      const extracted = await page.evaluate(() => {
        const posts = Array.from(document.querySelectorAll('shreddit-post'));
        const nodes: RawRedditPostNode[] = posts.map(p => ({
          id: p.getAttribute('id') ?? '',
          permalink: p.getAttribute('permalink') ?? undefined,
          title: p.getAttribute('post-title') ?? undefined,
          author: p.getAttribute('author') ?? undefined,
          authorId: p.getAttribute('author-id') ?? undefined,
          subreddit: p.getAttribute('subreddit-prefixed-name') ?? p.getAttribute('subreddit-name') ?? undefined,
          subredditId: p.getAttribute('subreddit-id') ?? undefined,
          createdAt: p.getAttribute('created-timestamp') ?? undefined,
          score: p.getAttribute('score') ?? undefined,
          commentCount: p.getAttribute('comment-count') ?? undefined,
          postType: p.getAttribute('post-type') ?? undefined,
          contentHref: p.getAttribute('content-href') ?? undefined,
          domain: p.getAttribute('domain') ?? undefined,
          upvoteRatio: p.getAttribute('upvote-ratio') ?? undefined,
          isGallery: p.hasAttribute('gallery') || p.getAttribute('post-type') === 'gallery',
        }));
        return { nodes, finalUrl: location.href };
      });
      const items: ContentV2[] = [];
      for (const rawNode of extracted.nodes) {
        if (!rawNode.id || !POST_ID_RE.test(rawNode.id)) continue;
        const parsed = parseRedditPostNode(rawNode);
        if (input.subreddit) {
          const itemSub = (parsed.item.raw as { subreddit?: string }).subreddit;
          if (itemSub && itemSub.toLowerCase() !== input.subreddit.toLowerCase()) {
            throw new AppError('parse_failed', 'Reddit 社区列表结果社区与请求作用域不匹配');
          }
        }
        items.push(parsed.item);
      }
      return { items, finalUrl: extracted.finalUrl, collectedAt: new Date().toISOString() };
    });
    return {
      surface: input.surface,
      ...(input.subreddit ? { subreddit: input.subreddit } : {}),
      requestedUrl: input.pageUrl,
      ...result,
      requestPolicy: policy,
    };
  },

  async readDetail(context, input, deadline) {
    const { result, policy } = await withGuardedPage(
      context,
      { targetUrl: input.pageUrl, targetPostId: input.postId },
      deadline,
      input.signal,
      async page => {
        const response = await page.goto(input.pageUrl, { waitUntil: 'domcontentloaded', timeout: deadline.remaining() });
        assertDocumentResponse(response, 'Reddit 帖子读取');
        await assertLoggedInPage(page, deadline);
        await page.waitForSelector('shreddit-post', { state: 'attached', timeout: Math.min(10_000, deadline.remaining()) });
        deadline.remaining();
        const extracted = await page.evaluate((targetPostId: string) => {
          const p = document.querySelector(`shreddit-post[id="${targetPostId}"]`) ?? document.querySelector('shreddit-post');
          if (!p) return null;
          const bodyEl = p.querySelector('[id$="-post-rtjson-content"], [slot="text-body"] .md, [slot="text-body"]');
          const playerEl = p.querySelector('shreddit-player, shreddit-player-2');
          const player: RawRedditPlayerNode | undefined = playerEl ? {
            src: playerEl.getAttribute('src') ?? undefined,
            packagedMediaJson: playerEl.getAttribute('packaged-media-json') ?? undefined,
            preview: playerEl.getAttribute('preview') ?? undefined,
            poster: playerEl.getAttribute('poster') ?? undefined,
            captionUrl: playerEl.getAttribute('caption-url') ?? undefined,
          } : undefined;
          const node: RawRedditPostNode = {
            id: p.getAttribute('id') ?? '',
            permalink: p.getAttribute('permalink') ?? undefined,
            title: p.getAttribute('post-title') ?? undefined,
            author: p.getAttribute('author') ?? undefined,
            authorId: p.getAttribute('author-id') ?? undefined,
            subreddit: p.getAttribute('subreddit-prefixed-name') ?? p.getAttribute('subreddit-name') ?? undefined,
            subredditId: p.getAttribute('subreddit-id') ?? undefined,
            createdAt: p.getAttribute('created-timestamp') ?? undefined,
            score: p.getAttribute('score') ?? undefined,
            commentCount: p.getAttribute('comment-count') ?? undefined,
            postType: p.getAttribute('post-type') ?? undefined,
            contentHref: p.getAttribute('content-href') ?? undefined,
            domain: p.getAttribute('domain') ?? undefined,
            upvoteRatio: p.getAttribute('upvote-ratio') ?? undefined,
            bodyText: (bodyEl?.textContent ?? '').trim() || undefined,
            isGallery: p.hasAttribute('gallery') || p.getAttribute('post-type') === 'gallery' || !!p.querySelector('gallery-carousel'),
            ...(player ? { player } : {}),
          };
          return { node, finalUrl: location.href };
        }, input.postId);
        if (!extracted) throw new AppError('parse_failed', 'Reddit 帖子页未渲染 shreddit-post 主节点');
        const parsed = parseRedditPostNode(extracted.node, input.postId);
        return {
          finalUrl: extracted.finalUrl,
          collectedAt: new Date().toISOString(),
          ...parsed,
        };
      },
    );
    return { requestedUrl: input.pageUrl, ...result, requestPolicy: policy };
  },

  async readRootComments(context, input, deadline) {
    const continuationLoader = input.continuation
      ? validateRedditNativeLoader(input.continuation.loaderSrc, input.postId, input.continuation.cursor)
      : undefined;
    const { result, policy } = await withGuardedPage(
      context,
      { targetUrl: input.pageUrl, targetPostId: input.postId },
      deadline,
      input.signal,
      async (page, setPartial) => {
        const response = await page.goto(input.pageUrl, { waitUntil: 'domcontentloaded', timeout: deadline.remaining() });
        assertDocumentResponse(response, 'Reddit 评论读取');
        await assertLoggedInPage(page, deadline);

        if (!continuationLoader) {
          await page.waitForSelector('shreddit-comment-tree', { state: 'attached', timeout: Math.min(10_000, deadline.remaining()) });
          deadline.remaining();
          const extracted = await page.evaluate((allowedAttrs: readonly string[]) => {
            const tree = document.querySelector('shreddit-comment-tree');
            if (!tree) return null;
            const postId = tree.getAttribute('post-id') ?? '';
            const deferred = document.querySelector<HTMLTemplateElement>('template#deferred-comments')?.content ?? null;
            const commentEls: Element[] = [];
            const seenIds = new Set<string>();
            const collectRoots = (root: ParentNode | null) => {
              if (!root) return;
              for (const el of Array.from(root.querySelectorAll('shreddit-comment[depth="0"]'))) {
                const id = el.getAttribute('thingid') ?? '';
                if (id && seenIds.has(id)) continue;
                if (id) seenIds.add(id);
                commentEls.push(el);
              }
            };
            collectRoots(tree);
            collectRoots(deferred);
            const comments = commentEls.map(el => {
              const raw: Record<string, string> = {};
              for (const attr of allowedAttrs) {
                const v = el.getAttribute(attr);
                if (v !== null) raw[attr] = v.slice(0, 500);
              }
              const slot = el.querySelector('[slot="comment"]');
              return {
                id: el.getAttribute('thingid') ?? '',
                parentId: el.getAttribute('parentid') ?? undefined,
                depth: 0,
                permalink: el.getAttribute('permalink') ?? undefined,
                author: el.getAttribute('author') ?? undefined,
                createdAt: el.getAttribute('created') ?? undefined,
                score: el.getAttribute('score') ?? undefined,
                text: (slot?.textContent ?? '').trim() || undefined,
                raw,
              };
            });
            const findTopLoader = (root: ParentNode | null) =>
              root ? Array.from(root.querySelectorAll('faceplate-partial')).find(p => /top-level=1/.test(p.getAttribute('src') ?? '')) : undefined;
            const loaderEl = findTopLoader(tree) ?? findTopLoader(deferred);
            const loaderSrc = loaderEl?.getAttribute('src') ?? undefined;
            const cursor = loaderEl?.querySelector<HTMLInputElement>('input[name="cursor"]')?.value ?? loaderEl?.getAttribute('cursor') ?? undefined;
            return { postId, comments, loaderSrc, cursor, finalUrl: location.href };
          }, PUBLIC_COMMENT_ATTR_KEYS);
          if (!extracted || extracted.postId !== input.postId) {
            throw new AppError('parse_failed', 'Reddit 评论树缺失或与目标帖子不一致');
          }
          const projection = projectRedditNativeRoots(extracted.comments, input.postId);
          const loader = extracted.loaderSrc && extracted.cursor
            ? validateRedditNativeLoader(extracted.loaderSrc, input.postId, extracted.cursor)
            : undefined;
          return {
            postId: input.postId,
            ...projection,
            ...(loader ? { loader } : {}),
            requestedUrl: extracted.finalUrl,
            collectedAt: new Date().toISOString(),
            finalUrlHadChallengeQuery: false,
            loggedOut: false,
            batchKind: 'first' as const,
          };
        }

        // Continuation batch via caller-selected POST partial.
        setPartial({ method: 'POST', src: continuationLoader.src, cursor: continuationLoader.cursor });
        const raw = await page.evaluate(async ({ loaderSrc, cursor, timeoutMs, maxBytes, allowedAttrs }) => {
          const ctrl = new AbortController();
          const timer = setTimeout(() => ctrl.abort(), timeoutMs);
          try {
            const res = await fetch(loaderSrc, {
              method: 'POST',
              credentials: 'same-origin',
              redirect: 'error',
              headers: {
                'content-type': 'application/x-www-form-urlencoded',
                accept: 'text/vnd.reddit.partial+html, text/html;q=0.9',
              },
              body: 'cursor=' + encodeURIComponent(cursor),
              signal: ctrl.signal,
            });
            const text = await res.text();
            const bytes = new TextEncoder().encode(text).byteLength;
            const tooLarge = bytes > maxBytes;
            const expectedUrl = new URL(loaderSrc, location.origin);
            let urlMismatch = true;
            try {
              const actualUrl = new URL(res.url);
              urlMismatch = actualUrl.origin !== expectedUrl.origin
                || actualUrl.pathname !== expectedUrl.pathname
                || actualUrl.search !== expectedUrl.search;
            } catch { urlMismatch = true; }
            const doc = tooLarge ? null : new DOMParser().parseFromString(text, 'text/html');
            const roots = doc ? Array.from(doc.querySelectorAll('shreddit-comment[depth="0"]')).map(el => {
              const attrs: Record<string, string> = {};
              for (const attr of allowedAttrs) {
                const v = el.getAttribute(attr);
                if (v !== null) attrs[attr] = v.slice(0, 500);
              }
              const slot = el.querySelector('[slot="comment"]');
              return {
                id: el.getAttribute('thingid') ?? '',
                parentId: el.getAttribute('parentid') ?? undefined,
                depth: 0,
                permalink: el.getAttribute('permalink') ?? undefined,
                author: el.getAttribute('author') ?? undefined,
                createdAt: el.getAttribute('created') ?? undefined,
                score: el.getAttribute('score') ?? undefined,
                text: (slot?.textContent ?? '').trim() || undefined,
                raw: attrs,
              };
            }) : [];
            const loaderEl = doc ? Array.from(doc.querySelectorAll('faceplate-partial')).find(p => /top-level=1/.test(p.getAttribute('src') ?? '')) : null;
            const nextSrc = loaderEl?.getAttribute('src') ?? undefined;
            const nextCursor = loaderEl?.querySelector<HTMLInputElement>('input[name="cursor"]')?.value ?? loaderEl?.getAttribute('cursor') ?? undefined;
            const bodyLower = text.slice(0, 8000);
            return {
              status: res.status,
              contentType: res.headers.get('content-type') ?? '',
              retryAfter: res.headers.get('retry-after'),
              redirected: res.redirected,
              timedOut: false,
              networkError: false,
              tooLarge,
              fullDocument: /<!doctype\s+html|<html[\s>]/i.test(text.slice(0, 500)),
              challenge: /Prove your humanity|js_challenge/i.test(bodyLower),
              block: /You've been blocked by network security/i.test(bodyLower),
              loginText: /log in to reddit|sign in to continue/i.test(bodyLower) || !!doc?.querySelector('a[href*="/login"], #login-button'),
              urlMismatch,
              roots,
              loaderSrc: nextSrc,
              cursor: nextCursor,
              finalUrl: location.href,
            };
          } catch (err) {
            return {
              status: 0, contentType: '', retryAfter: null, redirected: false,
              timedOut: (err as { name?: string })?.name === 'AbortError',
              networkError: (err as { name?: string })?.name !== 'AbortError',
              tooLarge: false, fullDocument: false, challenge: false, block: false, loginText: false, urlMismatch: false,
              roots: [] as RedditNativeCommentNode[], loaderSrc: undefined, cursor: undefined, finalUrl: location.href,
            };
          } finally { clearTimeout(timer); }
        }, { loaderSrc: continuationLoader.src, cursor: continuationLoader.cursor, timeoutMs: deadline.remaining(), maxBytes: MAX_PARTIAL_BYTES, allowedAttrs: PUBLIC_COMMENT_ATTR_KEYS });
        setPartial(undefined);
        assertManagedRedditPartialResponse({
          label: 'Reddit 评论续批',
          status: raw.status,
          contentType: raw.contentType,
          retryAfter: raw.retryAfter,
          redirected: raw.redirected,
          timedOut: raw.timedOut,
          networkError: raw.networkError,
          tooLarge: raw.tooLarge,
          urlMismatch: raw.urlMismatch,
          fullDocument: raw.fullDocument,
          challenge: raw.challenge,
          block: raw.block,
          loginText: raw.loginText,
          itemCount: raw.roots.length,
        });
        const projection = projectRedditNativeRoots(raw.roots, input.postId);
        const nextLoader = raw.roots.length && raw.loaderSrc && raw.cursor
          ? validateRedditNativeLoader(raw.loaderSrc, input.postId, raw.cursor)
          : undefined;
        assertNativeContinuationAdvance({
          requestLoaderSrc: continuationLoader.src,
          nextLoaderSrc: nextLoader?.src,
          previousFirstRootId: input.continuation?.previousFirstRootId,
          firstRootId: projection.firstNativeRootId,
        });
        return {
          postId: input.postId,
          ...projection,
          ...(nextLoader ? { loader: nextLoader } : {}),
          requestedUrl: raw.finalUrl,
          collectedAt: new Date().toISOString(),
          finalUrlHadChallengeQuery: false,
          loggedOut: false,
          batchKind: 'continuation' as const,
          partialContentType: raw.contentType,
        };
      },
    );
    return { ...result, requestPolicy: policy };
  },

  async readParentComments(context, input, deadline) {
    const { result, policy } = await withGuardedPage(
      context,
      { targetUrl: input.pageUrl, targetPostId: input.postId, targetCommentId: input.parentId },
      deadline,
      input.signal,
      async page => {
        const response = await page.goto(input.pageUrl, { waitUntil: 'domcontentloaded', timeout: deadline.remaining() });
        assertDocumentResponse(response, 'Reddit 指定父评论读取');
        await assertLoggedInPage(page, deadline);
        await page.waitForSelector('shreddit-comment-tree', { state: 'attached', timeout: Math.min(10_000, deadline.remaining()) });
        deadline.remaining();
        const extracted = await page.evaluate(({ expectedPostId, expectedParentId, allowedAttrs }) => {
          // Read-only traversal across Light DOM + open Shadow DOM (no clicks/mutations).
          const allComments: Element[] = [];
          const seen = new Set<Element>();
          const visit = (root: ParentNode) => {
            for (const el of Array.from(root.querySelectorAll('*'))) {
              if (el.tagName.toLowerCase() === 'shreddit-comment' && !seen.has(el)) {
                seen.add(el);
                allComments.push(el);
              }
              const sr = (el as HTMLElement).shadowRoot;
              if (sr) visit(sr);
            }
          };
          const tree = document.querySelector('shreddit-comment-tree');
          if (tree) visit(tree);
          const toNode = (el: Element): RawRedditParentReplyNode => {
            const raw: Record<string, string> = {};
            for (const attr of allowedAttrs) {
              const v = el.getAttribute(attr);
              if (v !== null) raw[attr] = v.slice(0, 500);
            }
            const slot = el.querySelector('[slot="comment"]') ?? (el as HTMLElement).shadowRoot?.querySelector('[slot="comment"]');
            return {
              id: el.getAttribute('thingid') ?? '',
              parentId: el.getAttribute('parentid') ?? undefined,
              postId: el.getAttribute('postid') ?? undefined,
              depth: el.getAttribute('depth') ?? undefined,
              permalink: el.getAttribute('permalink') ?? undefined,
              author: el.getAttribute('author') ?? undefined,
              createdAt: el.getAttribute('created') ?? undefined,
              score: el.getAttribute('score') ?? undefined,
              text: (slot?.textContent ?? '').trim() || undefined,
              raw,
            };
          };
          const treePostId = tree?.getAttribute('post-id') ?? '';
          const parentEl = allComments.find(el => el.getAttribute('thingid') === expectedParentId);
          const replyEls = allComments.filter(el => el.getAttribute('parentid') === expectedParentId);
          return {
            treePostId,
            parent: parentEl ? toNode(parentEl) : null,
            replies: replyEls.map(toNode),
            finalUrl: location.href,
            expectedPostId,
          };
        }, { expectedPostId: input.postId, expectedParentId: input.parentId, allowedAttrs: PUBLIC_COMMENT_ATTR_KEYS });
        if (extracted.treePostId !== input.postId) {
          throw new AppError('parse_failed', 'Reddit 指定父评论树所属帖子与目标不匹配');
        }
        const validated = validateRedditParentReplies(extracted.parent, extracted.replies, input.postId, input.parentId);
        return {
          finalUrl: extracted.finalUrl,
          collectedAt: new Date().toISOString(),
          ...validated,
        };
      },
    );
    return {
      postId: input.postId,
      parentId: input.parentId,
      requestedUrl: input.pageUrl,
      ...result,
      requestPolicy: policy,
    };
  },
};
import {hashPrincipal} from '../../core/principal-digest.js';
const redditPrincipals=new WeakMap<object,string>();
export function observedRedditPrincipal(context:object):string|null{return redditPrincipals.get(context)??null;}
