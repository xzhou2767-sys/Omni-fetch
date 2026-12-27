import type { Page } from "playwright";
import { AppError } from "../../core/errors.js";
import { Deadline } from "../../core/deadline.js";
import { interceptJson } from "../../core/intercept.js";
import { getContext } from "../../core/session.js";
import type { NativeListBatch } from "../../core/cursor.js";
import type { ContentItem, MediaStats } from "../../core/types.js";
import { parseDurationText, unwrap, type BiliEnvelope } from "./parse.js";
import { parsePlayText } from "./search-dom.js";

type Rec = Record<string, unknown>;
const SLUG = /^[a-z][a-z0-9_]*$/;
function rec(value: unknown): Rec { return value && typeof value === "object" && !Array.isArray(value) ? value as Rec : {}; }
function text(value: unknown): string | undefined { return typeof value === "string" && value.trim() ? value : undefined; }
function num(value: unknown): number | undefined { return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined; }
function iso(value: unknown): string | undefined {
  const seconds = num(value);
  if (seconds === undefined || seconds <= 0) return undefined;
  const date = new Date(seconds * 1000);
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
}
export function channelPageUrl(slug: string): string {
  if (!SLUG.test(slug)) throw new AppError("invalid_argument", "partitionId 必须是频道 slug（如 douga），收到 " + slug);
  return "https://www.bilibili.com/c/" + slug + "/";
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
function displayText(value: unknown): string | undefined {
  if (typeof value === "string") return text(value);
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return undefined;
}
export function channelHeadItemFrom(raw: unknown): ContentItem {
  const item = rec(raw);
  const bvid = text(item.bvid);
  if (!bvid || !/^BV[0-9A-Za-z]{10}$/.test(bvid)) throw new AppError("parse_failed", "分区头部卡片缺少合法 BV 身份；不会静默跳过");
  const titleObject = rec(item.title);
  const title = text(titleObject.title) ?? text(titleObject.text) ?? (typeof item.title === "string" ? text(item.title) : undefined);
  const rawAuthor = text(rec(item.author).name);
  const author = rawAuthor ? (rawAuthor.split(" · ")[0]?.trim() || rawAuthor) : undefined;
  const cover = text(item.cover);
  const publishedAt = iso(item.pubdate);
  let duration = num(item.duration);
  const stats: MediaStats = {};
  const entries = Array.isArray(item.stats) ? item.stats : [];
  for (const entry of entries) {
    const stat = rec(entry);
    const icon = text(stat.icon) ?? "";
    const valueText = displayText(stat.text);
    if (!valueText) continue;
    if (/^\d{1,2}:\d{2}(?::\d{2})?$/.test(valueText)) {
      if (duration === undefined) duration = parseDurationText(valueText);
      continue;
    }
    const count = /^\d+$/.test(valueText) ? Number(valueText) : parsePlayText(valueText);
    if (count === undefined) continue;
    if (/playdata|play/i.test(icon)) stats.play = count;
    else if (/danmu/i.test(icon)) stats.danmaku = count;
  }
  return {
    id: bvid,
    platform: "bilibili",
    url: "https://www.bilibili.com/video/" + bvid + "/",
    ...(title !== undefined ? { title } : {}),
    ...(author !== undefined ? { author } : {}),
    ...(cover ? { coverUrl: cover.startsWith("//") ? "https:" + cover : cover } : {}),
    ...(publishedAt ? { publishedAt } : {}),
    ...(Object.keys(stats).length > 0 ? { stats } : {}),
    video: duration !== undefined ? { durationSec: duration } : {},
    raw,
  };
}
export function parseChannelHeadCards(state: unknown[], domBvids: Array<string | null>, options: { collectedAt: string; pageUrl: string; slug: string }): NativeListBatch {
  if (!Array.isArray(state)) throw new AppError("parse_failed", "分区头部卡片状态不是数组");
  if (!Array.isArray(domBvids)) throw new AppError("parse_failed", "分区头部卡片缺少 DOM 位置");
  const stateBvids = state.map((raw) => text(rec(raw).bvid) ?? null);
  if (stateBvids.some((bvid) => bvid === null)) throw new AppError("parse_failed", "分区头部卡片存在缺少 BV 的条目；不会静默跳过");
  if (stateBvids.length !== domBvids.length || stateBvids.some((bvid, index) => bvid !== domBvids[index])) {
    throw new AppError("parse_failed", "分区头部卡片状态与 DOM 顺序不一致");
  }
  const items = state.map(channelHeadItemFrom);
  return {
    items,
    batch: {
      index: 1,
      size: state.length,
      source: "page_state",
      collectedAt: options.collectedAt,
      pageUrl: options.pageUrl,
      tab: "频道头部卡片",
      platform: { state: "headCardList", slug: options.slug, stateCount: state.length, domCount: domBvids.length },
      observation: { allowedRequests: 0, blockedRequests: 0, blockedPages: [], domOrderMatched: true },
    },
    orderSource: "channel/head-cards",
    hasMore: null,
    raw: { headCardList: state },
  };
}
export function channelFeedItemFrom(raw: unknown): ContentItem {
  const item = rec(raw);
  const bvid = text(item.bvid);
  if (!bvid || !/^BV[0-9A-Za-z]{10}$/.test(bvid)) throw new AppError("parse_failed", "分区推荐流缺少合法 BV 身份；不会静默跳过");
  const title = text(item.title);
  const author = text(rec(item.author).name);
  const cover = text(item.cover);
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
export interface ChannelFeedParseOptions {
  collectedAt: string;
  pageUrl: string;
  displayId?: number;
  fromRegion?: string;
  blockedRequests: number;
  stateBvids: Array<string | null>;
  domBvids: Array<string | null>;
}
export function parseChannelFeed(envelope: unknown, options: ChannelFeedParseOptions): NativeListBatch {
  const data = rec(unwrap(envelope as BiliEnvelope<unknown>, "分区推荐流"));
  const archives = data.archives;
  if (!Array.isArray(archives)) throw new AppError("parse_failed", "分区推荐流响应缺少 archives 数组");
  const bvids = archives.map((raw) => text(rec(raw).bvid) ?? null);
  if (bvids.some((bvid) => bvid === null)) throw new AppError("parse_failed", "分区推荐流存在缺少 BV 的条目；不会静默跳过");
  if (bvids.length !== options.stateBvids.length || bvids.some((bvid, index) => bvid !== options.stateBvids[index])) {
    throw new AppError("parse_failed", "分区推荐流响应与页面状态顺序不一致");
  }
  if (options.domBvids.length === 0 || options.domBvids.length > bvids.length) {
    throw new AppError("parse_failed", "分区推荐流 DOM 位置数量异常");
  }
  if (options.domBvids.some((bvid, index) => bvid !== bvids[index])) {
    throw new AppError("parse_failed", "分区推荐流 DOM 前缀与响应顺序不一致");
  }
  const items = archives.map(channelFeedItemFrom);
  return {
    items,
    batch: {
      index: options.displayId ?? 1,
      size: archives.length,
      source: "xhr",
      collectedAt: options.collectedAt,
      pageUrl: options.pageUrl,
      tab: "频道推荐流",
      request: {
        path: "/x/web-interface/region/feed/rcmd",
        parameters: {
          ...(options.displayId !== undefined ? { display_id: String(options.displayId) } : {}),
          ...(options.fromRegion !== undefined ? { from_region: options.fromRegion } : {}),
        },
      },
      platform: {
        ...(options.displayId !== undefined ? { display_id: options.displayId } : {}),
        ...(options.fromRegion !== undefined ? { from_region: options.fromRegion } : {}),
        has_more: null,
        stateCount: options.stateBvids.length,
        domCount: options.domBvids.length,
        domCoverage: options.domBvids.length === bvids.length ? "full" : "prefix",
      },
      observation: { allowedRequests: 1, blockedRequests: options.blockedRequests, blockedPages: [], domOrderMatched: true },
    },
    orderSource: "channel/feed-rcmd",
    hasMore: null,
    raw: envelope,
  };
}
export interface ChannelRuntime {
  requireLogin: (deadline?: Deadline) => Promise<void>;
  navigate: (page: Page, url: string, timeout: number) => Promise<void>;
}
async function waitForHeadCards(page: Page, timeout: number): Promise<void> {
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
    const state = (globalThis as unknown as { __initialState?: { global?: { headCardList?: unknown } } }).__initialState;
    const heads = unwrap(state?.global?.headCardList);
    return Array.isArray(heads) && heads.length > 0 && document.querySelectorAll(".head-cards .bili-video-card").length > 0;
  }, undefined, { timeout });
}
export async function loadChannelHeadCards(slug: string, budget: number | Deadline, runtime: ChannelRuntime): Promise<NativeListBatch> {
  const url = channelPageUrl(slug);
  const deadline = budget instanceof Deadline ? budget : new Deadline(budget);
  await runtime.requireLogin(deadline);
  const context = await getContext("bilibili", deadline);
  const page = await context.newPage();
  const remaining = (): number => deadline.remaining();
  try {
    await runtime.navigate(page, url, remaining());
    await waitForHeadCards(page, remaining());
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
      const state = (globalThis as unknown as { __initialState?: { global?: { headCardList?: unknown } } }).__initialState;
      const heads = unwrap(state?.global?.headCardList);
      const dom = Array.from(document.querySelectorAll(".head-cards .bili-video-card")).map((card) => {
        const href = card.querySelector("a[href*='/video/']")?.getAttribute("href") ?? "";
        const match = href.match(/BV[0-9A-Za-z]{10}/);
        return match ? match[0] : null;
      });
      return { state: Array.isArray(heads) ? heads : [], dom };
    });
    if (snapshot.state.length === 0) throw new AppError("parse_failed", "分区头部卡片状态为空");
    return parseChannelHeadCards(snapshot.state, snapshot.dom, { collectedAt: new Date().toISOString(), pageUrl: url, slug });
  } catch (cause) {
    if (cause instanceof AppError) throw cause;
    if (cause instanceof Error && /timeout/i.test(cause.message)) throw new AppError("timeout", "读取分区头部卡片或 DOM 超时", { cause });
    throw new AppError("parse_failed", "分区头部卡片无法读取或与页面不一致", { cause });
  } finally {
    await page.close().catch(() => undefined);
  }
}
export async function loadChannelFeed(slug: string, budget: number | Deadline, runtime: ChannelRuntime): Promise<NativeListBatch> {
  const url = channelPageUrl(slug);
  const deadline = budget instanceof Deadline ? budget : new Deadline(budget);
  await runtime.requireLogin(deadline);
  const context = await getContext("bilibili", deadline);
  const page = await context.newPage();
  const remaining = (): number => deadline.remaining();
  let allowed = 0;
  let blocked = 0;
  let displayId: number | undefined;
  let fromRegion: string | undefined;
  const gate = async (route: import("playwright").Route): Promise<void> => {
    const requestUrl = new URL(route.request().url());
    if (requestUrl.hostname !== "api.bilibili.com" || requestUrl.pathname !== "/x/web-interface/region/feed/rcmd") {
      await route.continue();
      return;
    }
    if (allowed >= 1) {
      blocked += 1;
      await route.abort("blockedbyclient");
      return;
    }
    allowed += 1;
    const nextDisplay = Number(requestUrl.searchParams.get("display_id"));
    if (Number.isSafeInteger(nextDisplay)) displayId = nextDisplay;
    fromRegion = requestUrl.searchParams.get("from_region") ?? undefined;
    await route.continue();
  };
  await page.route("**/x/web-interface/region/feed/rcmd**", gate);
  const xhr = interceptJson<unknown>(
    page,
    (requestUrl) => requestUrl.hostname === "api.bilibili.com" && requestUrl.pathname === "/x/web-interface/region/feed/rcmd",
    remaining(),
  );
  try {
    await runtime.navigate(page, url, remaining());
    await waitForHeadCards(page, remaining());
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    const response = await xhr.promise;
    const data = rec(unwrap(response.json as BiliEnvelope<unknown>, "分区推荐流"));
    const archives = data.archives;
    if (!Array.isArray(archives)) throw new AppError("parse_failed", "分区推荐流响应缺少 archives 数组");
    await page.waitForFunction(
      (expected) => {
        const unwrap = (value: unknown): unknown => {
          let current = value;
          for (let i = 0; i < 3; i += 1) {
            if (current && typeof current === "object" && "_rawValue" in current) current = (current as { _rawValue: unknown })._rawValue;
            else if (current && typeof current === "object" && "_value" in current) current = (current as { _value: unknown })._value;
            else break;
          }
          return current;
        };
        const state = (globalThis as unknown as { __initialState?: { global?: { feedCardList?: unknown } } }).__initialState;
        const feed = unwrap(state?.global?.feedCardList);
        return Array.isArray(feed) && feed.length === expected && document.querySelectorAll(".feed-cards .bili-video-card").length > 0;
      },
      archives.length,
      { timeout: remaining() },
    );
    const pageData = await page.evaluate(() => {
      const unwrap = (value: unknown): unknown => {
        let current = value;
        for (let i = 0; i < 3; i += 1) {
          if (current && typeof current === "object" && "_rawValue" in current) current = (current as { _rawValue: unknown })._rawValue;
          else if (current && typeof current === "object" && "_value" in current) current = (current as { _value: unknown })._value;
          else break;
        }
        return current;
      };
      const state = (globalThis as unknown as { __initialState?: { global?: { feedCardList?: unknown } } }).__initialState;
      const feed = unwrap(state?.global?.feedCardList);
      const stateBvids = Array.isArray(feed) ? feed.map((item) => {
        const bvid = (item as { bvid?: unknown } | null)?.bvid;
        return typeof bvid === "string" ? bvid : null;
      }) : [];
      const dom = Array.from(document.querySelectorAll(".feed-cards .bili-video-card")).map((card) => {
        const href = card.querySelector("a[href*='/video/']")?.getAttribute("href") ?? "";
        const match = href.match(/BV[0-9A-Za-z]{10}/);
        return match ? match[0] : null;
      });
      return { stateBvids, dom };
    });
    if (allowed !== 1) throw new AppError("internal", "分区推荐流批次预算不为 1");
    return parseChannelFeed(response.json, {
      collectedAt: new Date().toISOString(),
      pageUrl: url,
      ...(displayId !== undefined ? { displayId } : {}),
      ...(fromRegion !== undefined ? { fromRegion } : {}),
      blockedRequests: blocked,
      stateBvids: pageData.stateBvids,
      domBvids: pageData.dom,
    });
  } catch (cause) {
    if (cause instanceof AppError) throw cause;
    if (cause instanceof Error && /timeout/i.test(cause.message)) throw new AppError("timeout", "读取分区推荐流或 DOM 超时", { cause });
    throw new AppError("parse_failed", "分区推荐流无法读取或与页面不一致", { cause });
  } finally {
    xhr.cancel("channel feed completed");
    await page.close().catch(() => undefined);
  }
}