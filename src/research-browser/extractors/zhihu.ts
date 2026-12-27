import type { ContentV2, DetailV2, ListV2, PositionV2 } from '../../core/contract-v2.js';
import { AppError } from '../../core/errors.js';
import type { CapturedCdpResponse } from '../cdp-client.js';
import { cleanText } from './common.js';

export function isZhihuPassiveResponse(url: string, mimeType: string, status: number): boolean {
  if (status !== 200) return false;
  return mimeType.includes('json') && url.includes('zhihu.com/api/v4/');
}

function stripHtml(html: unknown): string | undefined {
  if (typeof html !== 'string') return undefined;
  return cleanText(html.replace(/<[^>]+>/g, ' '));
}

/**
 * Combines `#js-initialData` and passively captured `api/v4` JSON responses
 * into F03 ListV2 or DetailV2 with `caller-declared-read-only` provenance.
 */
export function parseZhihuInitialDataAndResponses(
  initialData: unknown,
  responses: CapturedCdpResponse[],
  pageUrl: string,
  collectedAt = new Date().toISOString(),
  mode: 'list' | 'detail' = 'detail',
): ListV2 | DetailV2 {
  const data = initialData && typeof initialData === 'object' ? (initialData as Record<string, any>) : undefined;
  const entities = data?.initialState?.entities;

  const items: ContentV2[] = [];
  if (entities?.answers && typeof entities.answers === 'object') {
    for (const [id, ans] of Object.entries<any>(entities.answers)) {
      const qid = ans?.question?.id;
      items.push({
        ref: { platform: 'zhihu', id: String(id) },
        type: 'article',
        url: qid ? `https://www.zhihu.com/question/${qid}/answer/${id}` : pageUrl,
        title: cleanText(ans?.question?.title, 500),
        text: stripHtml(ans?.content) ?? cleanText(ans?.excerpt),
        author: cleanText(ans?.author?.name, 200),
        raw: { provider: 'f12b-research-chrome', source: 'js-initialData' },
      });
    }
  }
  if (entities?.articles && typeof entities.articles === 'object') {
    for (const [id, art] of Object.entries<any>(entities.articles)) {
      items.push({
        ref: { platform: 'zhihu', id: String(id) },
        type: 'article',
        url: `https://zhuanlan.zhihu.com/p/${id}`,
        title: cleanText(art?.title, 500),
        text: stripHtml(art?.content) ?? cleanText(art?.excerpt),
        author: cleanText(art?.author?.name, 200),
        raw: { provider: 'f12b-research-chrome', source: 'js-initialData' },
      });
    }
  }

  for (const resp of responses) {
    if (!resp.body || resp.readError) continue;
    try {
      const json = JSON.parse(resp.body);
      const list = Array.isArray(json?.data) ? json.data : [];
      for (const entry of list) {
        const target = entry?.target ?? entry;
        const id = target?.id ?? entry?.id;
        if (!id) continue;
        items.push({
          ref: { platform: 'zhihu', id: String(id) },
          type: 'article',
          url: typeof target?.url === 'string' && target.url.startsWith('http') ? target.url : pageUrl,
          title: cleanText(target?.question?.title ?? target?.title, 500),
          text: stripHtml(target?.content) ?? cleanText(target?.excerpt),
          author: cleanText(target?.author?.name, 200),
          raw: { provider: 'f12b-research-chrome', source: 'api/v4' },
        });
      }
    } catch {
      // ignore non-JSON
    }
  }

  if (items.length === 0) {
    throw new AppError('parse_failed', '知乎页面未提取到 #js-initialData 或 api/v4 有效内容');
  }

  if (mode === 'detail') {
    return {
      contractVersion: 2,
      operation: 'detail',
      item: items[0]!,
      source: {
        method: 'page_state',
        pageUrl,
        collectedAt,
        limitations: ['research-chrome-passive', 'caller-declared-read-only'],
      },
    };
  }

  const positions: PositionV2[] = items.map((item) => ({ kind: 'content', item }));
  return {
    contractVersion: 2,
    operation: 'list',
    surface: 'explore',
    positions,
    hasMore: false,
    source: {
      method: 'page_state',
      pageUrl,
      collectedAt,
      limitations: ['research-chrome-passive', 'caller-declared-read-only'],
    },
  };
}
