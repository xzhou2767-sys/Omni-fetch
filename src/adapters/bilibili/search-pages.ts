import { MAX_PAGES } from "../../core/config.js";
import { AppError } from "../../core/errors.js";
import type { MediaItem, SearchResult } from "../../core/types.js";
import { getSearchEvidence, setSearchEvidence, type SearchPageEvidence } from "../../core/search-evidence.js";

export type SearchPageLoader = (keyword: string, pageNumber: number) => Promise<SearchResult>;

/**
 * F01 搜索收集纪律：不传 limit 只取一页；显式 limit 最多读取 MAX_PAGES 页。
 * 输入验证与 limit 上限仍由调用方负责；raw/fetchedAt/total 等保持最后平台页的既有行为。
 */
export async function collectSearchPages(
  keyword: string,
  startPage: number,
  limit: number | undefined,
  loadPage: SearchPageLoader,
): Promise<SearchResult> {
  const pageBudget = limit === undefined ? 1 : MAX_PAGES;
  const collected: MediaItem[] = [];
  let current = startPage;
  let last: SearchResult | undefined;
  let pagesFetched = 0;
  const evidence: SearchPageEvidence[] = [];
  for (let fetched = 0; fetched < pageBudget; fetched += 1) {
    const pageResult = await loadPage(keyword, current);
    last = pageResult;
    evidence.push(...(getSearchEvidence(pageResult) ?? [{ page: current, collectedAt: pageResult.fetchedAt, raw: pageResult.raw, hasMore: pageResult.total === undefined ? null : pageResult.hasMore }]));
    pagesFetched += 1;
    collected.push(...pageResult.items);
    const reached = limit !== undefined && collected.length >= limit;
    if (reached || !pageResult.hasMore) break;
    current += 1;
  }
  if (!last) throw new AppError("internal", "搜索没有返回任何页");
  const items = limit !== undefined ? collected.slice(0, limit) : collected;
  const result: SearchResult = {
    ...last,
    page: startPage,
    pagesFetched,
    items,
    // hasMore 是平台事实，不因为本次达到 limit 或安全预算就变成 false。
    hasMore: last.hasMore,
  };
  setSearchEvidence(result, evidence);
  return result;
}
