/**
 * F07A note mapping from an observed Rednote page state into contract v2.
 *
 * Evidence: one real page state captured 2026-11-05T14:37:39Z from
 * https://www.rednote.com/discovery/item/678cd148000000001802fab6
 * (note.type "normal", 16 images, interactInfo counts). No video note, no
 * comment batch and no search batch were observed, so this module maps only
 * fields that actually appeared in that payload and records the rest as
 * limitations. It performs no network access, no selection and no normalisation
 * beyond the contract shell.
 */
import type { Attachment, ContentRef, ContentV2, PositionV2 } from '../../core/contract-v2.js';
import type { MediaStats } from '../../core/types.js';
import { XHS_PLATFORM } from './refs.js';

export interface XhsLimitation { code: string; path: string; count?: number }
export interface XhsNoteError { code: 'invalid_argument' | 'parse_failed'; message: string }
export type XhsNoteResult =
  | { kind: 'content'; content: ContentV2; limitations: XhsLimitation[] }
  | { kind: 'unknown'; raw: unknown; limitations: XhsLimitation[] }
  | { kind: 'error'; error: XhsNoteError };

type Obj = Record<string, unknown>;
const record = (value: unknown): Obj => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Obj : {};
const str = (value: unknown): string | undefined => typeof value === 'string' && value.length > 0 ? value : undefined;
const issue = (limitations: XhsLimitation[], code: string, path: string, count?: number): void => {
  limitations.push(count === undefined ? { code, path } : { code, path, count });
};

/**
 * Remove observed access tokens before anything leaves the adapter. xsecToken is a
 * note/user share token that grants reading; it is not needed to express identity or
 * content and must not be copied into raw output, logs or cursors.
 */
export function redactAccessTokens(value: unknown, limitations: XhsLimitation[], path: string): unknown {
  let removed = 0;
  const visit = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(visit);
    if (node !== null && typeof node === 'object') {
      const out: Obj = {};
      for (const [key, item] of Object.entries(node as Obj)) {
        if (/^(?:xsec_?token|authorization|cookie|cookies|web_session|id_token|a1)$/i.test(key)) { removed++; continue; }
        Object.defineProperty(out, key, {value: visit(item), enumerable: true, configurable: true, writable: true});
      }
      return out;
    }
    if (typeof node === 'string') return node.replace(/([?&])xsec_token=[^&\s]*/gi, '$1xsec_token=<redacted>');
    return node;
  };
  const redacted = visit(value);
  if (removed > 0) issue(limitations, 'access_token_redacted', path, removed);
  return redacted;
}

const VIDEO_CODEC_FIELDS = ['h264', 'h265', 'h266', 'av1'] as const;

/**
 * Map the observed native video candidate list. Evidence: 2026-11-06 page state of a
 * feed-opened video note, note.video.media.stream.{h264,h265,h266,av1}[] with
 * masterUrl, backupUrls, width/height, avgBitrate, videoCodec and duration in ms.
 * Native per-stream identity was not observed, so no attachment ref is invented.
 */
function mapVideoStreams(video: Obj, limitations: XhsLimitation[]): Attachment[] {
  const media = record(video.media);
  const stream = record(media.stream);
  const attachments: Attachment[] = [];
  for (const codec of VIDEO_CODEC_FIELDS) {
    const list = stream[codec];
    if (list === undefined) continue;
    if (!Array.isArray(list)) { issue(limitations, 'video_stream_not_a_list', 'note.video.media.stream.' + codec); continue; }
    for (const [index, raw] of list.entries()) {
      const entry = record(raw);
      const path = 'note.video.media.stream.' + codec + '[' + index + ']';
      const url = str(entry.masterUrl);
      if (!url) { issue(limitations, 'video_url_not_observed', path + '.masterUrl'); continue; }
      const format = str(entry.format);
      attachments.push({ type: 'video', url, ...(format === 'mp4' ? { mime: 'video/mp4' } : {}), raw: entry });
    }
  }
  if (attachments.length > 0) issue(limitations, 'video_stream_identity_not_observed', 'note.video.media.stream');
  return attachments;
}

function videoDurationSec(video: Obj): number | undefined {
  const mediaVideo = record(record(video.media).video);
  const seconds = mediaVideo.duration;
  return typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0 ? seconds : undefined;
}


/** Observed interactInfo values are decimal strings; anything else stays unmapped. */
function count(value: unknown, path: string, limitations: XhsLimitation[]): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value;
  if (typeof value === 'string' && /^[0-9]{1,15}$/.test(value)) {
    const parsed = Number(value);
    if (Number.isSafeInteger(parsed)) return parsed;
  }
  issue(limitations, 'count_not_numeric', path);
  return undefined;
}

/** Image URLs are observations of the same list; no rewrite, resizing or host substitution. */
function imageUrl(image: Obj): string | undefined {
  const direct = str(image.urlDefault);
  if (direct) return direct;
  const info = Array.isArray(image.infoList) ? image.infoList : [];
  for (const item of info) {
    const entry = record(item);
    if (entry.imageScene === 'WB_DFT') {
      const url = str(entry.url);
      if (url) return url;
    }
  }
  for (const item of info) {
    const url = str(record(item).url);
    if (url) return url;
  }
  return str(image.urlPre);
}

function mapImages(list: unknown, owner: ContentRef, limitations: XhsLimitation[]): Attachment[] {
  if (!Array.isArray(list)) { issue(limitations, 'image_list_not_observed', 'note.imageList'); return []; }
  return list.map((raw, index): Attachment => {
    const image = record(raw);
    const path = 'note.imageList[' + index + ']';
    const url = imageUrl(image);
    if (!url) issue(limitations, 'image_url_not_observed', path);
    const fileId = str(image.fileId);
    if (!fileId) issue(limitations, 'image_identity_not_observed', path + '.fileId');
    const attachment: Attachment = { type: 'image', raw, ...(url ? { url } : {}) };
    if (fileId) attachment.ref = { content: owner, id: fileId };
    return attachment;
  });
}

/**
 * Map exactly one requested note from a page state.
 * Absence of the note in the acquired state is reported as `unknown`, never as
 * deletion, login loss or an empty page.
 */
export function parseNoteDetail(state: unknown, noteId: string): XhsNoteResult {
  if (typeof noteId !== 'string' || !/^[0-9a-f]{24}$/.test(noteId)) return { kind: 'error', error: { code: 'invalid_argument', message: '需要 24 位十六进制笔记 ID' } };
  const limitations: XhsLimitation[] = [];
  const root = record(state);
  const noteRoot = record(root.note);
  const map = record(noteRoot.noteDetailMap !== undefined ? noteRoot.noteDetailMap : root.noteDetailMap);
  if (Object.keys(map).length === 0) { issue(limitations, 'note_detail_map_not_observed', 'note.noteDetailMap'); return { kind: 'unknown', raw: redactAccessTokens(state, limitations, 'state'), limitations }; }
  const entry = record(map[noteId]);
  if (Object.keys(entry).length === 0) { issue(limitations, 'note_not_in_acquired_state', 'note.noteDetailMap.' + noteId); return { kind: 'unknown', raw: Object.keys(map), limitations }; }
  const note = record(entry.note);
  if (Object.keys(note).length === 0) { issue(limitations, 'note_body_not_observed', 'note.noteDetailMap.' + noteId + '.note'); return { kind: 'unknown', raw: redactAccessTokens(entry, limitations, 'note.noteDetailMap.' + noteId), limitations }; }
  const nativeId = str(note.noteId);
  if (nativeId !== noteId) { issue(limitations, nativeId === undefined ? 'note_id_not_observed' : 'note_id_conflict', 'note.noteDetailMap.' + noteId + '.note.noteId'); return { kind: 'unknown', raw: redactAccessTokens(entry, limitations, 'note.noteDetailMap.' + noteId), limitations }; }

  const owner: ContentRef = { platform: XHS_PLATFORM, id: noteId };
  const user = record(note.user);
  const author = str(user.nickname);
  if (!author) issue(limitations, 'author_not_observed', 'note.user.nickname');
  const title = str(note.title);
  if (!title) issue(limitations, 'title_not_observed', 'note.title');
  const text = str(note.desc);
  if (!text) issue(limitations, 'text_not_observed', 'note.desc');

  const rawTime = note.time;
  let publishedAt: string | undefined;
  if (typeof rawTime === 'number' && Number.isFinite(rawTime) && rawTime > 0) {
    const date = new Date(rawTime);
    if (!Number.isNaN(date.getTime())) publishedAt = date.toISOString();
    else issue(limitations, 'published_at_invalid', 'note.time');
  } else if (rawTime !== undefined && rawTime !== null) issue(limitations, 'published_at_invalid', 'note.time');
  else issue(limitations, 'published_at_not_observed', 'note.time');

  const interact = record(note.interactInfo);
  const stats: MediaStats = {};
  const like = count(interact.likedCount, 'note.interactInfo.likedCount', limitations);
  const collect = count(interact.collectedCount, 'note.interactInfo.collectedCount', limitations);
  const comment = count(interact.commentCount, 'note.interactInfo.commentCount', limitations);
  const share = count(interact.shareCount, 'note.interactInfo.shareCount', limitations);
  if (like !== undefined) stats.like = like;
  if (collect !== undefined) stats.favorite = collect;
  if (comment !== undefined) stats.reply = comment;
  if (share !== undefined) stats.share = share;

  const nativeType = str(note.type);
  const images = mapImages(note.imageList, owner, limitations);
  const hasVideo = note.video !== undefined && note.video !== null;
  const videoAttachments = hasVideo ? mapVideoStreams(record(note.video), limitations) : [];
  const videoDuration = hasVideo ? videoDurationSec(record(note.video)) : undefined;
  let type: ContentV2['type'];
  if (nativeType === 'video' || hasVideo) {
    type = 'video';
    if (videoAttachments.length === 0) issue(limitations, 'video_candidates_not_observed', 'note.video');
  } else if (images.length > 0) type = 'image';
  else if (nativeType === 'normal') { type = 'unknown'; issue(limitations, 'no_attachments_observed', 'note.imageList'); }
  else { type = 'unknown'; issue(limitations, nativeType === undefined ? 'note_type_not_observed' : 'note_type_unmapped', 'note.type'); }
  if (nativeType !== undefined && nativeType !== 'normal' && nativeType !== 'video') issue(limitations, 'note_type_unmapped', 'note.type');

  const attachments = [...images, ...videoAttachments];
  const coverUrl = images.find(item => item.type === 'image' && item.url)?.url;
  const content: ContentV2 = {
    ref: owner,
    type,
    ...(title !== undefined ? { title } : {}),
    ...(text !== undefined ? { text } : {}),
    ...(author !== undefined ? { author } : {}),
    ...(publishedAt !== undefined ? { publishedAt } : {}),
    ...(coverUrl !== undefined ? { coverUrl } : {}),
    ...(Object.keys(stats).length > 0 ? { stats } : {}),
    ...(videoDuration !== undefined ? { video: { durationSec: videoDuration } } : {}),
    ...(attachments.length > 0 ? { attachments } : {}),
    raw: redactAccessTokens(note, limitations, 'note'),
  };
  return { kind: 'content', content, limitations };
}
/** Observed home-feed batch facts; not a claim of a general list contract. */
export interface XhsFeedBatch {
  positions: PositionV2[];
  metadata: {
    surface: string;
    channel?: string;
    query?: unknown;
    nativeBatchSize: number;
    noteCount: number;
    otherCount: number;
    validIds?: unknown;
    ssrRequestStatus?: unknown;
    isFirstSuccessFetched?: unknown;
  };
  limitations: XhsLimitation[];
}
export type XhsFeedResult =
  | { kind: 'page'; page: XhsFeedBatch }
  | { kind: 'unknown'; raw: unknown; limitations: XhsLimitation[] }
  | { kind: 'error'; error: XhsNoteError };

const NOTE_ID_SHAPE = /^[0-9a-f]{24}$/;

/**
 * Map one observed home feed (surface home/recommend) into contract v2 positions.
 * Evidence: 2026-11-06 anonymous browser page state, feed.feeds with 35 entries,
 * feed.query.category "homefeed_recommend". No native continuation was verified,
 * so the caller must keep hasMore unknown and must not invent a cursor.
 */
export function parseFeedPage(state: unknown, surface = 'home/recommend'): XhsFeedResult {
  const limitations: XhsLimitation[] = [];
  const root = record(state);
  const feed = record(root.feed !== undefined ? root.feed : root);
  const feeds = feed.feeds;
  if (!Array.isArray(feeds)) { issue(limitations, 'feed_not_observed', 'feed.feeds'); return { kind: 'unknown', raw: Object.keys(feed), limitations }; }
  const positions: PositionV2[] = [];
  let noteCount = 0;
  let otherCount = 0;
  for (const [index, rawItem] of feeds.entries()) {
    const path = 'feed.feeds[' + index + ']';
    const item = record(rawItem);
    const redacted = redactAccessTokens(rawItem, limitations, path);
    const id = str(item.id);
    const card = record(item.noteCard);
    if (item.modelType !== 'note' || Object.keys(card).length === 0 || id === undefined || !NOTE_ID_SHAPE.test(id)) {
      otherCount++;
      issue(limitations, 'non_note_position_preserved', path);
      positions.push({ kind: 'other', raw: redacted });
      continue;
    }
    noteCount++;
    const owner: ContentRef = { platform: XHS_PLATFORM, id };
    const user = record(card.user);
    const nativeType = str(card.type);
    let type: ContentV2['type'];
    if (nativeType === 'video') type = 'video';
    else if (nativeType === 'normal') type = 'image';
    else { type = 'unknown'; issue(limitations, nativeType === undefined ? 'note_type_not_observed' : 'note_type_unmapped', path + '.noteCard.type'); }
    const title = str(card.displayTitle);
    const author = str(user.nickname) ?? str(user.nickName);
    const cover = record(card.cover);
    const coverUrl = str(cover.urlDefault) ?? str(cover.urlPre);
    const interact = record(card.interactInfo);
    const like = count(interact.likedCount, path + '.noteCard.interactInfo.likedCount', limitations);
    const videoCapa = record(record(card.video).capa);
    const duration = typeof videoCapa.duration === 'number' && Number.isFinite(videoCapa.duration) && videoCapa.duration > 0 ? videoCapa.duration : undefined;
    const content: ContentV2 = {
      ref: owner,
      type,
      url: 'https://www.rednote.com/explore/' + id,
      ...(title !== undefined ? { title } : {}),
      ...(author !== undefined ? { author } : {}),
      ...(coverUrl !== undefined ? { coverUrl } : {}),
      ...(like !== undefined ? { stats: { like } } : {}),
      ...(duration !== undefined ? { video: { durationSec: duration } } : {}),
      raw: redacted,
    };
    positions.push({ kind: 'content', item: content });
  }
  const page: XhsFeedBatch = {
    positions,
    metadata: {
      surface,
      ...(str(feed.currentChannel) !== undefined ? { channel: str(feed.currentChannel) } : {}),
      ...(feed.query !== undefined ? { query: feed.query } : {}),
      nativeBatchSize: feeds.length,
      noteCount,
      otherCount,
      ...(feed.validIds !== undefined ? { validIds: feed.validIds } : {}),
      ...(feed.ssrRequestStatus !== undefined ? { ssrRequestStatus: feed.ssrRequestStatus } : {}),
      ...(feed.isFirstSuccessFetched !== undefined ? { isFirstSuccessFetched: feed.isFirstSuccessFetched } : {}),
    },
    limitations,
  };
  return { kind: 'page', page };
}
