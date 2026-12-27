import type { ContentRef, CommentRef } from '../../core/contract-v2.js';
import { AppError } from '../../core/errors.js';

/** Native YouTube identity classes. Video, channel and playlist IDs are strings, never numbers. */
export type YouTubeRefKind = 'video' | 'channel' | 'playlist';
const VIDEO = /^[A-Za-z0-9_-]{11}$/;
const CHANNEL_ID = /^UC[A-Za-z0-9_-]{22}$/;
const HANDLE = /^@[A-Za-z0-9._-]{1,30}$/;
const PLAYLIST = /^(?:PL|UU|LL|FL|OL|RD|VL|WL)[A-Za-z0-9_-]{10,}$/;

function parseUrl(id: string): URL | undefined {
  if (!id.includes('://') && !id.startsWith('www.')) return undefined;
  try { return new URL(id.startsWith('www.') ? 'https://' + id : id); } catch { return undefined; }
}

/** Only official public YouTube hosts and paths that were observed to serve the corresponding resource. */
function officialHost(u: URL): boolean {
  return (u.protocol === 'https:' && !u.username && !u.password && (!u.port || u.port === '443') &&
    ['www.youtube.com', 'm.youtube.com', 'youtube.com', 'youtu.be'].includes(u.hostname));
}

/** Classify a bare native ID or a supported public URL without fetching it. */
export function classifyYouTubeRef(value: string): YouTubeRefKind | 'unknown' {
  const text = String(value ?? '').trim();
  if (!text) return 'unknown';
  if (VIDEO.test(text)) return 'video';
  if (CHANNEL_ID.test(text)) return 'channel';
  if (HANDLE.test(text)) return 'channel';
  if (PLAYLIST.test(text)) return 'playlist';
  const u = parseUrl(text);
  if (!u || !officialHost(u)) return 'unknown';
  const path = u.pathname;
  if (u.hostname === 'youtu.be') return VIDEO.test(path.slice(1)) ? 'video' : 'unknown';
  if (path === '/watch') return VIDEO.test(u.searchParams.get('v') ?? '') ? 'video' : 'unknown';
  const video = /^\/(?:shorts|embed|live|v)\/([A-Za-z0-9_-]{11})\/?$/.exec(path);
  if (video) return 'video';
  const channel = /^\/channel\/(UC[A-Za-z0-9_-]{22})(?:\/(?:videos|shorts|streams|featured|playlists))?\/?$/.exec(path);
  if (channel) return 'channel';
  const handle = /^\/@([A-Za-z0-9._-]{1,30})(?:\/(?:videos|shorts|streams|featured|playlists))?\/?$/.exec(path);
  if (handle) return 'channel';
  if ((path === '/playlist' || path === '/watch') && PLAYLIST.test(u.searchParams.get('list') ?? '')) return 'playlist';
  return 'unknown';
}

export interface YouTubeVideoRef { kind: 'video'; id: string; url: string }
export function normalizeVideoRef(input: ContentRef | string): YouTubeVideoRef {
  if (typeof input === 'object' && input !== null && (input as ContentRef).platform !== undefined && (input as ContentRef).platform !== 'youtube') {
    throw new AppError('invalid_argument', 'YouTube 引用需要 platform: youtube');
  }
  const raw = typeof input === 'string' ? input : input?.id;
  if (typeof raw !== 'string' || !raw.trim()) throw new AppError('invalid_argument', '需要 YouTube 视频 ID 或受支持的视频 URL');
  const text = raw.trim();
  if (classifyYouTubeRef(text) !== 'video') throw new AppError('invalid_argument', '需要 YouTube 视频 ID（11 字符）或 watch/shorts/embed/live/youtu.be 视频 URL', { hint: '频道与播放列表引用不能作为视频详情或媒体操作输入' });
  let id: string;
  if (VIDEO.test(text)) id = text;
  else {
    const u = parseUrl(text)!;
    if (u.hostname === 'youtu.be') id = u.pathname.slice(1);
    else if (u.pathname === '/watch') id = u.searchParams.get('v')!;
    else id = /^\/(?:shorts|embed|live|v)\/([A-Za-z0-9_-]{11})/.exec(u.pathname)![1]!;
  }
  return { kind: 'video', id, url: videoUrl(id) };
}

export interface YouTubeChannelRef { kind: 'channel'; id: string; url: string; path: string }
/** Accepts a native UC… ID, an @handle or an official channel URL. */
export function normalizeChannelRef(input: ContentRef | string): YouTubeChannelRef {
  if (typeof input === 'object' && input !== null && (input as ContentRef).platform !== 'youtube') throw new AppError('invalid_argument', 'YouTube 频道引用需要 platform: youtube');
  const raw = typeof input === 'string' ? input : input?.id;
  if (typeof raw !== 'string' || !raw.trim()) throw new AppError('invalid_argument', '需要 YouTube 频道 ID、@handle 或受支持的频道 URL');
  const text = raw.trim();
  let id: string;
  if (CHANNEL_ID.test(text) || HANDLE.test(text)) id = text;
  else {
    const kind = classifyYouTubeRef(text);
    if (kind !== 'channel') throw new AppError('invalid_argument', '需要 YouTube 频道 ID、@handle 或受支持的频道 URL');
    const u = parseUrl(text)!;
    const channel = /^\/channel\/(UC[A-Za-z0-9_-]{22})/.exec(u.pathname);
    id = channel ? channel[1]! : '@' + /^\/@([A-Za-z0-9._-]{1,30})/.exec(u.pathname)![1]!;
  }
  const path = CHANNEL_ID.test(id) ? '/channel/' + id : '/' + id;
  return { kind: 'channel', id, url: 'https://www.youtube.com' + path, path };
}

export function videoUrl(id: string): string { return 'https://www.youtube.com/watch?v=' + id; }
export function searchUrl(keyword: string): string {
  return 'https://www.youtube.com/results?search_query=' + encodeURIComponent(keyword) + '&hl=en&gl=US';
}
export function channelVideosUrl(ref: YouTubeChannelRef): string { return ref.url + '/videos?hl=en&gl=US'; }
export function watchPageUrl(id: string): string { return videoUrl(id) + '&hl=en&gl=US'; }

/** Comment references are bound to their video; a parent must belong to the same video. */
export function normalizeCommentRef(input: CommentRef, root: ContentRef, depth = 0): CommentRef {
  if (depth >= 16 || !input || typeof input !== 'object' || input.platform !== 'youtube' || typeof input.id !== 'string' || !input.id.trim()) {
    throw new AppError('invalid_argument', 'YouTube 父评论引用无效');
  }
  if (!input.content || input.content.platform !== 'youtube' || input.content.id !== root.id) throw new AppError('invalid_argument', '父评论与所属视频不一致');
  if (input.id === root.id) throw new AppError('invalid_argument', '父评论 ID 不能等于视频 ID');
  return { platform: 'youtube', id: input.id, content: { platform: 'youtube', id: root.id }, ...(input.parent ? { parent: normalizeCommentRef(input.parent, root, depth + 1) } : {}) };
}
