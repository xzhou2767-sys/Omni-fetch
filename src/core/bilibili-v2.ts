import type { ContentItem, ListResult, MediaSource, SearchResult, VideoDetail } from './types.js';
import type { ContentV2, PositionV2, SourceV2 } from './contract-v2.js';
import { getSearchEvidence } from './search-evidence.js';

import { publicOutput } from './public-output.js';

const clean = publicOutput;
const cleanUrl = (value: string): string => publicOutput(value) as string;
function content(item: ContentItem): ContentV2 {
  return {
    ref: { platform: item.platform, id: item.id }, type: 'video', url: cleanUrl(item.url),
    ...(item.title ? { title: item.title } : {}), ...(item.author ? { author: item.author } : {}),
    ...(item.publishedAt ? { publishedAt: item.publishedAt } : {}),
    ...(item.coverUrl ? { coverUrl: cleanUrl(item.coverUrl) } : {}),
    ...(item.stats !== undefined ? { stats: { ...item.stats } } : {}),
    ...(item.video !== undefined ? { video: { ...item.video } } :
      'durationSec' in item && typeof item.durationSec === 'number' && item.durationSec > 0 ? { video: { durationSec: item.durationSec } } : {}),
    ...(item.raw !== undefined ? { raw: clean(item.raw) } : {}),
  };
}
function sourceForList(result: ListResult): SourceV2 {
  return { method: result.source, pageUrl: cleanUrl(result.batch.pageUrl), tab: result.batch.tab, collectedAt: result.fetchedAt };
}
function buildSearchV2(result: SearchResult) {
  const pages = getSearchEvidence(result);
  const limitations = ['搜索结果来自 DOM；不是完整平台响应；未采集非视频位置', '旧版扁平时长为 0 时无法区分真实零时长和缺失，已省略'];
  if (!pages && (result.pagesFetched ?? 1) > 1) limitations.push('历史结果仅保留最后页原料和采集时间，其他页无法恢复');
  const hasMore = pages ? (pages.at(-1)?.hasMore ?? null) : (result.total === undefined ? null : result.hasMore);
  if (hasMore === null) limitations.push('缺少可靠分页事实，无法判断是否还有下一页；旧版采集可能因此提前停止');
  return { contractVersion: 2 as const, operation: 'search' as const, keyword: result.keyword,
    positions: result.items.map(item => ({ kind: 'content' as const, item: content(item) })),
    source: { method: 'dom' as const, collectedAt: result.fetchedAt, limitations },
    hasMore, pagination: { page: result.page, ...(result.pagesFetched !== undefined ? { pagesFetched: result.pagesFetched } : {}), ...(result.total !== undefined ? { total: result.total } : {}) },
    ...(pages ? { pages: pages.map(({ raw, ...page }) => ({ ...page, ...(raw !== undefined ? { raw: clean(raw) } : {}) })) } : {}), ...(result.raw !== undefined ? { raw: clean(result.raw) } : {}) };
}
function buildListV2(result: ListResult) {
  let positions: PositionV2[] = result.items.map(item => ({ kind: 'content', item: content(item) }));
  const surface = result.kind === 'feed' ? 'home/feed' : result.kind === 'partition' ? 'channel/feed' : result.partitionId ? 'channel/head-cards' : 'popular/all';
  const source = sourceForList(result);
  const other = result.batch.platform?.nonContentPositions;
  const raw = result.raw as { recommendItem?: unknown[] } | undefined;
  const entries = raw?.recommendItem;
  const start = result.delivery.offset, end = start + result.items.length;
  const nonContent = new Set(Array.isArray(other) ? other : []);
  const canReconstruct = Array.isArray(other) && other.length > 0 && Array.isArray(entries)
    && Number.isSafeInteger(result.batch.size) && result.batch.size === entries.length
    && nonContent.size === other.length
    && other.every(n => Number.isSafeInteger(n) && n >= 0 && n < entries.length)
    && Number.isSafeInteger(start) && start >= 0 && end <= entries.length - nonContent.size;
  if (canReconstruct && Array.isArray(entries)) {
    const total = entries.length - nonContent.size;
    let contentIndex = 0;
    positions = [];
    entries.forEach((entry, index) => {
      if (nonContent.has(index)) {
        if (contentIndex >= start && (contentIndex < end || (end === total && contentIndex === end))) positions.push({ kind: 'other', raw: clean(entry) });
      } else {
        if (contentIndex >= start && contentIndex < end) {
          const item = result.items[contentIndex - start];
          if (item) positions.push({ kind: 'content', item: content(item) });
        }
        contentIndex++;
      }
    });
  } else if (other !== undefined && (!Array.isArray(other) || other.length > 0)) source.limitations = ['非内容位置元数据或原始批次不一致，无法可靠重建位置；仅交付内容项'];
  return { contractVersion: 2 as const, operation: 'list' as const, surface, positions, source, hasMore: result.hasMore,
    nextCursor: result.nextCursor, batch: clean(result.batch), delivery: result.delivery, orderSource: result.orderSource,
    cached: result.cached, ...(result.fromSnapshot !== undefined ? { fromSnapshot: result.fromSnapshot } : {}), ...(result.total !== undefined ? { total: result.total } : {}), raw: clean(result.raw) };
}
function buildDetailV2(result: VideoDetail) {
  return { contractVersion: 2 as const, operation: 'detail' as const, item: content(result),
    source: { method: 'unknown' as const, limitations: ['旧详情接口未记录页面状态与响应来源的区分'] },
    description: result.description, pages: result.pages, raw: clean(result.raw) };
}
function buildMediaV2(result: MediaSource) {
  return { contractVersion: 2 as const, operation: 'resolve_media' as const, ref: { platform: result.platform, id: result.id },
    attachments: [...result.streams, ...result.audios].map(stream => ({ ...stream, type: stream.kind, url: cleanUrl(stream.url) })),
    source: { method: 'unknown' as const, limitations: ['候选流来源以各流的 source 字段为准', '媒体 URL 可能含有敏感的短时播放签名，应谨慎处理；脱敏不能保证覆盖未知秘密'] },
    cid: result.cid, kind: result.kind, expiresAt: result.expiresAt, headers: clean(result.headers), raw: clean(result.raw) };
}
// Direct callers get the same boundary as MCP and CLI, including outer fields.
export const searchV2 = (value: SearchResult): ReturnType<typeof buildSearchV2> => publicOutput(buildSearchV2(value)) as ReturnType<typeof buildSearchV2>;
export const listV2 = (value: ListResult): ReturnType<typeof buildListV2> => publicOutput(buildListV2(value)) as ReturnType<typeof buildListV2>;
export const detailV2 = (value: VideoDetail): ReturnType<typeof buildDetailV2> => publicOutput(buildDetailV2(value)) as ReturnType<typeof buildDetailV2>;
export const mediaV2 = (value: MediaSource): ReturnType<typeof buildMediaV2> => publicOutput(buildMediaV2(value)) as ReturnType<typeof buildMediaV2>;
