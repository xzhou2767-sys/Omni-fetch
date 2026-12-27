import type { Attachment, CommentRef, CommentV2, ContentRef, ContentV2 } from '../../core/contract-v2.js';
import { AppError } from '../../core/errors.js';
import { array, get, object, text, type Json, type PlayerFacts } from './extract.js';
import { videoUrl, type YouTubeVideoRef } from './refs.js';

export interface MappedContent { item: ContentV2; limitations: string[] }
const absolute = (url: string | undefined): string | undefined => {
  if (!url) return undefined;
  if (url.startsWith('//')) return 'https:' + url;
  if (/^https:\/\//.test(url)) return url;
  return undefined;
};
const firstText = (value: unknown): string | undefined => {
  const record = object(value);
  const runs = array(record?.runs);
  if (runs.length) {
    const joined = runs.map(run => text(get(run, 'text')) ?? '').join('');
    if (joined) return joined;
  }
  return text(record?.simpleText);
};
const cover = (node: Json | undefined): string | undefined => {
  const list = array(get(node, 'thumbnail.thumbnails'));
  const last = object(list[list.length - 1]);
  return absolute(text(last?.url));
};
/** Mechanical conversion of an observed "H:MM:SS"/"M:SS" duration label; never guesses a missing value. */
export function durationSeconds(label: string | undefined): number | undefined {
  if (!label || !/^\d{1,3}(?::\d{2}){1,2}$/.test(label)) return undefined;
  const parts = label.split(':').map(Number);
  if (parts.some(part => !Number.isFinite(part))) return undefined;
  return parts.reduce((total, part) => total * 60 + part, 0);
}
/** Observed count labels are kept in raw; only an unambiguous integer is mirrored into stats. */
export function countValue(label: string | undefined): number | undefined {
  if (!label) return undefined;
  const match = /^([\d,]{1,15})\s+(?:views|view)$/.exec(label);
  if (!match) return undefined;
  const value = Number(match[1]!.replace(/,/g, ''));
  return Number.isSafeInteger(value) ? value : undefined;
}

export function videoFromRenderer(node: Json): MappedContent {
  const limitations: string[] = [];
  const id = text(node.videoId);
  if (!id || !/^[A-Za-z0-9_-]{11}$/.test(id)) throw new AppError('parse_failed', 'YouTube 搜索视频条目缺少有效 videoId');
  const title = firstText(node.title);
  const author = firstText(node.ownerText) ?? firstText(node.longBylineText) ?? firstText(node.shortBylineText);
  const publishedText = text(get(node, 'publishedTimeText.simpleText'));
  const lengthLabel = text(get(node, 'lengthText.simpleText'));
  const viewLabel = text(get(node, 'viewCountText.simpleText'));
  if (publishedText) limitations.push('平台仅提供相对发布时间文本（raw），未据此推断绝对时间');
  if (viewLabel && countValue(viewLabel) === undefined) limitations.push('观看数标签不是可解析整数（raw 保留原文）');
  const duration = durationSeconds(lengthLabel);
  if (lengthLabel && duration === undefined) limitations.push('时长标签无法机械解析（raw 保留原文）');
  const item: ContentV2 = {
    ref: { platform: 'youtube', id },
    type: 'video',
    url: videoUrl(id),
    ...(title ? { title } : {}),
    ...(author ? { author } : {}),
    ...(absolute(cover(node)) ? { coverUrl: absolute(cover(node))! } : {}),
    ...(duration !== undefined ? { video: { durationSec: duration } } : {}),
    ...(countValue(viewLabel) !== undefined ? { stats: { play: countValue(viewLabel)! } } : {}),
    raw: node,
  };
  return { item, limitations };
}

export function channelFromRenderer(node: Json): MappedContent {
  const id = text(node.channelId);
  if (!id) throw new AppError('parse_failed', 'YouTube 频道结果缺少 channelId');
  const title = firstText(node.title);
  return {
    item: {
      ref: { platform: 'youtube', id },
      type: 'unknown',
      url: 'https://www.youtube.com/channel/' + id,
      ...(title ? { title } : {}),
      raw: node,
    },
    limitations: ['频道搜索结果以 type unknown 表达，原生类型保留在 raw.channelRenderer', 'subscriberCountText/videoCountText 的字段标签与内容在 2026-11-06 观察中不一致，未映射为语义统计字段'],
  };
}

export function playlistFromRenderer(node: Json): MappedContent {
  const id = text(node.playlistId);
  if (!id) throw new AppError('parse_failed', 'YouTube 播放列表结果缺少 playlistId');
  const title = firstText(node.title);
  return {
    item: {
      ref: { platform: 'youtube', id },
      type: 'unknown',
      url: 'https://www.youtube.com/playlist?list=' + id,
      ...(title ? { title } : {}),
      raw: node,
    },
    limitations: ['播放列表搜索结果以 type unknown 表达，原生类型保留在 raw.playlistRenderer', '本次未交付播放列表详情或条目读取'],
  };
}

/** /videos tab lockup (LOCKUP_CONTENT_TYPE_VIDEO); distinct from the legacy videoRenderer shape. */
export function videoFromLockup(node: Json): MappedContent {
  const limitations: string[] = [];
  if (node.contentType !== 'LOCKUP_CONTENT_TYPE_VIDEO') throw new AppError('parse_failed', 'YouTube 频道列表条目类型不是视频');
  const id = text(node.contentId);
  if (!id) throw new AppError('parse_failed', 'YouTube 频道列表条目缺少 contentId');
  const metadata = object(get(node, 'metadata.lockupMetadataViewModel'));
  const title = text(get(metadata, 'title.content'));
  const rows = array(get(metadata, 'metadata.contentMetadataViewModel.metadataRows'));
  const labels = rows.flatMap(row => array(object(row)?.metadataParts).map(part => text(get(part, 'text.content')))).filter((value): value is string => !!value);
  const durationLabel = array(get(node, 'contentImage.thumbnailViewModel.overlays'))
    .map(overlay => text(get(overlay, 'thumbnailBottomOverlayViewModel.badges.0.thumbnailBadgeViewModel.text')))
    .find(Boolean);
  const duration = durationSeconds(durationLabel);
  if (labels.length) limitations.push('lockup 元数据行为计数/相对时间标签，未映射为语义字段（raw 保留原文）');
  const thumbnails = array(get(node, 'contentImage.thumbnailViewModel.image.sources'));
  const coverUrl = absolute(text(object(thumbnails[thumbnails.length - 1])?.url));
  return {
    item: {
      ref: { platform: 'youtube', id },
      type: 'video',
      url: videoUrl(id),
      ...(title ? { title } : {}),
      ...(coverUrl ? { coverUrl } : {}),
      ...(duration !== undefined ? { video: { durationSec: duration } } : {}),
      raw: node,
    },
    limitations,
  };
}

/** Search playlist results use a lockupViewModel with LOCKUP_CONTENT_TYPE_PLAYLIST.
 * Initially observed on a filtered page (2026-11-06); the default search surface
 * also returned this shape on 2026-11-10. No filter or playlist-items API is implied. */
export function playlistFromLockup(node: Json): MappedContent {
  if (node.contentType !== 'LOCKUP_CONTENT_TYPE_PLAYLIST') throw new AppError('parse_failed', 'YouTube 搜索结果条目类型不是播放列表');
  const id = text(node.contentId);
  if (!id) throw new AppError('parse_failed', 'YouTube 播放列表条目缺少 contentId');
  const metadata = object(get(node, 'metadata.lockupMetadataViewModel'));
  const title = text(get(metadata, 'title.content'));
  const rows = array(get(metadata, 'metadata.contentMetadataViewModel.metadataRows'));
  const author = array(get(rows[0], 'metadataParts')).map(part => text(get(part, 'text.content'))).find(Boolean);
  const sources = array(get(node, 'contentImage.collectionThumbnailViewModel.primaryThumbnail.thumbnailViewModel.image.sources'));
  const coverUrl = absolute(text(object(sources[sources.length - 1])?.url));
  return {
    item: {
      ref: { platform: 'youtube', id },
      type: 'unknown',
      url: 'https://www.youtube.com/playlist?list=' + id,
      ...(title ? { title } : {}),
      ...(author ? { author } : {}),
      ...(coverUrl ? { coverUrl } : {}),
      raw: node,
    },
    limitations: ['播放列表搜索结果以 type unknown 表达，原生类型见 raw.contentType', '未交付播放列表详情或条目读取'],
  };
}

export function assertPlayable(facts: PlayerFacts, videoId: string): void {
  const status = facts.playability.status;
  if (status === 'OK') {
    if (text(facts.details.videoId) !== videoId) throw new AppError('parse_failed', 'YouTube 播放响应所属视频与请求不一致，未归属媒体或详情');
    return;
  }
  const reason = facts.playability.reason;
  if (status === 'ERROR') throw new AppError('not_found', 'YouTube 视频不可用' + (reason ? ': ' + reason : ''), { hint: '页面返回播放错误；不代表删除或权限结论之外的其他含义' });
  if (status === 'LOGIN_REQUIRED') {
    const error=new AppError('unsupported','YouTube 视频需要登录、年龄验证或其他权限；本适配器仅交付匿名公开可见内容',{hint:'不使用其他会话或绕过；'+(reason??'')});
    const risk=classifyRuntimeFailure('youtube',error,{operation:'detail',identity:'anonymous',facts:{loginWall:true}});
    throw new AppError(error.code,error.message,{hint:error.hint,...risk?{risk:toRiskSummary(risk)}:{}});
  }
  if (status === 'UNPLAYABLE') throw new AppError('unsupported', 'YouTube 视频不可播放' + (reason ? ': ' + reason : ''));
  throw new AppError('parse_failed', 'YouTube 播放状态未知: ' + String(status ?? 'missing'), { hint: '保留原始播放响应供核对，未猜测业务结论；videoId=' + videoId });
}

export function contentFromPlayer(facts: PlayerFacts, videoId: string): MappedContent {
  const details = facts.details, micro = facts.microformat;
  const title = text(details.title);
  const author = text(details.author);
  const description = text(details.shortDescription);
  const lengthText = text(details.lengthSeconds);
  const duration = lengthText !== undefined && /^\d{1,7}$/.test(lengthText) ? Number(lengthText) : undefined;
  const viewText = text(details.viewCount);
  const views = viewText !== undefined && /^\d{1,15}$/.test(viewText) ? Number(viewText) : undefined;
  const publishedAt = text(micro.publishDate) ?? text(micro.uploadDate);
  const thumbnails = array(get(details, 'thumbnail.thumbnails'));
  const coverUrl = absolute(text(object(thumbnails[thumbnails.length - 1])?.url));
  const limitations: string[] = ['描述来自 videoDetails.shortDescription；未读取字幕或章节'];
  if (publishedAt === undefined) limitations.push('未观察到绝对发布时间');
  return {
    item: {
      ref: { platform: 'youtube', id: videoId },
      type: 'video',
      url: videoUrl(videoId),
      ...(title ? { title } : {}),
      ...(author ? { author } : {}),
      ...(publishedAt ? { publishedAt } : {}),
      ...(coverUrl ? { coverUrl } : {}),
      ...(duration !== undefined ? { video: { durationSec: duration } } : {}),
      ...(views !== undefined ? { stats: { play: views } } : {}),
      ...(description ? { text: description } : {}),
      raw: { videoDetails: facts.details, microformat: facts.microformat },
    },
    limitations,
  };
}

/** Media candidates exactly as the anonymous web player exposed them. No candidate is selected. */
export function mediaFromPlayer(facts: PlayerFacts, ref: YouTubeVideoRef): { attachments: Attachment[]; limitations: string[] } {
  const limitations: string[] = [];
  const streaming = facts.streaming;
  const attachments: Attachment[] = [];
  const formats = [...array(streaming.formats), ...array(streaming.adaptiveFormats)];
  for (const raw of formats) {
    const format = object(raw);
    if (!format) continue;
    const mime = text(format.mimeType);
    const url = absolute(text(format.url));
    const type = mime?.startsWith('video/') ? 'video' as const : mime?.startsWith('audio/') ? 'audio' as const : 'unknown' as const;
    attachments.push({
      type, ...(mime ? { mime } : {}), ...(url ? { url } : {}),
      ...(typeof format.itag === 'number' ? { ref: { content: { platform: 'youtube', id: ref.id }, id: 'itag:' + format.itag } } : {}),
      raw: format,
    });
  }
  if (formats.length === 0) limitations.push('播放响应未包含任何 formats/adaptiveFormats');
  if (formats.length > 0 && formats.every(raw => text(object(raw)?.url) === undefined)) {
    limitations.push('匿名 WEB 播放响应未提供逐格式直链（未观察到 formats[].url / signatureCipher）；格式元数据不代表文件可读，清单与 SABR 端点独立表达');
  }
  const hls = absolute(text(streaming.hlsManifestUrl));
  if (hls) {
    attachments.push({ type: 'video', mime: 'application/vnd.apple.mpegurl', url: hls, ref: { content: { platform: 'youtube', id: ref.id }, id: 'hlsManifestUrl' }, raw: { kind: 'hls-manifest', method: 'GET', expiresInSeconds: streaming.expiresInSeconds ?? null, note: '平台提供的 HLS master 候选；分辨率/编码与分轨以实际清单为准，本调用不读取清单或分片' } });
    limitations.push('HLS 候选来自本次播放响应；2026-11-06 对官方 NASA 公开视频验证过有限清单读取，不保证所有视频或候选持续可读');
  } else limitations.push('本次播放响应未提供 HLS 清单；未自动换客户端或重试');
  const sabr = text(streaming.serverAbrStreamingUrl);
  if (sabr) attachments.push({ type: 'unknown', url: sabr, ref: { content: { platform: 'youtube', id: ref.id }, id: 'serverAbrStreamingUrl' }, raw: { kind: 'sabr-endpoint', expiresInSeconds: streaming.expiresInSeconds ?? null, note: 'serverAbrStreamingUrl 是 POST 流式端点，不是可直接播放的文件地址' } });
  const thumbs = array(get(facts.details, 'thumbnail.thumbnails'));
  for (const raw of thumbs) {
    const thumb = object(raw);
    const url = absolute(text(thumb?.url));
    if (!url) continue;
    const width = typeof thumb?.width === 'number' ? thumb.width : undefined;
    const height = typeof thumb?.height === 'number' ? thumb.height : undefined;
    attachments.push({ type: 'image', url, raw: thumb, ref: { content: { platform: 'youtube', id: ref.id }, id: 'thumbnail:' + (width ?? '?') + 'x' + (height ?? '?') } });
  }
  return { attachments, limitations };
}

export interface CommentSource {
  view: Json;
  entity?: Json;
}
/** One observed thread. Parent is claimed when the native reply ID extends the parent ID, or
 * when the platform nested the sub-thread under that parent (nativeNesting). */
export function commentFromThread(thread: CommentSource, root: ContentRef, parent?: CommentRef, nativeNesting = false): { comment: CommentV2; limitations: string[] } {
  const limitations: string[] = [];
  const view = thread.view;
  const entity = thread.entity ?? {};
  const id = text(view.commentId) ?? text(get(entity, 'properties.commentId'));
  if (!id) throw new AppError('parse_failed', 'YouTube 评论缺少 commentId');
  const body = text(get(entity, 'properties.content.content'));
  const author = text(get(entity, 'author.displayName'));
  const publishedText = text(get(entity, 'properties.publishedTime'));
  if (publishedText) limitations.push('平台仅提供相对发布时间文本（raw），未据此推断绝对时间');
  const level = get(entity, 'properties.replyLevel');
  const isReply = typeof level === 'number' ? level >= 1 : false;
  const idPrefix = !!parent && isReply && id.startsWith(parent.id + '.');
  const belongs = !!parent && (idPrefix || nativeNesting);
  if (parent && isReply && !belongs) limitations.push('回复层级存在但原生 ID 前缀与请求父评论不一致，未声明直接父关系');
  if (parent && nativeNesting) limitations.push('父关系来自平台回复线程的原生嵌套位置；嵌套回复的原生 ID 不以直接父评论 ID 为前缀');
  return {
    comment: {
      ref: { platform: 'youtube', id, content: { platform: 'youtube', id: root.id }, ...(belongs && parent ? { parent } : {}) },
      ...(body ? { text: body } : {}),
      ...(author ? { author } : {}),
      raw: { thread: thread.view, entity },
    },
    limitations,
  };
}
import {classifyRuntimeFailure,toRiskSummary} from '../../core/runtime-risk.js';
