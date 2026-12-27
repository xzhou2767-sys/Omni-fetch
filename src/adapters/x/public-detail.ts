import type { Attachment, ContentRef, ContentV2, DetailV2 } from '../../core/contract-v2.js';
import type { Deadline } from '../../core/deadline.js';
import { AppError } from '../../core/errors.js';
import { fetchPublicJson, type PublicFetch } from '../public-http.js';
import { xStatusUrl } from './refs.js';

export const X_PUBLIC_MAX_BYTES = 2 * 1024 * 1024;

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/** Public syndication token derived strictly from tweet ID (same formula used by public embeds). */
export function syndicationToken(id: string): string {
  return ((Number(id) / 1e15) * Math.PI).toString(36).replace(/(0+|\.)/g, '');
}

interface SyndicationTweet {
  __typename?: unknown;
  id_str?: unknown;
  text?: unknown;
  created_at?: unknown;
  favorite_count?: unknown;
  conversation_count?: unknown;
  user?: {
    screen_name?: unknown;
    name?: unknown;
    protected?: unknown;
  };
  photos?: Array<{ url?: unknown }>;
  video?: {
    poster?: unknown;
    variants?: Array<{ src?: unknown; type?: unknown }>;
  };
  mediaDetails?: Array<{
    media_url_https?: unknown;
    type?: unknown;
    video_info?: { variants?: Array<{ url?: unknown; content_type?: unknown }> };
  }>;
}

interface OembedPayload {
  author_name?: unknown;
  author_url?: unknown;
  html?: unknown;
}

interface FxTwitterPayload {
  code?: unknown;
  message?: unknown;
  tweet?: {
    id?: unknown;
    text?: unknown;
    created_at?: unknown;
    likes?: unknown;
    replies?: unknown;
    retweets?: unknown;
    author?: {
      screen_name?: unknown;
      name?: unknown;
      protected?: unknown;
    };
    media?: {
      photos?: Array<{ url?: unknown }>;
      videos?: Array<{ url?: unknown; thumbnail_url?: unknown; format?: unknown }>;
    };
  };
}

function mapSyndicationAttachments(ref: ContentRef, tweet: SyndicationTweet): Attachment[] {
  const attachments: Attachment[] = [];
  const seen = new Set<string>();
  const add = (attachment: Attachment) => {
    const key = `${attachment.type}:${attachment.url ?? ''}`;
    if (attachment.url && seen.has(key)) return;
    if (attachment.url) seen.add(key);
    attachments.push(attachment);
  };
  if (Array.isArray(tweet.photos)) {
    for (const photo of tweet.photos) {
      const url = str(photo?.url);
      if (url && /^https?:\/\//.test(url)) add({ type: 'image', url, raw: photo });
    }
  }
  if (Array.isArray(tweet.video?.variants)) {
    const mp4 = tweet.video.variants.find(v => str(v?.type)?.includes('mp4') && str(v?.src));
    const url = str(mp4?.src) ?? str(tweet.video.variants[0]?.src);
    if (url && /^https?:\/\//.test(url)) add({ type: 'video', url, ...(str(mp4?.type) ? { mime: str(mp4?.type) } : {}), raw: tweet.video });
  }
  if (Array.isArray(tweet.mediaDetails)) {
    for (const detail of tweet.mediaDetails) {
      if (detail?.type === 'photo') {
        const url = str(detail.media_url_https);
        if (url && /^https?:\/\//.test(url)) add({ type: 'image', url, raw: detail });
      } else if (detail?.type === 'video' || detail?.type === 'animated_gif') {
        const variants = detail.video_info?.variants ?? [];
        const mp4 = variants.find(v => str(v?.content_type)?.includes('mp4') && str(v?.url));
        const url = str(mp4?.url) ?? str(variants[0]?.url);
        if (url && /^https?:\/\//.test(url)) {
          add({
            type: 'video',
            url,
            ...(str(mp4?.content_type) ? { mime: str(mp4?.content_type) } : {}),
            raw: detail,
          });
        }
      }
    }
  }
  return attachments.map((item, idx) => ({ ...item, ref: { content: ref, id: `public-media-${idx + 1}` } }));
}

function stripHtmlTags(html: string): string {
  const pMatch = /<p\b[^>]*>([\s\S]*?)<\/p>/i.exec(html);
  const body = pMatch?.[1] ?? html;
  return body
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

export interface XPublicDetailOptions {
  signal?: AbortSignal;
  fetch?: PublicFetch;
  allowFxTwitterFallback?: boolean;
}

/**
 * Zero-browser public X detail provider (Option 1):
 * 1) Official cdn.syndication.twimg.com/tweet-result
 * 2) Official publish.twitter.com/oembed
 * 3) Optional single fallback to api.fxtwitter.com (explicitly labeled third-party embed proxy)
 */
export async function fetchXPublicDetail(
  target: ContentRef,
  deadline: Deadline,
  options: XPublicDetailOptions = {},
): Promise<DetailV2> {
  const canonicalUrl = xStatusUrl(target);
  const errors: string[] = [];

  // 1. Official Syndication JSON
  try {
    const token = syndicationToken(target.id);
    const synUrl = `https://cdn.syndication.twimg.com/tweet-result?id=${encodeURIComponent(target.id)}&lang=en&token=${encodeURIComponent(token)}`;
    const res = await fetchPublicJson<SyndicationTweet>(synUrl, deadline, {
      label: 'X 官方 Syndication',
      maxBytes: X_PUBLIC_MAX_BYTES,
      signal: options.signal,
      fetch: options.fetch,
    });
    if (res.json?.user?.protected === true) {
      throw new AppError('unsupported', '本适配器仅交付公开内容；该作者为受保护账号，不返回该条内容');
    }
    const text = str(res.json?.text);
    const idStr = str(res.json?.id_str);
    if (text && (!idStr || idStr === target.id)) {
      const attachments = mapSyndicationAttachments(target, res.json);
      const coverUrl = str(res.json?.video?.poster) ?? attachments.find(a => a.type === 'image')?.url;
      const author = str(res.json?.user?.screen_name) ?? str(res.json?.user?.name);
      const publishedAt = str(res.json?.created_at);
      const like = typeof res.json?.favorite_count === 'number' ? res.json.favorite_count : undefined;
      const comment = typeof res.json?.conversation_count === 'number' ? res.json.conversation_count : undefined;
      const item: ContentV2 = {
        ref: target,
        type: attachments.some(a => a.type === 'video') ? 'video' : attachments.length ? 'image' : 'text',
        url: canonicalUrl,
        text,
        ...(author ? { author } : {}),
        ...(publishedAt ? { publishedAt } : {}),
        ...(coverUrl ? { coverUrl } : {}),
        ...(like !== undefined || comment !== undefined ? { stats: { ...(like !== undefined ? { like } : {}), ...(comment !== undefined ? { comment } : {}) } } : {}),
        ...(attachments.length ? { attachments } : {}),
        raw: res.json,
      };
      return {
        contractVersion: 2,
        operation: 'detail',
        item,
        source: {
          method: 'xhr',
          pageUrl: res.finalUrl,
          tab: 'X public Syndication JSON (zero-browser)',
          collectedAt: res.collectedAt,
          limitations: [
            'x_public_syndication',
            '来源为 X 官方公开 Syndication 接口（零浏览器、无账号 Cookie），不含完整对话回复树',
          ],
        },
        raw: { provider: 'x-syndication', requestedUrl: res.requestedUrl, payload: res.json },
      };
    }
    errors.push('syndication:empty_or_mismatch');
  } catch (error) {
    if (error instanceof AppError && (error.code === 'unsupported' || error.code === 'timeout')) throw error;
    errors.push(`syndication:${error instanceof AppError ? error.code : 'error'}`);
  }

  // 2. Official oEmbed
  try {
    const oembedUrl = `https://publish.twitter.com/oembed?url=${encodeURIComponent(canonicalUrl)}`;
    const res = await fetchPublicJson<OembedPayload>(oembedUrl, deadline, {
      label: 'X 官方 oEmbed',
      maxBytes: X_PUBLIC_MAX_BYTES,
      signal: options.signal,
      fetch: options.fetch,
    });
    const html = str(res.json?.html);
    const text = html ? stripHtmlTags(html) : undefined;
    if (text) {
      const author = str(res.json?.author_name);
      const item: ContentV2 = {
        ref: target,
        type: 'text',
        url: canonicalUrl,
        text,
        ...(author ? { author } : {}),
        raw: res.json,
      };
      return {
        contractVersion: 2,
        operation: 'detail',
        item,
        source: {
          method: 'xhr',
          pageUrl: res.finalUrl,
          tab: 'X public oEmbed (zero-browser)',
          collectedAt: res.collectedAt,
          limitations: [
            'x_public_oembed',
            '来源为 X 官方公开 oEmbed（零浏览器、无账号 Cookie），不含点赞数、媒体附件与完整回复',
          ],
        },
        raw: { provider: 'x-oembed', requestedUrl: res.requestedUrl, payload: res.json, priorErrors: errors },
      };
    }
    errors.push('oembed:empty');
  } catch (error) {
    if (error instanceof AppError && error.code === 'timeout') throw error;
    errors.push(`oembed:${error instanceof AppError ? error.code : 'error'}`);
  }

  // 3. Optional single fallback to third-party public embed proxy api.fxtwitter.com (Option 1)
  if (options.allowFxTwitterFallback !== false) {
    const fxUrl = `https://api.fxtwitter.com/i/status/${encodeURIComponent(target.id)}`;
    const res = await fetchPublicJson<FxTwitterPayload>(fxUrl, deadline, {
      label: 'X FxTwitter 公开嵌入代理',
      maxBytes: X_PUBLIC_MAX_BYTES,
      signal: options.signal,
      fetch: options.fetch,
    });
    const tweet = res.json?.tweet;
    if (tweet?.author?.protected === true) {
      throw new AppError('unsupported', '本适配器仅交付公开内容；该作者为受保护账号');
    }
    const text = str(tweet?.text);
    if (!tweet || !text) {
      throw new AppError('not_found', '未从公开通道找到该 X 帖（官方 Syndication/oEmbed 与 FxTwitter 均无有效正文）');
    }
    const attachments: Attachment[] = [];
    if (Array.isArray(tweet.media?.photos)) {
      for (const p of tweet.media.photos) {
        const u = str(p?.url);
        if (u && /^https?:\/\//.test(u)) attachments.push({ type: 'image', url: u, raw: p });
      }
    }
    if (Array.isArray(tweet.media?.videos)) {
      for (const v of tweet.media.videos) {
        const u = str(v?.url);
        if (u && /^https?:\/\//.test(u)) attachments.push({ type: 'video', url: u, raw: v });
      }
    }
    const author = str(tweet.author?.screen_name) ?? str(tweet.author?.name);
    const publishedAt = str(tweet.created_at);
    const coverUrl = str(tweet.media?.videos?.[0]?.thumbnail_url) ?? attachments.find(a => a.type === 'image')?.url;
    const like = typeof tweet.likes === 'number' ? tweet.likes : undefined;
    const comment = typeof tweet.replies === 'number' ? tweet.replies : undefined;
    const item: ContentV2 = {
      ref: target,
      type: attachments.some(a => a.type === 'video') ? 'video' : attachments.length ? 'image' : 'text',
      url: canonicalUrl,
      text,
      ...(author ? { author } : {}),
      ...(publishedAt ? { publishedAt } : {}),
      ...(coverUrl ? { coverUrl } : {}),
      ...(like !== undefined || comment !== undefined ? { stats: { ...(like !== undefined ? { like } : {}), ...(comment !== undefined ? { comment } : {}) } } : {}),
      ...(attachments.length ? { attachments: attachments.map((a, idx) => ({ ...a, ref: { content: target, id: `fx-media-${idx + 1}` } })) } : {}),
      raw: res.json,
    };
    return {
      contractVersion: 2,
      operation: 'detail',
      item,
      source: {
        method: 'xhr',
        pageUrl: res.finalUrl,
        tab: 'X public detail via FxTwitter embed proxy (zero-browser fallback)',
        collectedAt: res.collectedAt,
        limitations: [
          'third_party_embed_proxy:fxtwitter',
          '官方公开 Syndication/oEmbed 受限后单次降级至第三方公开嵌入代理 FxTwitter（零浏览器、无账号 Cookie）',
        ],
      },
      raw: { provider: 'x-fxtwitter', requestedUrl: res.requestedUrl, payload: res.json, priorErrors: errors },
    };
  }

  throw new AppError('not_found', `X 官方公开通道未取到有效单帖详情（${errors.join(', ')}）`);
}
