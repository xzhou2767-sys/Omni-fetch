import type { APIRequestContext, BrowserContext } from "playwright";
import { AppError } from "../../core/errors.js";
import { Deadline } from "../../core/deadline.js";
import { publicOutput } from "../../core/public-output.js";
import type { CommentRef, CommentsV2, ContentRef, SourceV2 } from "../../core/contract-v2.js";
import type { AdapterCommentOptions, AdapterPage, NativeCursor } from "../contract.js";

type Rec = Record<string, unknown>;
function rec(value: unknown): Rec { return value && typeof value === "object" && !Array.isArray(value) ? value as Rec : {}; }
function num(value: unknown): number | undefined { return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined; }
function text(value: unknown): string | undefined { return typeof value === "string" && value.trim() ? value : undefined; }
function nativeId(value: unknown): string | undefined {
  if (typeof value === "string" && value.trim()) return value;
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return String(value);
  return undefined;
}
function iso(seconds: unknown): string | undefined {
  const value = num(seconds);
  if (value === undefined || value <= 0) return undefined;
  const date = new Date(value * 1000);
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
}

export interface CommentTarget {
  /** Bilibili reply API content type: 1 video, 12 article. */
  type: 1 | 12;
  /** Numeric oid when directly known; video BV needs the view API to resolve aid. */
  oid?: string;
  bvid?: string;
  pageUrl: string;
}

const BVID = /BV[0-9A-Za-z]{10}/;
/** Accept a native id (BV/av/cv) or a platform URL; do not infer a content type from arbitrary text. */
export function parseCommentTarget(input: string): CommentTarget {
  const value = input.trim();
  if (!value) throw new AppError("invalid_argument", "内容 ID 为空");
  const bv = value.match(BVID);
  if (bv) return { type: 1, bvid: bv[0], pageUrl: "https://www.bilibili.com/video/" + bv[0] + "/" };
  const av = value.match(/(?:^|\/)av(\d+)(?:[/?#]|$)/i) ?? value.match(/^av(\d+)$/i);
  if (av) return { type: 1, oid: av[1]!, pageUrl: "https://www.bilibili.com/video/av" + av[1] + "/" };
  const cv = value.match(/(?:^|\/)cv(\d+)(?:[/?#]|$)/i) ?? value.match(/^cv(\d+)$/i);
  if (cv) return { type: 12, oid: cv[1]!, pageUrl: "https://www.bilibili.com/read/cv" + cv[1] + "/" };
  throw new AppError("invalid_argument", "评论目标必须是 BV/av 视频或 cv 文章");
}

export interface ReplyPage {
  comments: CommentsV2["comments"];
  hasMore: boolean | null;
  nextCursor?: NativeCursor;
  source: SourceV2;
  raw?: unknown;
}

export interface ReplyPageOptions {
  content: ContentRef;
  parent?: CommentRef;
  pageUrl: string;
  collectedAt: string;
  requestedPage: number;
}

/** Map one reply API response. Missing native identity fails instead of silently dropping a comment. */
export function commentsPageFromEnvelope(envelope: unknown, options: ReplyPageOptions): AdapterPage<CommentsV2> {
  const body = rec(envelope);
  if (body.code !== 0) throw new AppError("parse_failed", "评论响应状态不是成功");
  const data = rec(body.data);
  const replies = data.replies;
  if (!Array.isArray(replies)) throw new AppError("parse_failed", "评论响应缺少 replies 数组");
  const comments = replies.map((value): CommentsV2["comments"][number] => {
    const reply = rec(value);
    const id = nativeId(reply.rpid) ?? nativeId(reply.rpid_str);
    if (!id) throw new AppError("parse_failed", "评论缺少原生 ID；不会静默跳过");
    const content = rec(reply.content);
    const member = rec(reply.member);
    const publishedAt = iso(reply.ctime);
    const parent = options.parent;
    return {
      ref: { platform: "bilibili", id, content: options.content, ...(parent ? { parent } : {}) },
      ...(text(content.message) ? { text: text(content.message) } : {}),
      ...(text(member.uname) ? { author: text(member.uname) } : {}),
      ...(publishedAt ? { publishedAt } : {}),
      raw: value,
    };
  });
  const page = rec(data.page);
  const pageNumber = num(page.num), pageSize = num(page.size), total = num(page.count);
  const hasMore = pageNumber !== undefined && pageSize !== undefined && pageSize > 0 && total !== undefined
    ? pageNumber * pageSize < total
    : null;
  const nextCursor = hasMore === true ? { pn: options.requestedPage + 1 } : undefined;
  const source: SourceV2 = {
    method: "xhr",
    pageUrl: options.pageUrl,
    tab: "评论",
    collectedAt: options.collectedAt,
    limitations: [
      "评论来自平台 x/v2/reply 接口的一页直接评论；楼中楼预览保留在 raw.replies",
      options.parent ? "按根评论读取回复页；返回的父引用是调用方提供的链路" : "顶层评论按平台页码续取",
    ],
  };
  return publicOutput({
    contractVersion: 2,
    operation: "comments",
    content: options.content,
    comments,
    source,
    hasMore,
    ...(nextCursor !== undefined ? { nextCursor } : {}),
    raw: data,
  }) as AdapterPage<CommentsV2>;
}

export function parseCommentCursor(cursor: NativeCursor | undefined): number {
  if (cursor === undefined) return 1;
  const value = rec(cursor).pn;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > 1_000_000) {
    throw new AppError("cursor_expired", "无效的 B站评论续取位置");
  }
  return value;
}

export function validateCommentParent(parent: CommentRef | undefined, ref: ContentRef): void {
  let depth = 0;
  for (let value = parent; value !== undefined; value = value.parent) {
    depth += 1;
    if (depth > 16) throw new AppError("invalid_argument", "父评论层级超过 16 层");
    if (value.platform !== "bilibili" || !value.id.trim() || value.content.platform !== "bilibili" || value.content.id !== ref.id) {
      throw new AppError("invalid_argument", "父评论与所属内容不一致或 ID 为空");
    }
  }
}

function rootCommentId(parent: CommentRef): string {
  let current = parent;
  while (current.parent !== undefined) current = current.parent;
  return current.id;
}

async function getJson(request: APIRequestContext, url: string, deadline: Deadline, referer: string): Promise<unknown> {
  let response;
  try {
    const timeout = Math.max(1, Math.min(15_000, deadline.remaining()));
    response = await request.get(url, { headers: { referer, origin: "https://www.bilibili.com" }, timeout });
  } catch (cause) {
    if (cause instanceof AppError) throw cause;
    if (/timeout/i.test(String(cause))) throw new AppError("timeout", "评论请求超时", { cause });
    throw new AppError("network_error", "评论请求失败（网络或接口异常）", { cause });
  }
  if (response.status() === 429) throw new AppError("rate_limited", "评论请求被限流（429）", { retryAfterMs: 30_000 });
  if (response.status() === 412) throw new AppError("risk_control", "评论请求触发风控（412）");
  if (response.status() >= 400) throw new AppError("network_error", "评论请求失败（HTTP " + response.status() + "）");
  let body: unknown;
  try { body = await response.json(); }
  catch (cause) { throw new AppError("parse_failed", "评论响应不是合法 JSON", { cause }); }
  const value = rec(body).code;
  if (typeof value !== "number") throw new AppError("parse_failed", "评论响应缺少状态码");
  switch (value) {
    case 0: return body;
    case -101: throw new AppError("login_required", "评论读取需要重新登录", { hint: "运行 npm run login 完成人工登录（专用账号）" });
    case -404: throw new AppError("not_found", "评论目标不存在或已不可见");
    case -799: throw new AppError("rate_limited", "评论请求被限流（code -799）", { retryAfterMs: 30_000 });
    case -412:
    case -352: throw new AppError("risk_control", "评论请求触发风控（code " + value + "）", { hint: "在浏览器里人工完成一次验证后再试" });
    default: throw new AppError("internal", "评论接口返回失败状态");
  }
}

export async function resolveCommentOid(request: APIRequestContext, target: CommentTarget, deadline: Deadline): Promise<string> {
  if (target.oid) return target.oid;
  const body = await getJson(request, "https://api.bilibili.com/x/web-interface/view?bvid=" + encodeURIComponent(target.bvid!), deadline, target.pageUrl);
  const aid = num(rec(rec(body).data).aid);
  if (aid === undefined || aid <= 0 || !Number.isSafeInteger(aid)) throw new AppError("parse_failed", "视频详情缺少有效 aid");
  return String(aid);
}

export async function fetchCommentsPage(context: BrowserContext, ref: ContentRef, options: AdapterCommentOptions, deadline: Deadline): Promise<AdapterPage<CommentsV2>> {
  if (options.limit !== undefined && (!Number.isSafeInteger(options.limit) || options.limit < 1 || options.limit > 1_000)) {
    throw new AppError("invalid_argument", "limit 必须为 1 至 1000 的整数");
  }
  validateCommentParent(options.parent, ref);
  const target = parseCommentTarget(ref.id);
  const pn = parseCommentCursor(options.cursor);
  const oid = await resolveCommentOid(context.request, target, deadline);
  const query = new URLSearchParams({ type: String(target.type), oid, pn: String(pn), ps: "20" });
  let path = "/x/v2/reply";
  if (options.parent) { path = "/x/v2/reply/reply"; query.set("root", rootCommentId(options.parent)); query.set("nohot", "0"); }
  else query.set("sort", "2");
  const body = await getJson(context.request, "https://api.bilibili.com" + path + "?" + query.toString(), deadline, target.pageUrl);
  return commentsPageFromEnvelope(body, {
    content: ref,
    ...(options.parent ? { parent: options.parent } : {}),
    pageUrl: target.pageUrl,
    collectedAt: new Date().toISOString(),
    requestedPage: pn,
  });
}
