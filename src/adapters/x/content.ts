import type { Attachment, ContentV2 } from '../../core/contract-v2.js';

type RecordValue = Record<string, unknown>;
export interface XContentLimitation { code: string; path: string }
export type XContentResult =
  | { kind: 'content'; content: ContentV2; limitations: XContentLimitation[] }
  | { kind: 'unknown'; raw: unknown; limitations: XContentLimitation[] };
export interface XAttachmentResult { attachments: Attachment[]; limitations: XContentLimitation[] }
const record = (value: unknown): RecordValue => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : {};
const text = (value: unknown): string | undefined => typeof value === 'string' ? value : undefined;
const nonempty = (value: unknown): string | undefined => typeof value === 'string' && value.length > 0 ? value : undefined;
const issue = (limitations: XContentLimitation[], code: string, path: string): void => { limitations.push({ code, path }); };

/** No numeric coercion: even a safe number is not an observed native string ID. */
function nativeId(value: unknown, path: string, limitations: XContentLimitation[]): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string' && /^\d+$/.test(value)) return value;
  issue(limitations, typeof value === 'number' ? 'numeric_id_not_used' : 'invalid_id', path);
  return undefined;
}
function identity(tweet: RecordValue, path: string, limitations: XContentLimitation[]): string | undefined {
  const a = nativeId(tweet.rest_id, path + '.rest_id', limitations);
  const b = nativeId(record(tweet.legacy).id_str, path + '.legacy.id_str', limitations);
  if (a !== undefined && b !== undefined && a !== b) { issue(limitations, 'conflicting_ids', path); return undefined; }
  return a ?? b;
}
function unwrap(value: unknown): RecordValue {
  const node = record(value);
  return node.__typename === 'TweetWithVisibilityResults' ? record(node.tweet) : node;
}

/** Maps one native extended_entities.media array, retaining order, duplicates and all native variants in raw.
 * A video's media_url is a preview, NOT a default playback candidate. No candidate is selected.
 */
export function parseXAttachments(media: unknown): XAttachmentResult {
  const limitations: XContentLimitation[] = [];
  if (!Array.isArray(media)) {
    issue(limitations, media === undefined ? 'media_not_observed' : 'invalid_media_array', 'legacy.extended_entities.media');
    return { attachments: [], limitations };
  }
  const attachments = media.map((raw, i): Attachment => {
    const value = record(raw);
    const path = 'legacy.extended_entities.media[' + i + ']';
    if (value.type === 'photo') {
      const url = nonempty(value.media_url_https) ?? nonempty(value.media_url);
      if (!url) issue(limitations, 'image_url_not_observed', path);
      return { type: 'image', ...(url ? { url } : {}), raw };
    }
    if (value.type === 'video' || value.type === 'animated_gif') {
      if (!Array.isArray(record(value.video_info).variants)) issue(limitations, 'variants_not_observed', path + '.video_info.variants');
      // animated_gif stays distinguishable through native raw.type.
      return { type: 'video', raw };
    }
    issue(limitations, 'unknown_media', path);
    return { type: 'unknown', raw };
  });
  return { attachments, limitations };
}

/** Pure mapping of ONE native Tweet result (or observed visibility wrapper), not a timeline extractor.
 * Does not fetch, select a target, expand references, sort, deduplicate, or sanitize raw.
 * raw is exactly the caller's input object; public serializers must apply their secret policy separately.
 * Unknown is not evidence of deletion, login state, or an empty timeline.
 */
export function parseXTweet(input: unknown): XContentResult {
  const limitations: XContentLimitation[] = [];
  const tweet = unwrap(input);
  const legacy = record(tweet.legacy);
  if ((tweet.__typename !== undefined && tweet.__typename !== 'Tweet') ||
      (tweet.__typename === undefined && tweet.legacy === undefined)) {
    issue(limitations, 'unknown_node', '$');
    return { kind: 'unknown', raw: input, limitations };
  }
  const id = identity(tweet, '$', limitations);
  if (id === undefined) {
    issue(limitations, 'identity_unresolved', '$');
    return { kind: 'unknown', raw: input, limitations };
  }
  const note = record(record(record(tweet.note_tweet).note_tweet_results).result);
  const body = text(note.text) ?? text(legacy.full_text);
  if (tweet.note_tweet !== undefined && typeof note.text !== 'string') issue(limitations, 'note_text_not_observed', 'note_tweet.note_tweet_results.result.text');
  if (body === undefined) issue(limitations, 'text_not_observed', '$');
  if (typeof note.text !== 'string' && legacy.truncated === true) issue(limitations, 'legacy_text_truncated', 'legacy.full_text');
  const user = record(record(record(tweet.core).user_results).result);
  const core = record(user.core), oldUser = record(user.legacy);
  const name = nonempty(core.name) ?? nonempty(oldUser.name);
  const handle = nonempty(core.screen_name) ?? nonempty(oldUser.screen_name);
  const author = name ?? (handle ? '@' + handle : undefined);
  if (author === undefined) issue(limitations, 'author_not_observed', 'core.user_results.result');
  const publishedAt = nonempty(legacy.created_at);
  if (publishedAt === undefined) issue(limitations, 'published_at_not_observed', 'legacy.created_at');
  const parsedMedia = parseXAttachments(record(legacy.extended_entities).media);
  limitations.push(...parsedMedia.limitations);
  const owner = { platform: 'x', id };
  const attachments = parsedMedia.attachments.map((attachment, index): Attachment => {
    const media = record(attachment.raw);
    const path = 'legacy.extended_entities.media[' + index + ']';
    const native = nonempty(media.id_str);
    if (media.id_str !== undefined && native === undefined) issue(limitations, typeof media.id_str === 'number' ? 'numeric_id_not_used' : 'invalid_id', path + '.id_str');
    const key = nonempty(media.media_key);
    if (media.media_key !== undefined && key === undefined) issue(limitations, typeof media.media_key === 'number' ? 'numeric_id_not_used' : 'invalid_id', path + '.media_key');
    const attachmentId = native ?? key;
    if (attachmentId === undefined) {
      if (typeof media.id === 'number') issue(limitations, 'numeric_id_not_used', path + '.id');
      issue(limitations, 'media_identity_not_observed', path);
      return attachment;
    }
    return { ...attachment, ref: { content: owner, id: attachmentId } };
  });
  const types = new Set(attachments.map(a => a.type));
  const type = attachments.length === 0 ? (body === undefined ? 'unknown' : 'text') :
    types.size === 1 && types.has('image') ? 'image' : types.size === 1 && types.has('video') ? 'video' : 'unknown';
  if (types.size > 1) issue(limitations, 'mixed_attachment_content_type', 'legacy.extended_entities.media');
  const content: ContentV2 = { ref: { platform: 'x', id }, type, raw: input,
    ...(body !== undefined ? { text: body } : {}), ...(author !== undefined ? { author } : {}),
    ...(publishedAt !== undefined ? { publishedAt } : {}),
    ...(Array.isArray(record(legacy.extended_entities).media) ? { attachments } : {}) };
  const videos = attachments.filter(a => a.type === 'video');
  if (videos.length === 1) {
    const millis = record(record(videos[0]!.raw).video_info).duration_millis;
    if (typeof millis === 'number' && Number.isFinite(millis) && millis >= 0) content.video = { durationSec: millis / 1000 };
    else issue(limitations, 'duration_not_observed', 'legacy.extended_entities.media.video_info.duration_millis');
  } else if (videos.length > 1) issue(limitations, 'multiple_video_durations_in_raw', 'legacy.extended_entities.media');
  const relations: NonNullable<ContentV2['relations']> = [];
  const reply = nativeId(legacy.in_reply_to_status_id_str, 'legacy.in_reply_to_status_id_str', limitations);
  if (reply !== undefined) relations.push({ kind: 'reply_to', target: { platform: 'x', id: reply } });
  for (const [kind, field] of [['quote', 'quoted_status']] as const) {
    const declared = nativeId(legacy[field + '_id_str'], 'legacy.' + field + '_id_str', limitations);
    const nested = record(tweet[field + '_result']);
    const start = limitations.length;
    const embeddedNode = unwrap(nested.result);
    const knownEmbedded = embeddedNode.__typename === 'Tweet' || (embeddedNode.__typename === undefined && embeddedNode.legacy !== undefined);
    const embedded = knownEmbedded ? identity(embeddedNode, field + '_result.result', limitations) : undefined;
    if (nested.result !== undefined && !knownEmbedded) issue(limitations, 'unknown_relation_node', field + '_result.result');
    const conflict = limitations.slice(start).some(l => l.code === 'conflicting_ids');
    if (conflict || (declared !== undefined && embedded !== undefined && declared !== embedded)) {
      issue(limitations, 'conflicting_relation_ids', field); continue;
    }
    const target = declared ?? embedded;
    if (target !== undefined) relations.push({ kind, target: { platform: 'x', id: target } });
    else if (tweet[field + '_result'] !== undefined) issue(limitations, 'relation_target_not_observed', field);
  }
  if (tweet.retweeted_status_result !== undefined || legacy.retweeted_status_result !== undefined || legacy.retweeted_status_id_str !== undefined) {
    issue(limitations, 'repost_mapping_unverified', 'retweeted_status');
  }
  if (relations.length) content.relations = relations;
  return { kind: 'content', content, limitations };
}
