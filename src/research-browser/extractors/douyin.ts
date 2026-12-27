import type { ContentV2, DetailV2, ListV2, PositionV2 } from '../../core/contract-v2.js';
import { AppError } from '../../core/errors.js';
import type { CapturedCdpResponse } from '../cdp-client.js';
import { cleanText } from './common.js';

export function isDouyinPassiveResponse(url: string, mimeType: string, status: number): boolean {
  if (status !== 200) return false;
  if (!mimeType.includes('json')) return false;
  return (
    url.includes('douyin.com/aweme/v1/web/') ||
    url.includes('iesdouyin.com/web/api/v2/')
  );
}

/**
 * Maps passively captured Douyin `Network.loadingFinished` JSON bodies (hot search,
 * feed/search aweme_list, or aweme/detail) into F03 ListV2 or DetailV2.
 */
export function parseDouyinCapturedResponses(
  responses: CapturedCdpResponse[],
  pageUrl: string,
  collectedAt = new Date().toISOString(),
  mode: 'list' | 'detail' = 'list',
): ListV2 | DetailV2 {
  for (const resp of responses) {
    if (!resp.body || resp.readError) continue;
    let json: any;
    try {
      json = JSON.parse(resp.body);
    } catch {
      continue;
    }

    if (mode === 'detail' && json?.aweme_detail) {
      const a = json.aweme_detail;
      const id = String(a.aweme_id ?? '');
      if (!id) continue;
      const videoUrl = a.video?.play_addr?.url_list?.[0];
      const coverUrl = a.video?.cover?.url_list?.[0];
      const item: ContentV2 = {
        ref: { platform: 'douyin', id },
        type: videoUrl ? 'video' : 'text',
        url: `https://www.douyin.com/video/${id}`,
        title: cleanText(a.desc, 500),
        text: cleanText(a.desc),
        author: cleanText(a.author?.nickname, 200),
        ...(typeof coverUrl === 'string' ? { coverUrl } : {}),
        ...(Number.isFinite(a.duration) ? { video: { durationSec: Math.round(a.duration / 1000) } } : {}),
        attachments: [
          ...(typeof videoUrl === 'string' ? [{ type: 'video' as const, url: videoUrl }] : []),
          ...(typeof coverUrl === 'string' ? [{ type: 'image' as const, url: coverUrl }] : []),
        ],
        raw: { provider: 'f12b-research-chrome', responseUrl: resp.url },
      };
      return {
        contractVersion: 2,
        operation: 'detail',
        item,
        source: {
          method: 'xhr',
          pageUrl,
          collectedAt,
          limitations: ['research-chrome-passive', 'caller-declared-read-only'],
        },
      };
    }

    // Hot search list (verified in F12 I1)
    const wordList = json?.data?.word_list;
    if (Array.isArray(wordList) && wordList.length > 0) {
      const positions: PositionV2[] = wordList.map((w: any, idx: number) => ({
        kind: 'content',
        item: {
          ref: { platform: 'douyin', id: String(w.sentence_id ?? w.group_id ?? `hot-${idx}`) },
          type: 'text',
          title: cleanText(w.word, 500),
          text: cleanText(w.word, 500),
          url: `https://www.douyin.com/hot/${encodeURIComponent(String(w.sentence_id ?? idx))}`,
          stats: Number.isFinite(w.hot_value) ? { play: Number(w.hot_value) } : undefined,
          raw: { provider: 'f12b-research-chrome', hotValue: w.hot_value },
        },
      }));
      return {
        contractVersion: 2,
        operation: 'list',
        surface: 'popular/all',
        positions,
        hasMore: false,
        source: {
          method: 'xhr',
          pageUrl,
          collectedAt,
          limitations: ['research-chrome-passive', 'caller-declared-read-only'],
        },
      };
    }

    // Feed / search aweme_list
    const awemeList = Array.isArray(json?.aweme_list)
      ? json.aweme_list
      : Array.isArray(json?.data)
        ? json.data.map((d: any) => d?.aweme_info).filter(Boolean)
        : [];
    if (awemeList.length > 0) {
      const positions: PositionV2[] = awemeList.map((a: any) => {
        const id = String(a.aweme_id ?? '');
        const videoUrl = a.video?.play_addr?.url_list?.[0];
        const coverUrl = a.video?.cover?.url_list?.[0];
        return {
          kind: 'content',
          item: {
            ref: { platform: 'douyin', id },
            type: videoUrl ? 'video' : 'text',
            url: `https://www.douyin.com/video/${id}`,
            title: cleanText(a.desc, 500),
            text: cleanText(a.desc),
            author: cleanText(a.author?.nickname, 200),
            ...(typeof coverUrl === 'string' ? { coverUrl } : {}),
            ...(typeof videoUrl === 'string' ? { attachments: [{ type: 'video', url: videoUrl }] } : {}),
            raw: { provider: 'f12b-research-chrome' },
          },
        };
      });
      return {
        contractVersion: 2,
        operation: 'list',
        surface: 'home/feed',
        positions,
        hasMore: Boolean(json?.has_more),
        source: {
          method: 'xhr',
          pageUrl,
          collectedAt,
          limitations: ['research-chrome-passive', 'caller-declared-read-only'],
        },
      };
    }
  }

  throw new AppError('parse_failed', '抖音被动截获未收到可解析的原生 JSON 响应');
}
