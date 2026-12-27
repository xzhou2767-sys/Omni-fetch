import type { ContentV2, DetailV2, ListV2, PositionV2 } from '../../core/contract-v2.js';
import type { AdapterPage } from '../contract.js';
import type { Deadline } from '../../core/deadline.js';
import { AppError } from '../../core/errors.js';
import { fetchPublicJson, fetchPublicText, type PublicFetch } from '../public-http.js';
import { videoUrl } from './refs.js';

export const YOUTUBE_OEMBED_MAX_BYTES = 1 * 1024 * 1024;
export const YOUTUBE_RSS_MAX_BYTES = 4 * 1024 * 1024;

interface YouTubeOembedPayload {
  title?: unknown;
  author_name?: unknown;
  author_url?: unknown;
  thumbnail_url?: unknown;
  provider_name?: unknown;
  type?: unknown;
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function decodeXmlEntities(raw: string): string {
  return raw
    .replace(/^<!\[CDATA\[([\s\S]*?)\]\]>$/, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .trim();
}

function firstTagText(xml: string, tag: string): string | undefined {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, 'i');
  const match = re.exec(xml);
  return match?.[1] ? decodeXmlEntities(match[1]) : undefined;
}

function firstTagAttr(xml: string, tag: string, attr: string): string | undefined {
  const re = new RegExp(`<${tag}\\b[^>]*\\b${attr}=["']([^"']+)["']`, 'i');
  const match = re.exec(xml);
  return match?.[1] ? decodeXmlEntities(match[1]) : undefined;
}

export interface YouTubeOembedOptions {
  signal?: AbortSignal;
  fetch?: PublicFetch;
  originalPlayability?: unknown;
  fallbackReason?: string;
}

export async function fetchYouTubeOembedDetail(
  videoId: string,
  deadline: Deadline,
  options: YouTubeOembedOptions = {},
): Promise<DetailV2> {
  const targetUrl = videoUrl(videoId);
  const oembedUrl = `https://www.youtube.com/oembed?url=${encodeURIComponent(targetUrl)}&format=json`;
  const res = await fetchPublicJson<YouTubeOembedPayload>(oembedUrl, deadline, {
    label: 'YouTube oEmbed 公开元数据',
    maxBytes: YOUTUBE_OEMBED_MAX_BYTES,
    signal: options.signal,
    fetch: options.fetch,
  });
  const title = str(res.json?.title);
  if (!title) {
    throw new AppError('parse_failed', 'YouTube oEmbed 响应缺少有效标题');
  }
  const author = str(res.json?.author_name);
  const coverUrl = str(res.json?.thumbnail_url);
  const safeCover = coverUrl && /^https:\/\//.test(coverUrl) ? coverUrl : undefined;

  const item: ContentV2 = {
    ref: { platform: 'youtube', id: videoId },
    type: 'video',
    url: targetUrl,
    title,
    ...(author ? { author } : {}),
    ...(safeCover ? { coverUrl: safeCover } : {}),
    raw: res.json,
  };
  return {
    contractVersion: 2,
    operation: 'detail',
    item,
    source: {
      method: 'xhr',
      pageUrl: res.finalUrl,
      tab: 'YouTube public oEmbed (metadata fallback)',
      collectedAt: res.collectedAt,
      limitations: [
        'youtube_oembed_metadata_only',
        'media_stream_gated_by_bot_check',
        '来源为官方公开 oEmbed 基础元数据；不含视频简介、时长、观看数、播放流与字幕正文',
        ...(options.fallbackReason ? [`观看页匿名访问受阻后单次降级：${options.fallbackReason}`] : []),
      ],
    },
    raw: {
      provider: 'youtube-oembed',
      oembed: res.json,
      ...(options.originalPlayability !== undefined ? { originalPlayabilityStatus: options.originalPlayability } : {}),
    },
  };
}

export interface YouTubeChannelAtomOptions {
  signal?: AbortSignal;
  fetch?: PublicFetch;
  fallbackReason?: string;
}

export async function fetchYouTubeChannelAtomList(
  channelId: string,
  deadline: Deadline,
  options: YouTubeChannelAtomOptions = {},
): Promise<AdapterPage<ListV2>> {
  if (!/^UC[A-Za-z0-9_-]{22}$/.test(channelId)) {
    throw new AppError('unsupported', 'YouTube 官方频道 Atom RSS 仅支持标准 UC 频道 ID');
  }
  const feedUrl = `https://www.youtube.com/feeds/videos.xml?channel_id=${encodeURIComponent(channelId)}`;
  const res = await fetchPublicText(feedUrl, deadline, {
    label: 'YouTube 频道 Atom RSS',
    maxBytes: YOUTUBE_RSS_MAX_BYTES,
    headers: { accept: 'application/atom+xml,application/xml,text/xml' },
    signal: options.signal,
    fetch: options.fetch,
  });
  if (!/<feed\b/i.test(res.text)) {
    throw new AppError('parse_failed', 'YouTube 频道 Atom RSS 响应不是有效 Atom 文档');
  }
  const channelTitle = firstTagText(res.text.split('<entry>')[0] ?? '', 'title');
  const entries = [...res.text.matchAll(/<entry>([\s\S]*?)<\/entry>/gi)];
  const positions: PositionV2[] = [];
  for (const match of entries) {
    const block = match[1] ?? '';
    const videoId = firstTagText(block, 'yt:videoId');
    if (!videoId || !/^[A-Za-z0-9_-]{11}$/.test(videoId)) continue;
    const title = firstTagText(block, 'title');
    const authorBlock = /<author>([\s\S]*?)<\/author>/i.exec(block)?.[1] ?? '';
    const author = firstTagText(authorBlock, 'name') ?? channelTitle;
    const publishedAt = firstTagText(block, 'published');
    const description = firstTagText(block, 'media:description');
    const thumb = firstTagAttr(block, 'media:thumbnail', 'url');
    const safeCover = thumb && /^https:\/\//.test(thumb) ? thumb : undefined;
    const item: ContentV2 = {
      ref: { platform: 'youtube', id: videoId },
      type: 'video',
      url: videoUrl(videoId),
      ...(title ? { title } : {}),
      ...(description ? { text: description } : {}),
      ...(author ? { author } : {}),
      ...(publishedAt ? { publishedAt } : {}),
      ...(safeCover ? { coverUrl: safeCover } : {}),
      raw: {
        videoId,
        title: title ?? null,
        author: author ?? null,
        publishedAt: publishedAt ?? null,
        thumbnailUrl: safeCover ?? null,
      },
    };
    positions.push({ kind: 'content', item });
  }
  return {
    contractVersion: 2,
    operation: 'list',
    surface: 'channel/videos',
    positions,
    source: {
      method: 'xhr',
      pageUrl: res.finalUrl,
      tab: 'Channel Atom RSS (/feeds/videos.xml)',
      collectedAt: res.collectedAt,
      limitations: [
        'youtube_channel_atom_rss',
        '来源为官方公开频道 Atom RSS，仅含最近约 15 条公开视频，不含播放数、时长及跨批续取',
        ...(options.fallbackReason ? [`频道网页匿名访问受阻后单次降级：${options.fallbackReason}`] : []),
      ],
    },
    hasMore: null,
    raw: {
      provider: 'youtube-channel-atom-rss',
      channelId,
      channelTitle: channelTitle ?? null,
      entryCount: positions.length,
      requestedUrl: res.requestedUrl,
      finalUrl: res.finalUrl,
    },
  };
}
