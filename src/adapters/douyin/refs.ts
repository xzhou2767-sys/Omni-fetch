import type { CommentRef, ContentRef } from '../../core/contract-v2.js';
import { AppError } from '../../core/errors.js';

/** Observed on 2026-11-06 with plain HTTPS GET (desktop and mobile UA):
 * - https://www.douyin.com/video/<id> answered 200 (JS 虚拟机防护壳，无业务 HTML);
 * - https://www.iesdouyin.com/share/video/<id> answered 302 -> https://www.douyin.com/video/<id>;
 * - https://v.douyin.com/<code> short links answer 302 and need a real redirect to resolve;
 * - https://m.douyin.com/share/video/<id> answered 200.
 * URL 形状是解析事实，不代表作品存在、作品类型或访问条件已成立。 */
const DOUYIN_HOSTS = new Set(['www.douyin.com', 'douyin.com', 'm.douyin.com', 'www.iesdouyin.com', 'iesdouyin.com']);
const SHORT_HOSTS = new Set(['v.douyin.com']);
export const DOUYIN_AWEME_ID = /^[0-9]{15,25}$/;
const VIDEO_PATH = /^\/(?:share\/)?video\/([0-9]{15,25})\/?$/;
const NOTE_PATH = /^\/(?:share\/)?note\/([0-9]{15,25})\/?$/;
const SHORT_PATH = /^\/([A-Za-z0-9_-]{3,64})\/?$/;

/** Entry hint taken from the URL path only; never a content-type conclusion. */
export type DouyinUrlEntry = 'video' | 'note';

export interface DouyinNativeInput { kind: 'id'; id: string }
export interface DouyinUrlInput {
  kind: 'url';
  /** Present only when the URL path itself carried the aweme ID. */
  id?: string;
  entry?: DouyinUrlEntry;
  host: string;
  path: string;
  url: string;
  /** Short links carry no ID: a real page must follow the redirect before an ID exists. */
  shortLink?: { url: string; code: string };
}
export type DouyinInput = DouyinNativeInput | DouyinUrlInput;

const invalid = (message: string, hint?: string): never => {
  throw new AppError('invalid_argument', message, hint === undefined ? {} : { hint });
};

/** Pure URL/ID parsing. Never navigates, resolves short links or asserts that content exists. */
export function parseDouyinInput(raw: string): DouyinInput {
  if (typeof raw !== 'string') return invalid('抖音引用需要原生作品 ID 或抖音作品 URL');
  const text = raw.trim();
  if (!text) return invalid('抖音引用不能为空');
  if (DOUYIN_AWEME_ID.test(text)) return { kind: 'id', id: text };
  let url: URL;
  try { url = new URL(text); } catch { return invalid('抖音引用需要原生作品 ID（15-25 位数字）或 https:// 抖音作品 URL'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) return invalid('抖音引用 URL 只接受无凭据、无锚点的 https 链接');
  const host = url.hostname.toLowerCase();
  if (SHORT_HOSTS.has(host)) {
    const match = SHORT_PATH.exec(url.pathname);
    if (!match || text.length > 8192 || !/^https:\/\/v\.douyin\.com(?::443)?\/[A-Za-z0-9_-]{3,64}\/?$/i.test(text)) return invalid('抖音短链只接受无参数、默认端口的标准 HTTPS 单段短码 URL');
    return { kind: 'url', host, path: url.pathname, url: url.href, shortLink: { url: url.href, code: match[1]! } };
  }
  if (!DOUYIN_HOSTS.has(host)) return invalid('不是受支持的抖音作品入口域名: ' + host);
  const video = VIDEO_PATH.exec(url.pathname);
  if (video) return { kind: 'url', id: video[1]!, entry: 'video', host, path: url.pathname, url: url.href };
  const note = NOTE_PATH.exec(url.pathname);
  if (note) return { kind: 'url', id: note[1]!, entry: 'note', host, path: url.pathname, url: url.href };
  return invalid('抖音 URL 路径未取得证据支持: ' + url.pathname, '当前只解析 /video/<id>、/note/<id>、/share/video/<id>、/share/note/<id> 与 v.douyin.com 短链；其他入口需先取证');
}

/** Pure detail/media preflight: a short URL stays a URL, never a native ID. */
export function validateDouyinDetailRef(input: ContentRef): ContentRef {
  if (!input || input.platform !== 'douyin') return invalid('需要 platform: douyin 的内容引用');
  if ((input as ContentRef & {type?: unknown}).type === 'hot_search_topic') return invalid('热搜主题不是作品引用');
  const parsed = parseDouyinInput(input.id);
  if (parsed.kind === 'url' && parsed.entry === 'note') {
    const url = new URL(parsed.url);
    if (url.hostname !== 'www.douyin.com' || url.port || url.search || !/^\/note\/[0-9]{15,25}\/?$/.test(url.pathname)) throw new AppError('unsupported', '图文详情仅支持标准无参数 www.douyin.com/note/<id> URL');
    return {platform:'douyin',id:parsed.url};
  }
  return {platform: 'douyin', id: parsed.kind === 'id' ? parsed.id : parsed.shortLink ? parsed.url : parsed.id!};
}

/** Strict native ref; comments never consume short links. */
export function normalizeDouyinRef(input: ContentRef): ContentRef {
  if (!input || typeof input !== 'object') return invalid('需要抖音内容引用');
  if (input.platform !== 'douyin') return invalid('抖音内容引用必须使用 platform: douyin');
  const parsed = parseDouyinInput(input.id);
  if (parsed.kind === 'id') return { platform: 'douyin', id: parsed.id };
  if (parsed.shortLink) {
    return invalid('该入口只接受原生作品 ID 或已支持的长链接', '视频短链仅供显式 douyin/v2 的详情和媒体解析，不用于评论');
  }
  return { platform: 'douyin', id: parsed.id! };
}

/** Canonical URL for a normalized ref. Entry verification (video page vs note page) is pending. */
export function douyinContentUrl(ref: ContentRef): string {
  return 'https://www.douyin.com/video/' + normalizeDouyinRef(ref).id;
}

/** Parent comment must belong to the same root content; the caller-owned ancestor chain is bounded. */
export function normalizeDouyinParent(input: CommentRef, root: ContentRef, depth = 0): CommentRef {
  if (depth >= 16 || !input || input.platform !== 'douyin') return invalid('抖音父评论引用无效');
  if (!DOUYIN_AWEME_ID.test(input.id)) return invalid('抖音父评论 ID 必须为原生字符串 ID');
  const rootId = normalizeDouyinRef(root).id;
  if (!input.content || normalizeDouyinRef(input.content).id !== rootId) return invalid('父评论与所属作品不一致');
  if (input.id === rootId) return invalid('父评论不能等于所属作品');
  return { platform: 'douyin', id: input.id, content: { platform: 'douyin', id: rootId }, ...(input.parent ? { parent: normalizeDouyinParent(input.parent, root, depth + 1) } : {}) };
}
