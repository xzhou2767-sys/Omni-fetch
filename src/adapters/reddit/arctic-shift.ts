import { randomUUID } from 'node:crypto';
import type {
  CommentRef,
  CommentV2,
  CommentsV2,
  ContentRef,
  ContentV2,
  PositionV2,
  SearchV2,
  SourceV2,
} from '../../core/contract-v2.js';
import type { AdapterPage } from '../contract.js';
import type { Deadline } from '../../core/deadline.js';
import { AppError } from '../../core/errors.js';
import { fetchPublicJson, type PublicFetch } from '../public-http.js';

export const ARCTIC_SHIFT_BASE = 'https://arctic-shift.photon-reddit.com';
export const ARCTIC_SHIFT_MAX_BYTES = 4 * 1024 * 1024;
export const ARCTIC_SHIFT_LIMITATION_TAG = 'third_party_public_archive:arctic-shift';

interface ArcticShiftPost {
  id?: unknown;
  title?: unknown;
  selftext?: unknown;
  author?: unknown;
  subreddit?: unknown;
  created_utc?: unknown;
  permalink?: unknown;
  url?: unknown;
  score?: unknown;
  num_comments?: unknown;
  is_video?: unknown;
  post_hint?: unknown;
  thumbnail?: unknown;
}

interface ArcticShiftCommentNode {
  id?: unknown;
  body?: unknown;
  author?: unknown;
  link_id?: unknown;
  parent_id?: unknown;
  created_utc?: unknown;
  score?: unknown;
  permalink?: unknown;
  replies?: { data?: unknown[] } | unknown;
  data?: ArcticShiftCommentNode;
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function isoFromUtc(value: unknown): string | undefined {
  const sec = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  if (!Number.isFinite(sec) || sec <= 0) return undefined;
  return new Date(sec * 1000).toISOString();
}

function canonicalRedditUrl(permalink: string | undefined, postId: string): string {
  if (permalink && permalink.startsWith('/')) return 'https://www.reddit.com' + permalink;
  if (permalink && /^https:\/\/(?:www\.)?reddit\.com\//.test(permalink)) return permalink;
  return `https://www.reddit.com/comments/${postId}/`;
}

function normalizePostId(rawId: unknown): string | undefined {
  const s = str(rawId);
  if (!s) return undefined;
  const bare = s.startsWith('t3_') ? s.slice(3) : s;
  return /^[0-9a-z]{1,13}$/i.test(bare) ? bare.toLowerCase() : undefined;
}

function normalizeCommentId(rawId: unknown): string | undefined {
  const s = str(rawId);
  if (!s) return undefined;
  const bare = s.startsWith('t1_') ? s.slice(3) : s;
  return /^[0-9a-z]{1,13}$/i.test(bare) ? bare.toLowerCase() : undefined;
}

function mapArcticShiftPost(node: ArcticShiftPost): ContentV2 | undefined {
  const shortId = normalizePostId(node.id);
  if (!shortId) return undefined;
  const title = str(node.title);
  const text = str(node.selftext);
  const author = str(node.author);
  const publishedAt = isoFromUtc(node.created_utc);
  const url = canonicalRedditUrl(str(node.permalink), shortId);
  const hint = str(node.post_hint);
  const type = node.is_video === true || hint?.includes('video') ? 'video'
    : hint === 'image' ? 'image'
      : 'text';
  const coverUrl = str(node.thumbnail);
  const safeCover = coverUrl && /^https:\/\//.test(coverUrl) ? coverUrl : undefined;
  const score = typeof node.score === 'number' && Number.isSafeInteger(node.score) ? node.score : undefined;
  const commentCount = typeof node.num_comments === 'number' && Number.isSafeInteger(node.num_comments) ? node.num_comments : undefined;
  const stats = score !== undefined || commentCount !== undefined
    ? { ...(score !== undefined ? { like: score } : {}), ...(commentCount !== undefined ? { comment: commentCount } : {}) }
    : undefined;
  return {
    ref: { platform: 'reddit', id: `t3_${shortId}` },
    type,
    url,
    ...(title ? { title } : {}),
    ...(text ? { text } : {}),
    ...(author ? { author } : {}),
    ...(publishedAt ? { publishedAt } : {}),
    ...(safeCover ? { coverUrl: safeCover } : {}),
    ...(stats ? { stats } : {}),
    raw: node,
  };
}

function archiveSource(url: string, tab: string, collectedAt: string, extraLimitations: string[] = []): SourceV2 {
  return {
    method: 'xhr',
    pageUrl: url,
    tab,
    collectedAt,
    limitations: [
      ARCTIC_SHIFT_LIMITATION_TAG,
      '来源为第三方公开存档 Arctic Shift，不代表 Reddit 官方实时登录态或即时删帖状态',
      '仅交付单批存档快照与本地余项；原生续批未开放（hasMore 保持未知）',
      ...extraLimitations,
    ],
  };
}

export interface ArcticShiftSearchOptions {
  keyword: string;
  subreddit?: string;
  limit?: number;
  deadline: Deadline;
  signal?: AbortSignal;
  fetch?: PublicFetch;
  fallbackReason?: string;
}

export async function fetchArcticShiftSearch(options: ArcticShiftSearchOptions): Promise<AdapterPage<SearchV2>> {
  const batchLimit = Math.min(100, Math.max(1, Math.trunc(options.limit ?? 25)));
  const url = new URL('/api/posts/search', ARCTIC_SHIFT_BASE);
  url.searchParams.set('title', options.keyword);
  if (options.subreddit) url.searchParams.set('subreddit', options.subreddit);
  url.searchParams.set('limit', String(batchLimit));
  url.searchParams.set('sort', 'desc');

  const res = await fetchPublicJson<{ data?: unknown }>(url.href, options.deadline, {
    label: 'Reddit Arctic Shift 存档搜索',
    maxBytes: ARCTIC_SHIFT_MAX_BYTES,
    signal: options.signal,
    fetch: options.fetch,
  });
  if (!res.json || typeof res.json !== 'object' || !Array.isArray(res.json.data)) {
    throw new AppError('parse_failed', 'Arctic Shift 搜索响应缺少 data 数组');
  }
  const positions: PositionV2[] = [];
  for (const entry of res.json.data) {
    const mapped = entry && typeof entry === 'object' ? mapArcticShiftPost(entry as ArcticShiftPost) : undefined;
    if (mapped) positions.push({ kind: 'content', item: mapped });
    else positions.push({ kind: 'other', raw: entry });
  }
  const tab = options.subreddit
    ? `r/${options.subreddit} search (Arctic Shift public archive)`
    : 'site search (Arctic Shift public archive)';
  return {
    contractVersion: 2,
    operation: 'search',
    keyword: options.keyword,
    positions,
    source: archiveSource(
      res.finalUrl,
      tab,
      res.collectedAt,
      options.fallbackReason ? [`主路径受阻后单次降级至公开存档：${options.fallbackReason}`] : [],
    ),
    hasMore: positions.length === 0 ? false : null,
    raw: {
      batchId: 'reddit-arctic-shift-search-' + randomUUID(),
      provider: 'arctic-shift',
      sourceKind: 'reddit-arctic-shift-archive',
      requestedUrl: res.requestedUrl,
      finalUrl: res.finalUrl,
      status: res.status,
      collectedAt: res.collectedAt,
      ...(options.subreddit ? { subreddit: options.subreddit } : {}),
      count: positions.length,
    },
  };
}

export interface ArcticShiftCommentsOptions {
  postRef: ContentRef;
  postId: string;
  parent?: CommentRef;
  limit?: number;
  deadline: Deadline;
  signal?: AbortSignal;
  fetch?: PublicFetch;
  fallbackReason?: string;
}

function unwrapNode(entry: unknown): ArcticShiftCommentNode | undefined {
  if (!entry || typeof entry !== 'object') return undefined;
  const candidate = entry as ArcticShiftCommentNode;
  return candidate.data && typeof candidate.data === 'object' ? candidate.data : candidate;
}

function collectMatchingComments(
  entries: unknown[],
  postRef: ContentRef,
  expectedParentFullname: string,
  explicitParent: CommentRef | undefined,
  out: CommentV2[],
  depth = 0,
): void {
  if (depth > 16) return;
  for (const rawEntry of entries) {
    const node = unwrapNode(rawEntry);
    if (!node) continue;
    const shortId = normalizeCommentId(node.id);
    const parentId = str(node.parent_id)?.toLowerCase();
    if (shortId && parentId === expectedParentFullname.toLowerCase()) {
      const text = str(node.body);
      const author = str(node.author);
      const publishedAt = isoFromUtc(node.created_utc);
      out.push({
        ref: {
          platform: 'reddit',
          id: `t1_${shortId}`,
          content: postRef,
          ...(explicitParent ? { parent: explicitParent } : {}),
        },
        ...(text ? { text } : {}),
        ...(author ? { author } : {}),
        ...(publishedAt ? { publishedAt } : {}),
        raw: node,
      });
    }
    const replies = node.replies && typeof node.replies === 'object'
      ? (node.replies as { data?: unknown }).data
      : undefined;
    if (Array.isArray(replies) && replies.length > 0) {
      collectMatchingComments(replies, postRef, expectedParentFullname, explicitParent, out, depth + 1);
    }
  }
}

export async function fetchArcticShiftComments(options: ArcticShiftCommentsOptions): Promise<AdapterPage<CommentsV2>> {
  const batchLimit = Math.min(100, Math.max(1, Math.trunc(options.limit ?? 25)));
  const url = new URL('/api/comments/tree', ARCTIC_SHIFT_BASE);
  url.searchParams.set('link_id', options.postId);
  url.searchParams.set('limit', String(batchLimit));

  const res = await fetchPublicJson<{ data?: unknown }>(url.href, options.deadline, {
    label: 'Reddit Arctic Shift 评论树',
    maxBytes: ARCTIC_SHIFT_MAX_BYTES,
    signal: options.signal,
    fetch: options.fetch,
  });
  if (!res.json || typeof res.json !== 'object' || !Array.isArray(res.json.data)) {
    throw new AppError('parse_failed', 'Arctic Shift 评论树响应缺少 data 数组');
  }
  const expectedParent = options.parent ? options.parent.id : options.postRef.id;
  const comments: CommentV2[] = [];
  collectMatchingComments(res.json.data, options.postRef, expectedParent, options.parent, comments);
  return {
    contractVersion: 2,
    operation: 'comments',
    content: options.postRef,
    comments,
    source: archiveSource(
      res.finalUrl,
      options.parent ? 'specified-parent replies (Arctic Shift public archive)' : 'root comments tree (Arctic Shift public archive)',
      res.collectedAt,
      options.fallbackReason ? [`主路径受阻后单次降级至公开存档：${options.fallbackReason}`] : [],
    ),
    hasMore: comments.length === 0 ? false : null,
    raw: {
      batchId: 'reddit-arctic-shift-comments-' + randomUUID(),
      provider: 'arctic-shift',
      sourceKind: 'reddit-arctic-shift-archive',
      requestedUrl: res.requestedUrl,
      finalUrl: res.finalUrl,
      status: res.status,
      collectedAt: res.collectedAt,
      postId: options.postRef.id,
      ...(options.parent ? { parentId: options.parent.id } : {}),
      count: comments.length,
    },
  };
}
