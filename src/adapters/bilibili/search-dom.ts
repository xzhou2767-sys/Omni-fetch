import type { MediaItem, SearchResult } from "../../core/types.js";
import { AppError } from "../../core/errors.js";
import { parseDurationText } from "./parse.js";
import { setSearchEvidence } from "../../core/search-evidence.js";

/** 页面渲染出来的卡片（README：搜索“视频”分类页的结果只存在于 DOM，pinia 里是另一份聚合数据）。 */
export interface SearchCardRaw {
  bvid?: string;
  href?: string;
  title?: string;
  author?: string;
  duration?: string;
  cover?: string;
  playText?: string;
}

export interface SearchPageMeta {
  total?: number;
  pageSize?: number;
}

/** "123.4万" → 1234000；解析不了就省略。 */
export function parsePlayText(text: string | undefined): number | undefined {
  if (!text) return undefined;
  const match = text.replace(/,/g, "").match(/^([\d.]+)\s*(亿|万)?/);
  if (!match) return undefined;
  const value = Number.parseFloat(match[1] as string);
  if (!Number.isFinite(value)) return undefined;
  const unit = match[2];
  if (unit === "亿") return Math.round(value * 100_000_000);
  if (unit === "万") return Math.round(value * 10_000);
  return Math.round(value);
}

function toItem(card: SearchCardRaw): MediaItem | undefined {
  const bvid = card.bvid ?? card.href?.match(/BV[0-9A-Za-z]{10}/)?.[0];
  if (!bvid) return undefined;
  const play = parsePlayText(card.playText);
  return {
    id: bvid,
    platform: "bilibili",
    url: `https://www.bilibili.com/video/${bvid}/`,
    title: (card.title ?? "").trim(),
    author: (card.author ?? "").trim(),
    durationSec: parseDurationText(card.duration),
    ...(card.cover ? { coverUrl: card.cover.startsWith("//") ? `https:${card.cover}` : card.cover } : {}),
    ...(play !== undefined ? { stats: { play } } : {}),
    // DOM extraction uses undefined for absent selectors; omit those properties so
    // the observed JSON-compatible raw can be persisted without inventing values.
    raw: Object.fromEntries(Object.entries(card).filter(([, value]) => value !== undefined)),
  };
}

/**
 * 搜索结果以页面渲染顺序为准：不做排序、不做去重（平台怎么排就怎么给）。
 * meta.pageSize 存在时只取前 pageSize 张卡片——多出来的是页面自带的推荐位。
 */
export function parseSearchCards(
  cards: SearchCardRaw[],
  keyword: string,
  limit: number,
  page: number,
  meta: SearchPageMeta = {},
): SearchResult {
  if (!Array.isArray(cards)) {
    throw new AppError("parse_failed", "搜索页没有返回卡片数据");
  }
  const capped = meta.pageSize && meta.pageSize > 0 ? cards.slice(0, meta.pageSize) : cards;
  const items = capped.map(toItem).filter((item): item is MediaItem => item !== undefined).slice(0, limit);
  const pageSize = meta.pageSize ?? capped.length;
  const hasMore = meta.total !== undefined && pageSize > 0 ? page * pageSize < meta.total : false;
  const result: SearchResult = {
    platform: "bilibili",
    keyword,
    items,
    fetchedAt: new Date().toISOString(),
    page,
    hasMore,
    ...(meta.total !== undefined ? { total: meta.total } : {}),
    raw: { source: "dom", cardCount: cards.length, pageSize, page },
  };
  setSearchEvidence(result, [{ page, collectedAt: result.fetchedAt, raw: result.raw, hasMore: meta.total !== undefined && pageSize > 0 ? hasMore : null }]);
  return result;
}

/** 在页面里执行的提取函数（必须自包含）。 */
export function extractCards(): SearchCardRaw[] {
  const pick = (root: Element, selectors: string[]): Element | null => {
    for (const selector of selectors) {
      const found = root.querySelector(selector);
      if (found) return found;
    }
    return null;
  };
  // 只取结果列表里的卡片：页面上另有一批 `to_hide_xs` 推荐位，混进来会让分页结果互相重叠。
  const scoped = document.querySelectorAll(".video-list-item .bili-video-card");
  const nodes = scoped.length > 0 ? scoped : document.querySelectorAll(".bili-video-card");
  return Array.from(nodes)
    .map((card) => {
      const link = card.querySelector("a[href*='/video/']");
      const titleEl = pick(card, [".bili-video-card__info--tit", "h3"]);
      const authorEl = pick(card, [".bili-video-card__info--author", ".bili-video-card__info--owner"]);
      const durationEl = pick(card, [".bili-video-card__stats__duration", ".bili-video-card__stats--duration"]);
      const img = card.querySelector("img");
      const playEl = pick(card, [".bili-video-card__stats--item"]);
      return {
        bvid: link?.getAttribute("href")?.match(/BV[0-9A-Za-z]{10}/)?.[0] ?? undefined,
        href: link?.getAttribute("href") ?? undefined,
        title: titleEl?.getAttribute("title") ?? titleEl?.textContent ?? undefined,
        author: authorEl?.textContent ?? undefined,
        duration: durationEl?.textContent ?? undefined,
        cover: img?.getAttribute("src") ?? img?.getAttribute("data-src") ?? undefined,
        playText: playEl?.textContent ?? undefined,
      };
    })
    .filter((card) => Boolean(card.bvid));
}

/** 页面内嵌的聚合响应只用来取 total / pagesize 这类分页事实。 */
export function readSearchMeta(): { total?: number; pageSize?: number } {
  const pinia = (globalThis as unknown as { __pinia?: { searchResponse?: { searchAllResponse?: unknown } } }).__pinia;
  const raw = pinia?.searchResponse?.searchAllResponse;
  const value = raw && typeof raw === "object" && "value" in raw ? (raw as { value: unknown }).value : raw;
  const data = value as { numResults?: number; pagesize?: number } | undefined;
  return {
    ...(typeof data?.numResults === "number" ? { total: data.numResults } : {}),
    ...(typeof data?.pagesize === "number" && data.pagesize > 0 ? { pageSize: data.pagesize } : {}),
  };
}
