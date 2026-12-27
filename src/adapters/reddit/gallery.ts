import type { Attachment, ContentRef } from '../../core/contract-v2.js';
import { AppError } from '../../core/errors.js';
import { decodeEntities } from './feed.js';
import { normalizeRedditPostRef } from './refs.js';
import { redditActiveHtml as activeHtml, redditHtmlAttributes as attributes } from './html.js';

// The official widgets.js observed on 2026-11-14 maps a post permalink to this
// document. No oEmbed call, script execution or alternate-host retry is needed.
export function redditGalleryEmbedUrl(permalink: string, ref: ContentRef): string {
  if (normalizeRedditPostRef({ platform: 'reddit', id: permalink }).id !== ref.id) throw new AppError('parse_failed', '图集 permalink 与目标帖子不符');
  const post = new URL(permalink);
  if (!/^\/r\/[A-Za-z0-9][A-Za-z0-9_]{1,20}\/comments\/[0-9a-z]{1,13}\/[A-Za-z0-9_-]+\/$/.test(post.pathname)) throw new AppError('unsupported', '图集需要本批 Atom 提供的完整社区帖子 permalink');
  const url = new URL(post.pathname, 'https://embed.reddit.com');
  url.search = 'embed=true&ref_source=embed&ref=share&utm_medium=widgets&utm_source=embedv2&utm_term=23&utm_name=post_embed';
  return url.href;
}

const TAG = '<[A-Za-z][A-Za-z0-9-]*(?=[\\s/>])(?:"[^"]*"|\'[^\']*\'|[^\'"<>])*>';
const entities = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const text = (value: string) => decodeEntities(value, entities);
const fail = (message: string): never => { throw new AppError('parse_failed', 'Reddit 官方嵌入图集范围无法闭合：' + message); };


function tags(html: string, name: string): string[] {
  return [...html.matchAll(new RegExp(TAG.replace('[A-Za-z][A-Za-z0-9-]*', name), 'gi'))].map(match => match[0]);
}


function publicImage(value: string): string {
  let url: URL;
  try { url = new URL(value); } catch { return fail('图片 URL 无效'); }
  if (url.protocol !== 'https:' || !['cf.preview.redd.it', 'preview.redd.it'].includes(url.hostname) || url.username || url.password || url.port || url.hash || !/\.(?:jpe?g|png|webp)$/i.test(url.pathname)) return fail('图片不属于已证公开预览来源');
  // The s query parameter is a necessary media signature, not account material.
  if ([...url.searchParams.keys()].some(key => !['width', 'height', 'crop', 'auto', 'format', 's'].includes(key))) return fail('图片 URL 含未证参数');
  return url.href;
}

export interface RedditGalleryProjection {
  postId: string;
  sourceKind: 'reddit-official-embed-html-gallery';
  pages: Array<{ slot: string; image: Record<string, string>; link: string }>;
  losses: string[];
}

/** An HTML projection, not a rendered/live DOM or complete page-state claim.
 * Only the unique post-id carousel and its direct ul/li pages are accepted.
 * Scripts, comments and inert templates cannot contribute business nodes. */
export function parseRedditGallery(html: string, ref: ContentRef): { attachments: Attachment[]; raw: RedditGalleryProjection } {
  const clean = activeHtml(html);
  const open = tags(clean, 'gallery-carousel');
  if (open.length !== 1) return fail('不是唯一 carousel');
  const blocks = [...clean.matchAll(new RegExp('(' + TAG.replace('[A-Za-z][A-Za-z0-9-]*', 'gallery-carousel') + ')([\\s\\S]*?)<\\/gallery-carousel\\s*>', 'gi'))];
  if (blocks.length !== 1) return fail('不是唯一完整 carousel');
  const block = blocks[0]!;
  const gallery = attributes(block[1]!);
  if (gallery['post-id'] !== ref.id) return fail('carousel post-id 错帖');
  const body = block[2]!;
  if (tags(body, 'ul').length !== 1) return fail('不是唯一页列表');
  const lists = [...body.matchAll(/<ul\b[^>]*>([\s\S]*?)<\/ul\s*>/gi)];
  if (lists.length !== 1) return fail('页列表形状未知');
  const list = lists[0]![1]!;
  const pageCount = tags(list, 'li').length;
  if (!pageCount || pageCount > 100) return fail('页数量未知或超限');
  const pagePattern = new RegExp('(' + TAG.replace('[A-Za-z][A-Za-z0-9-]*', 'li') + ')([\\s\\S]*?)<\\/li\\s*>', 'gi');
  const pages = [...list.matchAll(pagePattern)];
  if (pages.length !== pageCount || list.replace(pagePattern, '').trim()) return fail('页列表不完整或超限');
  const projection: RedditGalleryProjection = {
    postId: ref.id,
    sourceKind: 'reddit-official-embed-html-gallery',
    pages: [],
    losses: ['HTML response projection; no browser rendering or script execution', 'only carousel post-id, page slots, same-post links and img src/srcset/alt retained; unrelated page, background faceplate-img and tracking omitted', 'preview representations only; original files and explicit native attachment IDs not exposed'],
  };
  const attachments = pages.map((page, index): Attachment => {
    const slot = attributes(page[1]!).slot;
    if (slot !== 'page-' + (index + 1)) return fail('原生页位置缺失、重复或错序');
    const content = page[2]!;
    const images = tags(content, 'img');
    const links = tags(content, 'a');
    if (images.length !== 1 || links.length !== 1) return fail('一页不是唯一图片及同帖链接');
    const image = attributes(images[0]!);
    const link = attributes(links[0]!).href;
    if (!image.src || !link) return fail('缺图片或归属链接');
    let target: URL;
    try { target = new URL(link); } catch { return fail('归属链接无效'); }
    if ([...target.searchParams.keys()].some(key => !['utm_source', 'utm_medium', 'utm_content'].includes(key))) return fail('归属链接参数未知');
    target.search = '';
    try { if (normalizeRedditPostRef({ platform: 'reddit', id: target.href }).id !== ref.id) return fail('页链接错帖'); }
    catch { return fail('页链接错帖或形状未知'); }
    const url = publicImage(image.src);
    // Keep every slot, including repeated URLs. No media-id is inferred from
    // the filename or page number, and srcset is not used to choose a best size.
    const kept = Object.fromEntries(['src', 'srcset', 'alt'].filter(key => image[key] !== undefined).map(key => [key, image[key]!]));
    projection.pages.push({ slot, image: kept, link });
    return { type: 'image', url, raw: { sourceKind: projection.sourceKind, postId: ref.id, order: index, nativeSlot: slot, representation: 'platform-embed-preview', image: kept } };
  });
  return { attachments, raw: projection };
}
