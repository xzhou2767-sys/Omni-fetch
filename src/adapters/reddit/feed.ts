import type { Attachment, CommentRef, ContentRef, ContentV2, PositionV2 } from '../../core/contract-v2.js';

/**
 * Reddit public Atom feed parser.
 *
 * Facts observed on 2026-11-06 from real public .rss endpoints (see
 * docs/f07e-reddit-method.md and specs/F07E-reddit-adapter/validation.md):
 *  - <entry> carries <id>t3_…/t5_…</id>, <title>, <link href>, <author><name>,
 *    <category term label>, <published>/<updated>, <content type="html"> and
 *    sometimes <media:thumbnail>.
 *  - The HTML content is XML-escaped; image posts carry the full-size
 *    i.redd.it URL in the "[link]" footer, while video posts carry a
 *    v.redd.it URL. Gallery posts carry /gallery/<id> and a preview thumbnail.
 *  - Search feeds mix object kinds (t5 communities first, then t3 posts).
 *
 * This module is deliberately a pure parser: it does not fetch, decide whether
 * a result is important, sort, deduplicate, or infer relationships that are not
 * present in the feed. Unknown entries stay as raw positions.
 */

export interface RedditFeedLink { rel?: string; href: string; type?: string; text?: string }
export interface RedditFeedImage { src: string; alt?: string; title?: string }
export interface RedditInReplyTo { ref?: string; href?: string; type?: string }

export interface RedditFeedEntry {
  /** Exact entry XML, for raw retention. */
  xml: string;
  id?: string;
  title?: string;
  link?: string;
  author?: string;
  authorUri?: string;
  subreddit?: string;
  categoryLabel?: string;
  published?: string;
  updated?: string;
  contentHtml?: string;
  bodyHtml?: string;
  bodyText?: string;
  thumbnail?: string;
  /** <link> elements on the entry itself. */
  links: RedditFeedLink[];
  /** <a href> anchors inside content HTML (image, video, gallery, external). */
  contentLinks: RedditFeedLink[];
  images: RedditFeedImage[];
  inReplyTo?: RedditInReplyTo;
}

export interface RedditFeed {
  id?: string;
  title?: string;
  updated?: string;
  self?: string;
  alternate?: string;
  subreddit?: string;
  categoryLabel?: string;
  subtitle?: string;
  entries: RedditFeedEntry[];
}

const XML_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const HTML_ENTITIES: Record<string, string> = { ...XML_ENTITIES, nbsp: ' ' };

export function decodeEntities(value: string, table: Record<string, string>): string {
  return value.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z][a-z0-9]*);/gi, (all, body: string) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X' ? Number.parseInt(body.slice(2), 16) : Number.parseInt(body.slice(1), 10);
      if (Number.isFinite(code) && code >= 0 && code <= 0x10ffff) {
        try { return String.fromCodePoint(code); } catch { return all; }
      }
      return all;
    }
    return table[body.toLowerCase()] ?? all;
  });
}

const xmlText = (value: string): string => decodeEntities(value, XML_ENTITIES);
const htmlText = (value: string): string => decodeEntities(value, HTML_ENTITIES);

function tagText(xml: string, name: string): string | undefined {
  const match = new RegExp('<' + name + '(?:\\s[^>]*)?>([\\s\\S]*?)</' + name + '>', 'i').exec(xml);
  if (!match) return undefined;
  const value = match[1]!.replace(/^<!\[CDATA\[([\s\S]*)\]\]>$/, '$1');
  return xmlText(value);
}

function selfClosing(xml: string, name: string): string[] {
  return [...xml.matchAll(new RegExp('<' + name + '\\b[^>]*/>', 'gi'))].map(match => match[0]);
}

function attr(tag: string, name: string): string | undefined {
  const match = new RegExp('\\b' + name + '="([^"]*)"', 'i').exec(tag);
  return match ? xmlText(match[1]!) : undefined;
}

/** Extract the inner HTML of the first <div class="md">…</div> by counting tags. */
function extractMdBody(html: string): string | undefined {
  const open = /<div\b[^>]*class="[^"]*\bmd\b[^"]*"[^>]*>/i.exec(html);
  if (!open) return undefined;
  const start = open.index + open[0].length;
  const tag = /<\/?(div)\b[^>]*>/gi;
  tag.lastIndex = start;
  let depth = 1;
  let match: RegExpExecArray | null;
  while ((match = tag.exec(html))) {
    if (match[0][1] === '/') depth -= 1; else depth += 1;
    if (depth === 0) return html.slice(start, match.index);
  }
  return undefined;
}

/** Derived text only; the original HTML stays in bodyHtml/contentHtml. */
export function htmlToText(html: string): string {
  if (typeof html !== 'string' || !html) return '';
  let text = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6]|blockquote|pre)>/gi, '\n')
    .replace(/<li\b[^>]*>/gi, '\n- ')
    .replace(/<[^>]*>/g, ' ');
  text = htmlText(text);
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function parseLinks(html: string): RedditFeedLink[] {
  return [...html.matchAll(/<a\b[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi)].map(match => ({
    href: htmlText(match[1]!),
    text: htmlToText(match[2]!),
  }));
}

function parseImages(html: string): RedditFeedImage[] {
  return [...html.matchAll(/<img\b[^>]*>/gi)].map(match => {
    const tag = match[0];
    const src = attr(tag, 'src');
    const alt = attr(tag, 'alt');
    const title = attr(tag, 'title');
    return { src: src ? htmlText(src) : '', ...(alt ? { alt: htmlText(alt) } : {}), ...(title ? { title: htmlText(title) } : {}) };
  }).filter(image => image.src.length > 0);
}

/**
 * Content HTML in feeds sometimes wraps the post body in a table and appends
 * "submitted by … to r/… [link] [comments]". The md div is the body when present;
 * otherwise the whole content is retained (the footer links are still useful).
 */
function bodyOf(html: string): { bodyHtml: string; bodyText: string } {
  const md = extractMdBody(html);
  if (md !== undefined) return { bodyHtml: md, bodyText: htmlToText(md) };
  return { bodyHtml: html, bodyText: htmlToText(html) };
}

export function parseRedditFeedEntry(xml: string): RedditFeedEntry {
  const contentMatch = /<content\b[^>]*type="html"[^>]*>([\s\S]*?)<\/content>/i.exec(xml);
  const contentHtml = contentMatch ? xmlText(contentMatch[1]!.replace(/^<!\[CDATA\[([\s\S]*)\]\]>$/, '$1')) : undefined;
  const body = contentHtml === undefined ? { bodyHtml: '', bodyText: '' } : bodyOf(contentHtml);
  const links = selfClosing(xml, 'link').map(tag => ({
    href: attr(tag, 'href') ?? '',
    ...(attr(tag, 'rel') ? { rel: attr(tag, 'rel')! } : {}),
    ...(attr(tag, 'type') ? { type: attr(tag, 'type')! } : {}),
  })).filter(link => link.href.length > 0);
  const primary = links.find(link => !link.rel || link.rel === 'alternate');
  const thumbnailTag = selfClosing(xml, 'media:thumbnail')[0];
  const inReplyTag = selfClosing(xml, 'thr:in-reply-to')[0];
  const category = /<category\b[^>]*>/.exec(xml)?.[0];
  const authorBlock = /<author>([\s\S]*?)<\/author>/i.exec(xml)?.[1];
  const entry: RedditFeedEntry = {
    xml,
    links,
    contentLinks: contentHtml ? parseLinks(contentHtml) : [],
    images: contentHtml ? parseImages(contentHtml) : [],
    ...(tagText(xml, 'id') !== undefined ? { id: tagText(xml, 'id') } : {}),
    ...(tagText(xml, 'title') !== undefined ? { title: tagText(xml, 'title') } : {}),
    ...(primary?.href ? { link: primary.href } : {}),
    ...(authorBlock && tagText(authorBlock, 'name') !== undefined ? { author: tagText(authorBlock, 'name') } : {}),
    ...(authorBlock && tagText(authorBlock, 'uri') !== undefined ? { authorUri: tagText(authorBlock, 'uri') } : {}),
    ...(category && attr(category, 'term') ? { subreddit: attr(category, 'term')! } : {}),
    ...(category && attr(category, 'label') ? { categoryLabel: attr(category, 'label')! } : {}),
    ...(tagText(xml, 'published') !== undefined ? { published: tagText(xml, 'published') } : {}),
    ...(tagText(xml, 'updated') !== undefined ? { updated: tagText(xml, 'updated') } : {}),
    ...(contentHtml !== undefined ? { contentHtml } : {}),
    ...(body.bodyHtml ? { bodyHtml: body.bodyHtml } : {}),
    ...(body.bodyText ? { bodyText: body.bodyText } : {}),
    ...(thumbnailTag && attr(thumbnailTag, 'url') ? { thumbnail: attr(thumbnailTag, 'url')! } : {}),
    ...(inReplyTag ? { inReplyTo: { ...(attr(inReplyTag, 'ref') ? { ref: attr(inReplyTag, 'ref')! } : {}), ...(attr(inReplyTag, 'href') ? { href: attr(inReplyTag, 'href')! } : {}), ...(attr(inReplyTag, 'type') ? { type: attr(inReplyTag, 'type')! } : {}) } } : {}),
  };
  return entry;
}

export function parseRedditFeed(xml: string): RedditFeed {
  if (typeof xml !== 'string' || !/^\s*(?:<\?xml[^>]*>\s*)?<feed\b[^>]*>[\s\S]*<\/feed>\s*$/i.test(xml)) throw new Error('not a complete Atom feed');
  const entryMatches = [...xml.matchAll(/<entry(?:\s[^>]*)?>([\s\S]*?)<\/entry>/gi)];
  if (entryMatches.length !== (xml.match(/<entry\b/gi) ?? []).length || entryMatches.length !== (xml.match(/<\/entry>/gi) ?? []).length) throw new Error('incomplete Atom entries');
  const entries = entryMatches.map(match => parseRedditFeedEntry(match[1]!));
  const head = xml.split(/<entry\b/i)[0] ?? '';
  const links = selfClosing(head, 'link');
  const self = links.find(tag => attr(tag, 'rel') === 'self');
  const alternate = links.find(tag => attr(tag, 'rel') === 'alternate');
  const category = /<category\b[^>]*>/.exec(head)?.[0];
  return {
    entries,
    ...(tagText(head, 'id') !== undefined ? { id: tagText(head, 'id') } : {}),
    ...(tagText(head, 'title') !== undefined ? { title: tagText(head, 'title') } : {}),
    ...(tagText(head, 'updated') !== undefined ? { updated: tagText(head, 'updated') } : {}),
    ...(tagText(head, 'subtitle') !== undefined ? { subtitle: tagText(head, 'subtitle') } : {}),
    ...(self && attr(self, 'href') ? { self: attr(self, 'href')! } : {}),
    ...(alternate && attr(alternate, 'href') ? { alternate: attr(alternate, 'href')! } : {}),
    ...(category && attr(category, 'term') ? { subreddit: attr(category, 'term')! } : {}),
    ...(category && attr(category, 'label') ? { categoryLabel: attr(category, 'label')! } : {}),
  };
}

/** Native object kind from a fullname; unknown prefixes are not guessed. */
export function feedObjectKind(id: string | undefined): 'post' | 'comment' | 'subreddit' | 'user' | 'unknown' {
  if (!id) return 'unknown';
  if (id.startsWith('t3_')) return 'post';
  if (id.startsWith('t1_')) return 'comment';
  if (id.startsWith('t5_')) return 'subreddit';
  if (id.startsWith('t2_')) return 'user';
  return 'unknown';
}

const REDDIT_HOSTS = new Set(['www.reddit.com', 'reddit.com', 'old.reddit.com', 'np.reddit.com', 'm.reddit.com', 'sh.reddit.com']);
const IMAGE_EXT = /\.(?:jpe?g|png|gif|webp|avif)$/i;
const MEDIA_HOST = /^i\.redd\.it$/i;
const PREVIEW_HOST = /^(?:preview|external-preview)\.redd\.it$/i;
const VIDEO_HOST = /^v\.redd\.it$/i;

export interface RedditMediaFacts {
  /** Usable candidates only: i.redd.it images and derived v.redd.it HLS/DASH playlists. */
  attachments: Attachment[];
  galleryUrl?: string;
  externalUrl?: string;
  videoUrl?: string;
  previewUrl?: string;
  limitations: string[];
}

function mediaIdFromUrl(value: string): string | undefined {
  try {
    const url = new URL(value);
    const name = url.pathname.split('/').filter(Boolean).pop();
    if (!name) return undefined;
    return name.replace(/\.[a-z0-9]+$/i, '') || undefined;
  } catch { return undefined; }
}

/**
 * Attachments in the order their URLs appear in the feed entry; no selection.
 *
 * Identical media URLs collapse into one candidate, but every native position
 * that carried them stays recorded in `raw.occurrences`: a repeated image in the
 * post body is one media candidate with several observed positions, not a lost
 * position and not several invented media.
 *
 * `order` is a single monotonic position over the whole entry (`content-link`
 * entries in body order first, then the entry's own `<link>` elements in their
 * document order). Real Atom entries place `<content>` before their `<link>`
 * elements, so this follows the document order. `index` stays the 0-based index
 * inside that one source, so callers can tell both "which native position" and
 * "which kind of link carried it".
 */
export function extractRedditMedia(entry: RedditFeedEntry, owner: ContentRef): RedditMediaFacts {
  const attachments: Attachment[] = [];
  const limitations: string[] = [];
  const occurrences = new Map<string, Array<{ order: number; source: 'entry-link' | 'content-link'; index: number }>>();
  let galleryUrl: string | undefined;
  let externalUrl: string | undefined;
  let videoUrl: string | undefined;
  let previewUrl: string | undefined;
  const push = (attachment: Attachment, at: { order: number; source: 'entry-link' | 'content-link'; index: number }) => {
    const key = (attachment.url ?? '') + '|' + attachment.type;
    const positions = occurrences.get(key) ?? [];
    positions.push(at);
    occurrences.set(key, positions);
    if (positions.length > 1) return;
    attachments.push(attachment);
  };
  const sources = [
    ...entry.contentLinks.map((link, index) => ({ source: 'content-link' as const, link, index })),
    ...entry.links.map((link, index) => ({ source: 'entry-link' as const, link, index })),
  ];
  for (const [order, { source, link, index }] of sources.entries()) {
    let url: URL;
    try { url = new URL(link.href); } catch { continue; }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') continue;
    if (VIDEO_HOST.test(url.hostname)) {
      videoUrl ??= link.href;
      const id = mediaIdFromUrl(link.href);
      if (id) {
        // 2026-11-06: HLS and DASH playlists returned HTTP 200 for three real
        // v.redd.it ids. The bare v.redd.it URL redirects to a blocked /video page,
        // so it is retained only as the native video reference.
        push({ type: 'video', url: 'https://v.redd.it/' + id + '/HLSPlaylist.m3u8', mime: 'application/x-mpegurl', ref: { content: owner, id }, raw: { kind: 'v.redd.it', videoId: id, variant: 'hls', derivedFrom: link.href } }, { order, source, index });
        push({ type: 'video', url: 'https://v.redd.it/' + id + '/DASHPlaylist.mpd', mime: 'application/dash+xml', ref: { content: owner, id }, raw: { kind: 'v.redd.it', videoId: id, variant: 'dash', derivedFrom: link.href } }, { order, source, index });
        limitations.push('视频候选是 v.redd.it 原生 ID 派生的 HLS/DASH 清单；2026-11-06 对三个真实视频帖的清单做了 200 最小访问，未验证整段播放、变体分辨率或音画同步');
      } else {
        limitations.push('视频链接缺少可解析的 v.redd.it 原生 ID；未生成候选');
      }
      continue;
    }
    if (MEDIA_HOST.test(url.hostname) && IMAGE_EXT.test(url.pathname)) {
      const id = mediaIdFromUrl(link.href);
      push({ type: 'image', url: link.href, ...(id ? { ref: { content: owner, id } } : {}), raw: { kind: 'i.redd.it', observedHref: link.href } }, { order, source, index });
      continue;
    }
    if (PREVIEW_HOST.test(url.hostname) && IMAGE_EXT.test(url.pathname)) {
      previewUrl ??= link.href;
      continue;
    }
    if (REDDIT_HOSTS.has(url.hostname) && /^\/gallery\/[0-9a-z]+\/?$/i.test(url.pathname)) {
      galleryUrl = link.href;
      continue;
    }
    if (REDDIT_HOSTS.has(url.hostname)) {
      if (/^\/r\/[^/]+\/comments\/[0-9a-z]+/i.test(url.pathname)) continue; // the post itself
      if (/^\/user\//i.test(url.pathname)) continue; // author footer
      continue;
    }
    if (!externalUrl) externalUrl = link.href;
  }
  for (const attachment of attachments) {
    const positions = occurrences.get((attachment.url ?? '') + '|' + attachment.type);
    if (!positions?.length) continue;
    const base = attachment.raw && typeof attachment.raw === 'object' && !Array.isArray(attachment.raw)
      ? attachment.raw as Record<string, unknown>
      : {};
    attachment.raw = { ...base, occurrences: positions, occurrenceCount: positions.length };
  }
  if (entry.thumbnail && !previewUrl) previewUrl = entry.thumbnail;
  if (galleryUrl) limitations.push('图集只观察到 /gallery/<id> 与预览图；逐项原图 URL、顺序和原生附件 ID 未在此 feed 中给出，故不生成可用图片候选');
  if (previewUrl) limitations.push('preview.redd.it / external-preview.redd.it 是预览图，2026-11-06 直接 Range 访问返回 403；只作为 cover 元数据，不作为可用附件');
  if (imagesFromBody(entry).length === 0 && attachments.length === 0) limitations.push('feed 内容中没有可用的原图或视频清单候选');
  return { attachments, limitations, ...(galleryUrl ? { galleryUrl } : {}), ...(externalUrl ? { externalUrl } : {}), ...(videoUrl ? { videoUrl } : {}), ...(previewUrl ? { previewUrl } : {}) };
}

function imagesFromBody(entry: RedditFeedEntry): RedditFeedImage[] {
  return (entry.images ?? []).filter(image => /^https?:\/\//i.test(image.src));
}

function dropUndefined<T extends Record<string, unknown>>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as T;
}

/** Map one feed entry to the platform-neutral content shell; only t3 posts become content. */
export function redditPostFromEntry(entry: RedditFeedEntry): ContentV2 | undefined {
  const id = entry.id;
  if (feedObjectKind(id) !== 'post') return undefined;
  const owner: ContentRef = { platform: 'reddit', id: id! };
  const media = extractRedditMedia(entry, owner);
  const url = entry.link && /^https?:\/\//i.test(entry.link) ? entry.link : undefined;
  const type = media.videoUrl ? 'video'
    : media.attachments.some(a => a.type === 'image') || media.galleryUrl || media.previewUrl ? 'image'
      : entry.bodyText && entry.bodyText.length > 0 ? 'text' : 'unknown';
  const content: ContentV2 = {
    ref: owner,
    type,
    ...(url ? { url } : {}),
    ...(entry.title !== undefined ? { title: entry.title } : {}),
    ...(entry.author !== undefined ? { author: entry.author } : {}),
    ...(entry.published ?? entry.updated ? { publishedAt: entry.published ?? entry.updated } : {}),
    ...(media.attachments.length ? { attachments: media.attachments } : {}),
    ...(media.previewUrl ?? entry.thumbnail ? { coverUrl: media.previewUrl ?? entry.thumbnail } : {}),
    ...(entry.bodyText ? { text: entry.bodyText } : {}),
    raw: dropUndefined({
      kind: 'reddit-atom-entry',
      id: entry.id,
      title: entry.title,
      link: entry.link,
      author: entry.author,
      authorUri: entry.authorUri,
      subreddit: entry.subreddit,
      categoryLabel: entry.categoryLabel,
      published: entry.published,
      updated: entry.updated,
      contentHtml: entry.contentHtml,
      bodyHtml: entry.bodyHtml,
      thumbnail: entry.thumbnail,
      links: entry.links,
      contentLinks: entry.contentLinks,
      images: entry.images,
      galleryUrl: media.galleryUrl,
      externalUrl: media.externalUrl,
      videoUrl: media.videoUrl,
      previewUrl: media.previewUrl,
    }),
  };
  return content;
}

export interface RedditFeedPage {
  positions: PositionV2[];
  /** Every feed entry in native order, including non-content positions. */
  records: Array<{ index: number; id?: string; kind: ReturnType<typeof feedObjectKind>; entry: RedditFeedEntry }>;
  raw: { feed: RedditFeed; xml: string };
}

/** No reordering, no dropped non-content positions and no inferred post from t5/t2 entries. */
export function redditFeedPage(xml: string): RedditFeedPage {
  const feed = parseRedditFeed(xml);
  const positions: PositionV2[] = [];
  const records: RedditFeedPage['records'] = [];
  feed.entries.forEach((entry, index) => {
    const kind = feedObjectKind(entry.id);
    records.push({ index, ...(entry.id ? { id: entry.id } : {}), kind, entry });
    const content = redditPostFromEntry(entry);
    if (content) positions.push({ kind: 'content', item: content });
    else positions.push({ kind: 'other', raw: entry });
  });
  return { positions, records, raw: { feed, xml } };
}

const POST_URL_RE = /^\/r\/([A-Za-z0-9][A-Za-z0-9_]{1,20})\/comments\/([0-9a-z]{1,13})(?:\/[A-Za-z0-9_-]*)?\/?$/;
export function postSubredditFromUrl(value: string): string | undefined {
  try {
    const url = new URL(value);
    if (!REDDIT_HOSTS.has(url.hostname)) return undefined;
    return POST_URL_RE.exec(url.pathname)?.[1];
  } catch { return undefined; }
}

export function postIdFromUrl(value: string): string | undefined {
  try {
    const url = new URL(value);
    if (!REDDIT_HOSTS.has(url.hostname)) return undefined;
    return POST_URL_RE.exec(url.pathname)?.[2];
  } catch { return undefined; }
}
