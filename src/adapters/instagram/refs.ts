import type { ContentRef } from '../../core/contract-v2.js';
import { AppError } from '../../core/errors.js';

/**
 * 引用层只固化 2026-11-06 真实浏览器观察到的 URL 形态（记录见 docs/f07f-instagram-method-evidence.md）：
 * - GET /p/<shortcode>/                  → 200（帖子页，SSR 含帖子对象）
 * - GET /reel/<shortcode>/               → 200（同一短码的 Reels 页）
 * - GET /<username>/p/<shortcode>/       → 页面网格给出的帖子链接
 * - GET /<username>/reel/<shortcode>/    → 页面网格给出的 Reels 链接
 * - GET /<username>/                     → 200（公开账号主页）
 * - GET /popular/<slug>/                 → 200（话题网格；/explore/tags/<tag>/ 以 301 跳到这里）
 * - GET /popular/<topic>/reels/<code>/   → 404（该复合形态未成立，因此不接受）
 *
 * 原生内容 ID 使用 URL 中的短码；帖子对象的 pk 只作为媒体/评论续取原料，不取代短码。
 * 短码区分大小写；页面路径前缀按平台实际使用小写。
 */
export const INSTAGRAM_ORIGIN = 'https://www.instagram.com';

const SHORTCODE = /^[A-Za-z0-9_-]{5,32}$/;
const USERNAME = /^[A-Za-z0-9._]{1,30}$/;
const TOPIC_SLUG = /^[a-z0-9][a-z0-9-]{0,79}$/;
/** 观测到的分享跟踪参数；不改变帖子/账号身份，允许忽略。 */
const IGNORED_QUERY = new Set(['utm_source', 'utm_medium', 'utm_campaign', 'igshid', 'igsh']);

export type InstagramTarget =
  | { kind: 'post'; shortcode: string }
  | { kind: 'profile'; username: string }
  | { kind: 'topic'; slug: string };

function invalid(message: string, hint?: string): AppError {
  return hint === undefined
    ? new AppError('invalid_argument', message)
    : new AppError('invalid_argument', message, { hint });
}

function assertQuery(url: URL): void {
  for (const key of url.searchParams.keys()) {
    if (!IGNORED_QUERY.has(key)) throw invalid('Instagram 链接不接受查询参数：' + key, '本次未取证 ?img_index= 等参数的含义；请先去掉查询参数再引用');
  }
}

/** 未观测的路径或参数一律显式失败，不静默忽略。 */
export function parseInstagramUrl(value: string): InstagramTarget {
  let url: URL;
  try { url = new URL(value); }
  catch { throw invalid('Instagram 引用需要短码或 https://www.instagram.com 链接'); }
  if (url.protocol !== 'https:') throw invalid('Instagram 链接必须为 https');
  if (url.port) throw invalid('Instagram 链接不接受非标准端口');
  if (url.username || url.password) throw invalid('Instagram 链接不接受用户信息');
  if (url.hostname !== 'www.instagram.com' && url.hostname !== 'instagram.com') throw invalid('Instagram 链接域名必须是 www.instagram.com');
  if (url.hash) throw invalid('Instagram 链接不接受片段标识');
  assertQuery(url);
  const segments = url.pathname.split('/').filter(segment => segment.length > 0);
  const post = (shortcode: string, label: string): InstagramTarget => {
    if (!SHORTCODE.test(shortcode)) throw invalid('Instagram ' + label + '短码格式无法识别');
    return { kind: 'post', shortcode };
  };
  if (segments.length === 2 && segments[0] === 'p') return post(segments[1]!, '帖子');
  if (segments.length === 2 && segments[0] === 'reel') return post(segments[1]!, 'Reels ');
  if (segments.length === 3 && segments[1] === 'p') {
    if (!USERNAME.test(segments[0]!)) throw invalid('Instagram 账号名格式无法识别');
    return post(segments[2]!, '帖子');
  }
  if (segments.length === 3 && segments[1] === 'reel') {
    if (!USERNAME.test(segments[0]!)) throw invalid('Instagram 账号名格式无法识别');
    return post(segments[2]!, 'Reels ');
  }
  if (segments.length === 3 && segments[0] === 'explore' && segments[1] === 'tags') {
    const slug = segments[2]!;
    throw invalid(
      'Instagram 标签入口已改址，不再接受 /explore/tags/<tag>/',
      TOPIC_SLUG.test(slug) ? '实测该路径 301 到 ' + INSTAGRAM_ORIGIN + '/popular/' + slug + '/；请使用 popular 入口' : '标签形式无法识别',
    );
  }
  if (segments.length === 2 && segments[0] === 'popular') {
    const slug = segments[1]!;
    if (!TOPIC_SLUG.test(slug)) throw invalid('Instagram 话题标识格式无法识别');
    return { kind: 'topic', slug };
  }
  if (segments.length === 1) {
    const username = segments[0]!;
    if (USERNAME.test(username) && username !== 'p' && username !== 'reel' && username !== 'popular') return { kind: 'profile', username };
  }
  throw invalid('Instagram URL 与已观测的帖子、账号或话题路径不匹配', '已观测：/p/<短码>/、/reel/<短码>/、/<账号>/p/<短码>/、/<账号>/、/popular/<话题>/');
}

/** 平台内容引用只管帖子；账号与话题不是内容引用。 */
export function normalizeInstagramRef(input: ContentRef): ContentRef {
  if (!input || input.platform !== 'instagram' || typeof input.id !== 'string') throw invalid('需要 platform: instagram 的内容引用');
  const raw = input.id.trim();
  if (!raw) throw invalid('Instagram 内容引用 ID 不能为空');
  if (SHORTCODE.test(raw)) return { platform: 'instagram', id: raw };
  const target = parseInstagramUrl(raw);
  if (target.kind !== 'post') {
    throw invalid(
      target.kind === 'profile' ? '账号主页不是内容引用' : '话题页不是内容引用',
      '详情与媒体候选需要帖子短码或 /p/、/reel/ 链接',
    );
  }
  return { platform: 'instagram', id: target.shortcode };
}

/** 已观测返回 200 的帖子页面地址。 */
export function instagramPostUrl(ref: ContentRef): string {
  const normalized = normalizeInstagramRef(ref);
  return INSTAGRAM_ORIGIN + '/p/' + normalized.id + '/';
}

/** 已观测返回 200 的话题网格地址；slug 由调用方显式选择，不猜话题。 */
export function instagramTopicUrl(slug: string): string {
  if (typeof slug !== 'string' || !TOPIC_SLUG.test(slug)) throw invalid('Instagram 话题需要小写 slug');
  return INSTAGRAM_ORIGIN + '/popular/' + slug + '/';
}
