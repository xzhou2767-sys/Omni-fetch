import type { Attachment, CommentRef, CommentV2, ContentRef, ContentType, ContentV2, PositionV2, SourceV2 } from '../../core/contract-v2.js';
import type { MediaStats } from '../../core/types.js';
import { AppError } from '../../core/errors.js';
import { redactDouyin } from './redaction.js';
import { douyinContentUrl, normalizeDouyinRef, DOUYIN_AWEME_ID } from './refs.js';
import { douyinImageMotion, douyinMotionRaw } from './live-photo.js';

type Native = Record<string, unknown>;
const rec = (value: unknown): Native => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Native : {};
const str = (value: unknown): string | undefined => typeof value === 'string' ? value : undefined;
const nonempty = (value: unknown): string | undefined => typeof value === 'string' && value.length > 0 ? value : undefined;
const arr = (value: unknown): unknown[] | undefined => Array.isArray(value) ? value : undefined;
const num = (value: unknown): number | undefined => typeof value === 'number' && Number.isFinite(value) ? value : undefined;
const issue = (limitations: string[], code: string, path: string): void => { limitations.push(code + ':' + path); };

/** Native attachment identity remains optional; a list index is never used as one. */
function firstUrl(value: unknown): string | undefined {
  const list = arr(value);
  if (!list) return undefined;
  for (const item of list) {
    const text = nonempty(item); if (text === undefined) continue;
    try { const url = new URL(text); if (['https:', 'http:'].includes(url.protocol) && !url.username && !url.password) return text; } catch { /* invalid native candidate stays in raw */ }
  }
  return undefined;
}

function publishedAt(seconds: unknown, limitations: string[]): string | undefined {
  const value = num(seconds);
  if (value === undefined || !Number.isInteger(value) || value <= 0) { issue(limitations, 'published_at_not_observed', 'create_time'); return undefined; }
  const date = new Date(value * 1000);
  if (!Number.isFinite(date.getTime())) { issue(limitations, 'published_at_invalid', 'create_time'); return undefined; }
  return date.toISOString();
}

function statsOf(aweme: Native): MediaStats | undefined {
  const native = rec(aweme.statistics);
  const result: MediaStats = {};
  const mapping: Array<[keyof MediaStats, string]> = [['play', 'play_count'], ['like', 'digg_count'], ['favorite', 'collect_count'], ['share', 'share_count'], ['reply', 'comment_count']];
  for (const [key, field] of mapping) {
    const value = num(native[field]);
    if (value !== undefined && value >= 0) result[key] = value;
  }
  return Object.keys(result).length ? result : undefined;
}

function coverOf(aweme: Native): string | undefined {
  const video = rec(aweme.video);
  for (const field of ['cover', 'origin_cover', 'dynamic_cover']) {
    const url = firstUrl(rec(video[field]).url_list);
    if (url) return url;
  }
  const images = arr(aweme.images);
  return images && images.length ? firstUrl(rec(images[0]).url_list) : undefined;
}

export interface DouyinAttachmentResult { attachments: Attachment[]; limitations: string[] }

/** Maps the native attachment inventory. It never chooses a playback variant or a "best" stream. */
export function parseDouyinAttachments(aweme: Native, owner: ContentRef): DouyinAttachmentResult {
  const limitations: string[] = [];
  const images = arr(aweme.images);
  if (images && images.length > 0) {
    const attachments = images.flatMap((item, index): Attachment[] => {
      const image = rec(item);
      const path = 'images[' + index + ']';
      const url = firstUrl(image.url_list);
      if (!url) issue(limitations, 'image_url_not_observed', path + '.url_list');
      const id = nonempty(image.uri) ?? nonempty(image.url_key);
      if (id === undefined) issue(limitations, 'attachment_identity_not_observed', path + '.uri');
      const imageAttachment: Attachment = { type: 'image', ...(url ? { url } : {}), ...(id !== undefined ? { ref: { content: owner, id } } : {}), raw: item };
      const motion = douyinImageMotion(aweme, image, index, owner, limitations);
      return motion ? [imageAttachment, { type: 'video', ref: { content: owner, id: motion.id }, raw: douyinMotionRaw(motion, motion.video) }] : [imageAttachment];
    });
    return { attachments, limitations };
  }
  const video = rec(aweme.video);
  if (Object.keys(video).length > 0) {
    const play = firstUrl(rec(video.play_addr).url_list);
    if (!play) issue(limitations, 'video_playback_address_not_observed', 'video.play_addr.url_list');
    const id = nonempty(rec(video.play_addr).uri);
    if (id === undefined) issue(limitations, 'attachment_identity_not_observed', 'video.play_addr.uri');
    return { attachments: [{ type: 'video', ...(id !== undefined ? { ref: { content: owner, id } } : {}), raw: aweme.video }], limitations };
  }
  return { attachments: [], limitations };
}

function contentType(aweme: Native, attachments: Attachment[], limitations: string[]): ContentType {
  const images = arr(aweme.images);
  const video = rec(aweme.video);
  if (images && images.length > 0) return 'image';
  if (Object.keys(video).length > 0) return 'video';
  if (typeof aweme.desc === 'string') return 'text';
  issue(limitations, 'unknown_aweme_type', 'video|images|desc');
  return 'unknown';
}

export type DouyinContentResult =
  | { kind: 'content'; content: ContentV2; limitations: string[] }
  | { kind: 'other'; raw: unknown; limitations: string[] };

/** Pure mapping of one native aweme object. No fetch, ordering, deduplication or selection. */
export function parseDouyinAweme(input: unknown): DouyinContentResult {
  const limitations: string[] = [];
  const aweme = rec(input);
  const rawId = aweme.aweme_id;
  if (typeof rawId !== 'string' || !/^[0-9]{15,25}$/.test(rawId)) {
    issue(limitations, typeof rawId === 'number' ? 'numeric_id_not_used' : 'invalid_aweme_id', 'aweme_id');
    return { kind: 'other', raw: input, limitations };
  }
  const owner: ContentRef = { platform: 'douyin', id: rawId };
  const author = nonempty(rec(aweme.author).nickname);
  if (author === undefined) issue(limitations, 'author_not_observed', 'author.nickname');
  const published = publishedAt(aweme.create_time, limitations);
  const cover = coverOf(aweme);
  if (cover === undefined) issue(limitations, 'cover_not_observed', 'video.cover.url_list');
  const attachmentsResult = parseDouyinAttachments(aweme, owner);
  limitations.push(...attachmentsResult.limitations);
  const type = contentType(aweme, attachmentsResult.attachments, limitations);
  const stats = statsOf(aweme);
  const durationMs = num(rec(aweme.video).duration);
  let durationSec: number | undefined;
  if (type === 'video') {
    if (durationMs === undefined || durationMs < 0) issue(limitations, 'duration_not_observed', 'video.duration');
    else durationSec = Math.round(durationMs) / 1000;
  }
  const desc = typeof aweme.desc === 'string' ? aweme.desc : undefined;
  if (desc === undefined) issue(limitations, 'desc_not_observed', 'desc');
  const content: ContentV2 = {
    ref: owner,
    type,
    url: type === 'image' && aweme.aweme_type === 68 ? 'https://www.douyin.com/note/' + owner.id : douyinContentUrl(owner),
    ...(desc !== undefined ? { text: desc } : {}),
    ...(author !== undefined ? { author } : {}),
    ...(published !== undefined ? { publishedAt: published } : {}),
    ...(cover !== undefined ? { coverUrl: cover } : {}),
    ...(stats !== undefined ? { stats } : {}),
    ...(durationSec !== undefined ? { video: { durationSec } } : {}),
    ...(attachmentsResult.attachments.length ? { attachments: attachmentsResult.attachments } : {}),
    raw: input,
  };
  return { kind: 'content', content, limitations };
}

export interface DouyinFeedPage {
  positions: PositionV2[];
  nativeHasMore: boolean | null;
  maxCursor: number | null;
  minCursor: number | null;
  statusCode: number;
  mappingLimitations: string[];
}

/** The page's native module/feed response. Order and non-content positions are preserved. */
export function parseDouyinFeed(input: unknown): DouyinFeedPage {
  const page = rec(input);
  const statusCode = num(page.status_code);
  if (statusCode !== 0) throw new AppError('parse_failed', '抖音首页列表响应 status_code 非 0，未取得业务列表');
  const items = arr(page.aweme_list);
  if (!items) throw new AppError('parse_failed', '抖音首页列表响应缺少 aweme_list');
  const positions: PositionV2[] = [];
  const mappingLimitations: string[] = [];
  for (const item of items) {
    const mapped = parseDouyinAweme(item);
    if (mapped.kind === 'content') positions.push({ kind: 'content', item: mapped.content });
    else positions.push({ kind: 'other', raw: item });
    mappingLimitations.push(...mapped.limitations);
  }
  const nativeHasMore = page.has_more === 1 ? true : page.has_more === 0 ? false : null;
  return {
    positions,
    nativeHasMore,
    maxCursor: num(page.max_cursor) ?? null,
    minCursor: num(page.min_cursor) ?? null,
    statusCode,
    mappingLimitations,
  };
}

/** Observed authorized UI batches only; this mapping does not enable production search. */
export function parseDouyinSearch(input: unknown): { positions: PositionV2[]; nativeHasMore: boolean | null; responseCursor: number | null; mappingLimitations: string[] } {
  const page = rec(input);
  if (page.status_code !== 0 || !Array.isArray(page.data)) throw new AppError('parse_failed', '抖音搜索未取得可核对的原生 data 批次');
  const mappingLimitations: string[] = [];
  const positions: PositionV2[] = page.data.map(item => {
    const node = rec(item);
    if (node.type !== 1 || !node.aweme_info) return { kind: 'other', raw: item };
    const mapped = parseDouyinAweme(node.aweme_info);mappingLimitations.push(...mapped.limitations);
    return mapped.kind === 'content' ? { kind: 'content', item: mapped.content } : { kind: 'other', raw: item };
  });
  return { positions, nativeHasMore: page.has_more === 1 ? true : page.has_more === 0 ? false : null, responseCursor: num(page.cursor) ?? null, mappingLimitations };
}

export interface DouyinDetailResult { content: ContentV2; limitations: string[]; native: Native }

/** The page's own aweme/detail response must correspond to the requested native ID. */
export function parseDouyinDetail(input: unknown, target: ContentRef): DouyinDetailResult {
  target = normalizeDouyinRef(target);
  const page = rec(input);
  const statusCode = num(page.status_code);
  if (statusCode !== 0) throw new AppError('parse_failed', '抖音作品详情响应 status_code 非 0，未取得业务详情');
  const native = rec(page.aweme_detail);
  if (Object.keys(native).length === 0) throw new AppError('parse_failed', '抖音作品详情响应缺少 aweme_detail');
  const mapped = parseDouyinAweme(native);
  if (mapped.kind !== 'content') throw new AppError('parse_failed', '抖音作品详情缺少可核对的 aweme_id');
  if (mapped.content.ref.id !== target.id) throw new AppError('parse_failed', '抖音作品详情与请求的作品 ID 不一致');
  return { content: mapped.content, limitations: mapped.limitations, native };
}

export interface DouyinCommentPage {
  comments: CommentV2[];
  nativeHasMore: boolean | null;
  responseCursor: number | null;
  total: number | null;
  mappingLimitations: string[];
}

function commentAttachments(comment: Native): Attachment[] | undefined {
  const images = arr(comment.image_list);
  if (!images || images.length === 0) return undefined;
  return images.map((item): Attachment => {
    const url = firstUrl(rec(item).url_list);
    return { type: 'image', ...(url ? { url } : {}), raw: item };
  });
}

/** One native top-level comment batch. Reply nodes remain in each comment's raw. */
export function parseDouyinComments(input: unknown, root: ContentRef): DouyinCommentPage {
  root = normalizeDouyinRef(root);
  const page = rec(input);
  const statusCode = num(page.status_code);
  if (statusCode !== 0) throw new AppError('parse_failed', '抖音评论响应 status_code 非 0，未取得业务评论');
  const list = arr(page.comments);
  if (!list) throw new AppError('parse_failed', '抖音评论响应缺少 comments');
  const limitations: string[] = [];
  const comments = list.map((item, index): CommentV2 => {
    const comment = rec(item);
    const id = str(comment.cid);
    if (id === undefined || !DOUYIN_AWEME_ID.test(id)) throw new AppError('parse_failed', '抖音评论第 ' + index + ' 条缺少原生字符串 cid');
    if (comment.aweme_id !== root.id) throw new AppError('parse_failed', '抖音评论与请求的所属作品不一致');
    if (comment.reply_id !== '0') throw new AppError('parse_failed', '顶层评论响应包含无法确证的父关系');
    const ref: CommentRef = { platform: 'douyin', id, content: root };
    const author = nonempty(rec(comment.user).nickname);
    const published = publishedAt(comment.create_time, limitations);
    const text = typeof comment.text === 'string' ? comment.text : undefined;
    const attachments = commentAttachments(comment);
    if (attachments) for (const attachment of attachments) if (!attachment.url) limitations.push('comment_image_url_not_observed:' + id);
    return {
      ref,
      ...(text !== undefined ? { text } : {}),
      ...(author !== undefined ? { author } : {}),
      ...(published !== undefined ? { publishedAt: published } : {}),
      ...(attachments !== undefined ? { attachments } : {}),
      raw: item,
    };
  });
  return {
    comments,
    nativeHasMore: page.has_more === 1 ? true : page.has_more === 0 ? false : null,
    responseCursor: num(page.cursor) ?? null,
    total: num(page.total) ?? null,
    mappingLimitations: limitations,
  };
}

export interface DouyinMediaResult { attachments: Attachment[]; limitations: string[] }

/** Explicit media candidates from one native detail object. No best-pick and no download. */
export function parseDouyinMedia(native: unknown, ref: ContentRef): DouyinMediaResult {
  ref = normalizeDouyinRef(ref);
  const aweme = rec(native);
  if (aweme.aweme_id !== ref.id) throw new AppError('parse_failed', '媒体原料与所属抖音作品不一致');
  const limitations: string[] = [];
  const images = arr(aweme.images);
  if (images && images.length > 0) {
    const mapped = parseDouyinAttachments(aweme, ref);
    const attachments: Attachment[] = [];
    let inventoryIndex = 0;
    for (let index = 0; index < images.length; index += 1) {
      // Keep the existing still-image projection, then this same slot's native
      // motion renditions. A top-level music/slideshow player is not a slot.
      attachments.push(mapped.attachments[inventoryIndex++]!);
      const motion = douyinImageMotion(aweme, rec(images[index]), index, ref, []);
      if (!motion) continue;
      inventoryIndex += 1;
      const main = rec(motion.video.play_addr), mainUrl = firstUrl(main.url_list);
      if (mainUrl) attachments.push({ type: 'video', url: mainUrl, ref: { content: ref, id: motion.id }, raw: douyinMotionRaw(motion, main, motion.nativePath + '.play_addr') });
      else issue(mapped.limitations, 'video_candidate_url_not_observed', motion.nativePath + '.play_addr.url_list');
      const bitRates = arr(motion.video.bit_rate) ?? [];
      for (let rate = 0; rate < bitRates.length; rate += 1) {
        const entry = rec(bitRates[rate]), url = firstUrl(rec(entry.play_addr).url_list);
        const path = motion.nativePath + '.bit_rate[' + rate + ']';
        if (!url) { issue(mapped.limitations, 'video_candidate_url_not_observed', path + '.play_addr.url_list'); continue; }
        if (rec(entry.play_addr).uri !== motion.id) { issue(mapped.limitations, 'video_candidate_identity_not_observed', path); continue; }
        attachments.push({ type: 'video', url, ref: { content: ref, id: motion.id }, raw: douyinMotionRaw(motion, entry, path) });
      }
    }
    return { attachments, limitations: mapped.limitations };
  }
  const video = rec(aweme.video);
  const bitRates = arr(video.bit_rate);
  const candidates: Attachment[] = [];
  const mainPlay = rec(video.play_addr);
  const mainUrl = firstUrl(mainPlay.url_list);
  if (mainUrl) {
    const id = nonempty(mainPlay.url_key) ?? nonempty(mainPlay.uri);
    candidates.push({ type: 'video', url: mainUrl, ...(id !== undefined ? { ref: { content: ref, id } } : {}), raw: mainPlay });
  }
  if (bitRates && bitRates.length > 0) {
    for (let index = 0; index < bitRates.length; index += 1) {
      const entry = rec(bitRates[index]);
      const play = rec(entry.play_addr);
      const url = firstUrl(play.url_list);
      if (!url) { issue(limitations, 'video_candidate_url_not_observed', 'video.bit_rate[' + index + '].play_addr.url_list'); continue; }
      const id = nonempty(play.url_key) ?? nonempty(play.uri) ?? nonempty(entry.gear_name);
      const format = nonempty(entry.format);
      candidates.push({
        type: 'video',
        url,
        ...(format !== undefined ? { mime: format === 'mp4' ? 'video/mp4' : 'video/' + format } : {}),
        ...(id !== undefined ? { ref: { content: ref, id } } : {}),
        raw: entry,
      });
    }
  }
  if (candidates.length === 0) throw new AppError('unsupported', '该抖音作品未观察到可解析的媒体候选；详情仍可独立读取');
  return { attachments: candidates, limitations };
}

/** Build the public source envelope. Endpoint paths stay out of capabilities; they are evidence here. */
export function douyinSource(input: { pageUrl: string; entry: string; collectedAt: string; limitations?: string[] }): SourceV2 {
  return {
    method: 'xhr',
    pageUrl: redactDouyin(input.pageUrl),
    tab: input.entry,
    collectedAt: input.collectedAt,
    limitations: ['页面自身 XHR/fetch 响应；DOM 可能未渲染或仅渲染前缀，未按 DOM 修剪原料', ...(input.limitations ?? [])],
  };
}
