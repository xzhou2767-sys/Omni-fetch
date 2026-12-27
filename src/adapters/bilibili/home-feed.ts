import type { Page } from "playwright";
import { AppError } from "../../core/errors.js";
import { Deadline } from "../../core/deadline.js";
import { getContext } from "../../core/session.js";
import type { NativeListBatch } from "../../core/cursor.js";
import type { ContentItem, MediaStats } from "../../core/types.js";

type Rec = Record<string, unknown>;
function rec(value: unknown): Rec { return value && typeof value === "object" && !Array.isArray(value) ? value as Rec : {}; }
function text(value: unknown): string | undefined { return typeof value === "string" && value.trim() ? value : undefined; }
function num(value: unknown): number | undefined { return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined; }
function iso(value: unknown): string | undefined {
  const seconds = num(value);
  if (seconds === undefined || seconds <= 0) return undefined;
  const date = new Date(seconds * 1000);
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
}
function statsFrom(stat: Rec): MediaStats | undefined {
  const out: MediaStats = {};
  const pairs: Array<[string, keyof MediaStats]> = [
    ["view", "play"], ["danmaku", "danmaku"], ["like", "like"], ["coin", "coin"],
    ["favorite", "favorite"], ["share", "share"], ["reply", "reply"],
  ];
  for (const [from, to] of pairs) {
    const value = num(stat[from]);
    if (value !== undefined) out[to] = value;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}
function isAd(raw: unknown): boolean {
  const item = rec(raw);
  return item.goto === "ad" || item.is_ad === true || item.ad === true;
}
export function homeItemFrom(raw: unknown): ContentItem {
  const item = rec(raw);
  const bvid = text(item.bvid);
  if (!bvid || !/^BV[0-9A-Za-z]{10}$/.test(bvid)) throw new AppError("parse_failed", "首页推荐条目缺少合法 BV 身份；不会静默跳过");
  const owner = rec(item.owner);
  const title = text(item.title);
  const author = text(owner.name);
  const cover = text(item.pic);
  const publishedAt = iso(item.pubdate);
  const duration = num(item.duration);
  const stats = statsFrom(rec(item.stat));
  return {
    id: bvid,
    platform: "bilibili",
    url: "https://www.bilibili.com/video/" + bvid + "/",
    ...(title !== undefined ? { title } : {}),
    ...(author !== undefined ? { author } : {}),
    ...(cover ? { coverUrl: cover.startsWith("//") ? "https:" + cover : cover } : {}),
    ...(publishedAt ? { publishedAt } : {}),
    ...(stats !== undefined ? { stats } : {}),
    video: duration !== undefined ? { durationSec: duration } : {},
    raw,
  };
}
export interface HomeFeedParseOptions { collectedAt: string; noMoreFeed: boolean | null }
export function parseHomeFeedItems(rawItems: unknown[], domBvids: Array<string | null>, options: HomeFeedParseOptions): NativeListBatch {
  if (!Array.isArray(rawItems)) throw new AppError("parse_failed", "首页推荐状态缺少条目数组");
  if (!Array.isArray(domBvids)) throw new AppError("parse_failed", "首页推荐缺少 DOM 位置");
  const rawBvids = rawItems.map((raw) => text(rec(raw).bvid) ?? null);
  if (rawBvids.length !== domBvids.length || rawBvids.some((bvid, index) => bvid !== domBvids[index])) {
    throw new AppError("parse_failed", "首页推荐状态与 DOM 的条目顺序不一致");
  }
  const nonContentPositions: number[] = [];
  const items: ContentItem[] = [];
  rawItems.forEach((raw, index) => {
    if (rawBvids[index] === null) {
      if (!isAd(raw)) throw new AppError("parse_failed", "首页推荐第 " + (index + 1) + " 位缺少 BV 且不是广告；不会静默跳过");
      nonContentPositions.push(index);
      return;
    }
    items.push(homeItemFrom(raw));
  });
  return {
    items,
    batch: {
      index: 1,
      size: rawItems.length,
      source: "page_state",
      collectedAt: options.collectedAt,
      pageUrl: "https://www.bilibili.com/",
      tab: "首页推荐",
      platform: {
        state: "__pinia.feed.data.recommend.item",
        positions: rawItems.length,
        contentItems: items.length,
        nonContentPositions,
        noMoreFeed: options.noMoreFeed,
      },
      observation: { allowedRequests: 0, blockedRequests: 0, blockedPages: [], domOrderMatched: true },
    },
    orderSource: "home/feed（同次首屏）",
    hasMore: null,
    raw: { recommendItem: rawItems, noMoreFeed: options.noMoreFeed },
  };
}
export interface HomeFeedRuntime {
  requireLogin: (deadline?: Deadline) => Promise<void>;
  navigate: (page: Page, url: string, timeout: number) => Promise<void>;
}
export async function loadHomeFeed(budget: number | Deadline, runtime: HomeFeedRuntime): Promise<NativeListBatch> {
  const deadline = budget instanceof Deadline ? budget : new Deadline(budget);
  await runtime.requireLogin(deadline);
  const context = await getContext("bilibili", deadline);
  const page = await context.newPage();
  const remaining = (): number => deadline.remaining();
  try {
    await runtime.navigate(page, "https://www.bilibili.com/", remaining());
    await page.waitForFunction(() => {
      const unwrap = (value: unknown): unknown => {
        let current = value;
        for (let i = 0; i < 3; i += 1) {
          if (current && typeof current === "object" && "_rawValue" in current) current = (current as { _rawValue: unknown })._rawValue;
          else if (current && typeof current === "object" && "_value" in current) current = (current as { _value: unknown })._value;
          else break;
        }
        return current;
      };
      const pinia = (globalThis as unknown as { __pinia?: { feed?: { data?: unknown } } }).__pinia;
      const data = unwrap(pinia?.feed?.data);
      const recommend = unwrap((data as { recommend?: unknown } | undefined)?.recommend);
      const items = unwrap((recommend as { item?: unknown } | undefined)?.item);
      return Array.isArray(items) && items.length > 0 && document.querySelectorAll(".feed-card").length > 0;
    }, undefined, { timeout: remaining() });
    const snapshot = await page.evaluate(() => {
      const unwrap = (value: unknown): unknown => {
        let current = value;
        for (let i = 0; i < 3; i += 1) {
          if (current && typeof current === "object" && "_rawValue" in current) current = (current as { _rawValue: unknown })._rawValue;
          else if (current && typeof current === "object" && "_value" in current) current = (current as { _value: unknown })._value;
          else break;
        }
        return current;
      };
      const pinia = (globalThis as unknown as { __pinia?: { feed?: { data?: unknown; noMoreFeed?: unknown } } }).__pinia;
      const data = unwrap(pinia?.feed?.data);
      const recommend = unwrap((data as { recommend?: unknown } | undefined)?.recommend);
      const items = unwrap((recommend as { item?: unknown } | undefined)?.item);
      const noMore = unwrap(pinia?.feed?.noMoreFeed);
      const dom = Array.from(document.querySelectorAll(".feed-card")).map((card) => {
        const href = card.querySelector("a[href*='/video/']")?.getAttribute("href") ?? "";
        const match = href.match(/BV[0-9A-Za-z]{10}/);
        return match ? match[0] : null;
      });
      return { items: Array.isArray(items) ? items : [], dom, noMore: typeof noMore === "boolean" ? noMore : null };
    });
    if (!Array.isArray(snapshot.items) || snapshot.items.length === 0) throw new AppError("parse_failed", "首页推荐状态没有条目");
    return parseHomeFeedItems(snapshot.items, snapshot.dom, { collectedAt: new Date().toISOString(), noMoreFeed: snapshot.noMore });
  } catch (cause) {
    if (cause instanceof AppError) throw cause;
    if (cause instanceof Error && /timeout/i.test(cause.message)) throw new AppError("timeout", "读取首页推荐或对应 DOM 超时", { cause });
    throw new AppError("parse_failed", "首页推荐无法读取或与页面不一致", { cause });
  } finally {
    await page.close().catch(() => undefined);
  }
}