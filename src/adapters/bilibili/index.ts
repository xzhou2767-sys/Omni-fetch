import {currentOpsTask,opsBusinessSuccess,opsIdentity} from '../../core/ops-audit.js';
import {dispatchOperation} from '../../core/admission.js';
import {loginSignal} from '../../core/login-control.js';
import path from "node:path";
import os from "node:os";
import { access, mkdtemp, readFile, rmdir, unlink } from "node:fs/promises";
import type { Page } from "playwright";
import { browserProfileDir, config, presets } from "../../core/config.js";
import { AppError } from "../../core/errors.js";
import { Deadline } from "../../core/deadline.js";
import { interceptJson } from "../../core/intercept.js";
import { logger } from "../../core/logger.js";
import { recordAccountObservation } from "../../core/accounts.js";
import { exportCookies, getContext, getPage, invalidateListSession, verifyManagedActiveAuthentication, withPlatformLock, withSessionLease, type SessionLease } from "../../core/session.js";
import type { CallOptions, LoginStatus, MediaSource, SearchResult, TimeoutPreset, VideoDetail } from "../../core/types.js";
import { API_PATHS, BILI } from "./constants.js";
import { extractBvid, normalizeLimit } from "./input.js";
import { waitForPlayinfo, waitForVideoState } from "./page-state.js";
import { extractCards, parseSearchCards, readSearchMeta } from "./search-dom.js";
import { collectSearchPages } from "./search-pages.js";
import {
  MEDIA_HEADERS,
  parsePlayurl,
  parseSearch,
  parseView,
  unwrap,
  type BiliEnvelope,
  type BiliPlayurlData,
  type BiliSearchData,
  type BiliViewData,
} from "./parse.js";
import { resolveWithYtDlp, ytDlpAvailable } from "./ytdlp.js";
import { runBilibiliChild, guardedBilibiliBatch, listBilibili, listBilibiliBatchInner, type BilibiliBatchOwner } from "./lists.js";
import { observeLoginRequired } from "./login-observation.js";
import { fetchCommentsPage } from "./comments.js";
import type { AdapterCommentOptions, AdapterPage } from "../contract.js";
import type { CommentsV2, ContentRef } from "../../core/contract-v2.js";
import type { ListOptions, ListResult } from "../../core/types.js";
import {commitBilibiliSuccessfulRead,discardBilibiliWorkingSession} from '../../core/session.js';
import {hashPrincipal} from '../../core/principal-digest.js';
import { readList, validateListOptions } from "../../core/list.js";
import { fetchBilibiliPublicDetail, fetchBilibiliPublicPopular } from "./public-http.js";

const PLATFORM = "bilibili";
const CHALLENGE_SELECTOR = ".geetest_panel, .geetest_holder, #biliCaptcha, .captcha-body";
const MAX_TIMEOUT_MS = 10 * 60_000;
/** 只有这些错误值得换一条路径再试；风控、限流、未登录、不存在、内部错误必须原样上报。 */
const FALLBACKABLE = new Set(["timeout", "parse_failed", "unsupported"]);

export { extractBvid };

/** 拦截时同时校验参数，避免把页面上"同类但不同对象"的预取请求当成目标响应。 */
const matchesSearch = (keyword: string) => (url: URL) => {
  if (!API_PATHS.search.test(url.pathname)) return false;
  const received = url.searchParams.get("keyword");
  if (received !== null && received !== keyword) return false;
  if (url.pathname.endsWith("/search/type")) {
    const type = url.searchParams.get("search_type");
    return type === null || type === "video";
  }
  return true;
};

const matchesView = (bvid: string) => (url: URL) => {
  if (!API_PATHS.view.test(url.pathname)) return false;
  const received = url.searchParams.get("bvid");
  return received === null || received === bvid;
};

const matchesPlayurl = (bvid: string) => (url: URL) => {
  if (!API_PATHS.playurl.test(url.pathname)) return false;
  const received = url.searchParams.get("bvid");
  return received === null || received === bvid;
};

/** 条数与时延都由调用方决定；这里只做合法性检查和上限保护。 */
export function resolveTimeoutMs(options: CallOptions): number {
  if (options.timeoutMs !== undefined) {
    if (!Number.isFinite(options.timeoutMs) || options.timeoutMs < 1_000) {
      throw new AppError("invalid_argument", `timeoutMs 必须 ≥ 1000，收到 ${options.timeoutMs}`);
    }
    return Math.min(Math.trunc(options.timeoutMs), MAX_TIMEOUT_MS);
  }
  const preset = options.preset ?? "balanced";
  if (!(preset in presets.timeoutMs)) {
    throw new AppError("invalid_argument", `未知的时延预设: ${String(options.preset)}`, {
      hint: `可用预设: ${Object.keys(presets.timeoutMs).join(" / ")}`,
    });
  }
  return presets.timeoutMs[preset as TimeoutPreset];
}

interface NavData {
  isLogin?: boolean;
  uname?: string;
  mid?: number;
}

function maskName(name: string): string {
  return name.length <= 1 ? "***" : `${name.slice(0, 1)}***`;
}

/** Public probes serialize with account publication and revocation across processes. */
export async function loginStatus(options: { force?: boolean; deadline?: Deadline;signal?:AbortSignal } = {}): Promise<LoginStatus> {
  return withSessionLease(PLATFORM, async lease => dispatchOperation(PLATFORM,'login_status',options.deadline,options.signal,async()=>{
    if(options.signal?.aborted)throw new AppError('timeout','身份探测已取消');
    const context=await getContext(PLATFORM,options.deadline);
    const abort=()=>{void context.close().catch(()=>{});};options.signal?.addEventListener('abort',abort,{once:true});
    try{if(options.signal?.aborted)throw new AppError('timeout','身份探测已取消');const result=await probeLoginStatus(options.deadline);if(options.signal?.aborted)throw new AppError('timeout','身份探测已取消');return result;}
    finally{options.signal?.removeEventListener('abort',abort);if(currentOpsTask())await discardBilibiliWorkingSession(lease);}
  }), options.deadline);
}

/** Caller must already hold the Bilibili platform queue; active browser owns the root lock. */
async function probeLoginStatus(deadline?: Deadline): Promise<LoginStatus> {
  deadline?.remaining();
  const context = await getContext(PLATFORM, deadline);
  let status: LoginStatus;
  try {
    let response;
    try {
      response = await context.request.get(BILI.navApi, {
        headers: { referer: `${BILI.origin}/` },
        timeout: Math.min(15_000, deadline?.remaining() ?? 15_000),
      });
    } catch (cause) {
      if (cause instanceof AppError) throw cause;
      if (cause instanceof Error && /timeout/i.test(cause.message)) throw new AppError("timeout", "读取登录态超时", { cause });
      throw new AppError("network_error", "读取登录态失败（网络或接口异常）", { cause });
    }
    if (response.status() === 429) {
      throw new AppError("rate_limited", "读取登录态被限流（429）", { retryAfterMs: 30_000 });
    }
    if (response.status() === 412) {
      throw new AppError("risk_control", "读取登录态时被风控（412）");
    }
    if (response.status() >= 400) throw new AppError("network_error", `读取登录态失败（HTTP ${response.status()}）`);
    const json = (await response.json()) as BiliEnvelope<NavData>;
    deadline?.remaining();
    if (json.code === -799) {
      throw new AppError("rate_limited", "读取登录态时被限流（code -799）", { retryAfterMs: 30_000 });
    }
    if (json.code === -412 || json.code === -352) {
      throw new AppError("risk_control", `读取登录态被风控（code ${json.code}）`, {
        hint: "需要在浏览器里人工处理验证码；继续自动重试没有意义",
      });
    }
    if (json.code !== 0 && json.code !== -101) {
      throw new AppError("internal", `读取登录态失败（code ${json.code}：${json.message ?? "未知"}`);
    }
    if (json.code === 0 && typeof json.data?.isLogin !== "boolean") throw new AppError("parse_failed", "登录态响应缺少有效状态");
    const loggedIn = json.code === 0 && json.data?.isLogin === true;
    if (!loggedIn) await invalidateListSession(PLATFORM);
    else await verifyManagedActiveAuthentication(PLATFORM, context,undefined,json.data?.mid&&Number.isSafeInteger(json.data.mid)&&json.data.mid>0?hashPrincipal('bilibili','bilibili.dedeuserid.v1',String(json.data.mid)):undefined);
    status = {
      platform: PLATFORM,
      loggedIn,
      checkedAt: new Date().toISOString(),
      ...(loggedIn && json.data?.uname ? { accountHint: maskName(json.data.uname) } : {}),
      ...(loggedIn ? {} : { hint: "运行 npm run login 完成人工登录（专用账号）" }),
    };
  } catch (cause) {
    if (cause instanceof AppError) throw cause;
    throw new AppError("internal", "读取登录态失败（网络或接口异常）", { cause });
  }
  await recordAccountObservation(browserProfileDir(PLATFORM), { loggedIn: status.loggedIn, checkedAt: status.checkedAt, ...(status.accountHint ? { accountHint: status.accountHint } : {}), ...(status.hint ? { hint: status.hint } : {}) });
  return status;
}

/** Retained for compatibility; probes are deliberately never cached. */
export function invalidateLoginCache(): void {}

async function requireLogin(deadline?: Deadline): Promise<void> {
  const status = await probeLoginStatus(deadline);
  if (!status.loggedIn) {
    throw new AppError("login_required", "哔哩哔哩未登录，不能保证结果与真实用户一致", {
      hint: "运行 npm run login 完成人工登录（专用账号）",
    });
  }
}

export function describeNavigationError(error: unknown): AppError {
  if (error instanceof AppError) return error;
  const message = error instanceof Error ? error.message : String(error);
  if (message.includes("412")) {
    return new AppError("risk_control", "打开页面被风控拦截（412）", {
      hint: "降低调用频率，或先在浏览器里人工访问一次该页面",
    });
  }
  if (/timeout|timed[ _-]?out/i.test(message)) {
    return new AppError("timeout", "打开页面超时", { cause: error });
  }
  if (/net::ERR_(?:CONNECTION_[A-Z_]+|NAME_NOT_RESOLVED|NAME_RESOLUTION_FAILED|INTERNET_DISCONNECTED|NETWORK_CHANGED|ADDRESS_UNREACHABLE|PROXY_CONNECTION_FAILED|TUNNEL_CONNECTION_FAILED|DNS_[A-Z_]+)|\b(?:ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH)\b/i.test(message)) {
    return new AppError("network_error", "打开页面时网络连接失败", { cause: error });
  }
  return new AppError("internal", "打开页面失败", { cause: error });
}

/**
 * 验证码页返回 200，只能靠 URL / 精确标题 / DOM 判断。
 * 不能用"包含验证码"这类宽匹配：视频标题和关键词本身也可能带这些词。
 */
async function assertNoChallenge(page: Page): Promise<void> {
  const challenged = await page
    .evaluate((selector) => {
      const title = (document.title ?? "").trim();
      const path = `${location.pathname}${location.search}`;
      const titleHit = /^验证码\s*[_-]?\s*哔哩哔哩/i.test(title) || /^(安全验证|人机验证)/.test(title);
      const urlHit = /\/(verify|captcha|risk)/i.test(path);
      return titleHit || urlHit || document.querySelector(selector) !== null;
    }, CHALLENGE_SELECTOR)
    .catch(() => false);
  if (challenged) {
    invalidateLoginCache();
    throw new AppError("risk_control", "页面出现验证码/安全验证，已被风控", {
      hint: "在浏览器里人工完成一次验证后再试",
    });
  }
}

async function goto(page: Page, url: string, timeoutMs: number): Promise<void> {
  try {
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: timeoutMs });
  } catch (error) {
    const wrapped = describeNavigationError(error);
    if (wrapped.code === "risk_control") invalidateLoginCache();
    throw wrapped;
  }
  await assertNoChallenge(page);
}

export interface SearchOptions extends CallOptions {
  limit?: number;
  page?: number;
}

/**
 * 一页搜索：首屏结果就在页面的 pinia 状态（searchResponse.searchAllResponse）里，
 * 优先读状态；状态缺失时才退回拦截该页自身发出的 search/type。
 */
async function loadSearchPage(
  page: Page,
  keyword: string,
  pageNumber: number,
  remaining: () => number,
): Promise<SearchResult> {
  await goto(page, BILI.searchUrl(keyword, pageNumber), remaining());
  await page
    .waitForSelector(".bili-video-card", { timeout: Math.min(remaining(), 15_000) })
    .catch(() => undefined);
  // “视频”页的结果就是这些卡片；pinia 里那份是综合搜索的另一组数据，页码也不随之变化。
  remaining();
  const cards = await page.evaluate(extractCards);
  const meta = await page.evaluate(readSearchMeta).catch(() => ({}));
  return parseSearchCards(cards, keyword, Number.MAX_SAFE_INTEGER, pageNumber, meta);
}

export async function search(keyword: string, options: SearchOptions = {}): Promise<SearchResult> {
  const trimmed = keyword.trim();
  if (!trimmed) throw new AppError("invalid_argument", "keyword 不能为空");
  const limit = normalizeLimit(options.limit, presets.count.thorough);
  const startPage = options.page ?? 1;
  if (!Number.isInteger(startPage) || startPage < 1) {
    throw new AppError("invalid_argument", `page 必须是正整数，收到 ${options.page}`);
  }
  // 参数校验先于登录态与浏览器启动：调用方拿到的是 invalid_argument，而不是环境错误。
  const deadline = new Deadline(resolveTimeoutMs(options));
  return withBilibiliLock(async () => {
    await requireLogin(deadline);
    const page = await getPage(PLATFORM, deadline);
    const remaining = (): number => deadline.remaining();

    return collectSearchPages(trimmed, startPage, limit, (query, pageNumber) =>
      loadSearchPage(page, query, pageNumber, remaining),
    );
  }, deadline);
}

/** Exactly one complete search page; caller must hold the explicit Bilibili lease. */
export function searchBatchWithLease(keyword: string, pageNumber: number, options: CallOptions, lease: SessionLease, budget?: Deadline): Promise<SearchResult> {
  return guardedBilibiliBatch(lease, owner => searchBatchInner(keyword, pageNumber, options, lease, owner, budget));
}
/** @internal Caller must await under the batch owner guard. */
export function searchBatchInner(keyword: string, pageNumber: number, options: CallOptions, lease: SessionLease, owner: BilibiliBatchOwner, budget?: Deadline): Promise<SearchResult> {
  return runBilibiliChild(owner, lease, async () => {
  const trimmed = keyword.trim();
  if (!trimmed) throw new AppError("invalid_argument", "keyword 不能为空");
  if (!Number.isSafeInteger(pageNumber) || pageNumber < 1) throw new AppError("cursor_expired", "无效的 B站搜索续取位置");
  const deadline = budget ?? new Deadline(resolveTimeoutMs(options));
  return observeLoginRequired(async () => {
    await requireLogin(deadline);
    const page = await getPage(PLATFORM, deadline);
    return collectSearchPages(trimmed, pageNumber, undefined, (query, n) => loadSearchPage(page, query, n, () => deadline.remaining()));
  }, revokeObservedLogin);
  });
}

export function listBatchWithLease(scope: import("../../core/cursor.js").ListScope, next: unknown, options: CallOptions, lease: SessionLease, deadline?: Deadline) {
  return guardedBilibiliBatch(lease, owner => listBatchInner(scope, next, options, lease, owner, deadline));
}
/** @internal Caller must await under the batch owner guard. */
export function listBatchInner(scope: import("../../core/cursor.js").ListScope, next: unknown, options: CallOptions, lease: SessionLease, owner: BilibiliBatchOwner, deadline?: Deadline) {
  return runBilibiliChild(owner, lease, async child => {
    const budget = deadline ?? new Deadline(resolveTimeoutMs(options));
    return observeLoginRequired(() => listBilibiliBatchInner(scope, next, { requireLogin, navigate: goto, timeout: resolveTimeoutMs, invalidateLogin: revokeObservedLogin }, lease, child, budget), revokeObservedLogin);
  });
}

async function pathExists(target: string): Promise<boolean> {
  try { await access(target); return true; } catch { return false; }
}

/**
 * Check without acquiring locks whether Bilibili's managed profile currently has an active/protected lock
 * (profile lock file or admission-state protected holder) or has no saved managed generation at all.
 */
async function shouldUseBilibiliPublicHttp(hasCursor = false): Promise<boolean> {
  if (hasCursor) return false;
  const profileDir = browserProfileDir(PLATFORM);
  if (await pathExists(path.join(profileDir, ".omni-profile.lock"))) return true;
  if (await pathExists(path.join(path.dirname(profileDir), ".omni-profile.lock"))) return true;
  try {
    const raw = await readFile(path.join(config.dataDir, "ops", "admission-state.json"), "utf8");
    const parsed = JSON.parse(raw) as { locks?: Record<string, { protected?: boolean }>; protectedLocks?: Record<string, unknown> };
    const lockEntries = Object.entries(parsed.locks ?? {});
    if (lockEntries.some(([k, v]) => k.includes("bilibili") && v?.protected === true)) return true;
    if (Object.keys(parsed.protectedLocks ?? {}).some((k) => k.includes("bilibili"))) return true;
  } catch {
    // Absence or unreadable admission state simply means no protected lock detected here.
  }
  const hasSavedGeneration =
    (await pathExists(path.join(profileDir, "omni-generations")))
    || (await pathExists(path.join(profileDir, "storage-state.json")));
  return !hasSavedGeneration;
}

export async function detail(input: string, options: CallOptions = {}): Promise<VideoDetail> {
  const bvid = extractBvid(input);
  const deadline = new Deadline(resolveTimeoutMs(options));
  if (await shouldUseBilibiliPublicHttp(false)) {
    try {
      return await dispatchOperation(PLATFORM, "detail", deadline, options.signal ?? loginSignal(), async () => {
        opsIdentity("anonymous");
        const result = await fetchBilibiliPublicDetail(bvid, deadline, {
          ...(options.signal ? { signal: options.signal } : {}),
        });
        opsBusinessSuccess();
        return result;
      });
    } catch (error) {
      const canFallbackToManaged = error instanceof AppError && (error.code === "login_required" || FALLBACKABLE.has(error.code));
      if (!canFallbackToManaged) throw error;
      logger.warn("B站公开直连详情未命中，回退受管浏览器路径", { bvid, code: error.code });
    }
  }
  return withBilibiliLock(async () => {
    await requireLogin(deadline);
    const page = await getPage(PLATFORM, deadline);
    const xhr = interceptJson<BiliEnvelope<BiliViewData>>(page, matchesView(bvid), deadline.remaining());
    try {
      await goto(page, BILI.videoUrl(bvid), deadline.remaining());
      const state = await waitForVideoState(page, deadline.remaining());
      if (state.view) {
        xhr.cancel("已从页面状态取到详情");
        return parseView(state.view as BiliViewData, bvid);
      }
      const intercepted = await xhr.promise;
      return parseView(unwrap(intercepted.json, "视频详情"), bvid);
    } finally {
      xhr.cancel("详情请求已结束");
    }
  }, deadline);
}

export interface ResolveMediaOptions extends CallOptions {
  cid?: number;
}

export async function resolveMedia(input: string, options: ResolveMediaOptions = {}): Promise<MediaSource> {
  const bvid = extractBvid(input);
  const cid = options.cid;
  if (cid !== undefined && (!Number.isInteger(cid) || cid <= 0)) {
    throw new AppError("invalid_argument", `cid 必须是正整数，收到 ${cid}`);
  }
  const deadline = new Deadline(resolveTimeoutMs(options));
  return withBilibiliLock(async () => {
    await requireLogin(deadline);
    const page = await getPage(PLATFORM, deadline);
    const remaining = (): number => deadline.remaining();

    const viewWait = interceptJson<BiliEnvelope<BiliViewData>>(page, matchesView(bvid), remaining());
    let playurlWait = interceptJson<BiliEnvelope<BiliPlayurlData>>(page, matchesPlayurl(bvid), remaining());

    try {
      await goto(page, BILI.videoUrl(bvid), remaining());
      const firstState = await waitForVideoState(page, remaining());
      const detailData = firstState.view
        ? parseView(firstState.view as BiliViewData, bvid)
        : parseView(unwrap((await viewWait.promise).json, "视频详情"), bvid);
      viewWait.cancel("详情已取得");

      let pageIndex = 1;
      let targetCid = cid ?? detailData.pages[0]?.cid ?? firstState.cid ?? 0;
      let playinfo = firstState.playinfo;

      if (cid !== undefined) {
        const index = detailData.pages.findIndex((item) => item.cid === cid);
        if (index < 0) {
          throw new AppError("invalid_argument", `该视频没有 cid=${cid} 的分 P`, {
            hint: `可用 cid：${detailData.pages.map((item) => item.cid).join(", ") || "无"}`,
          });
        }
        pageIndex = index + 1;
        targetCid = detailData.pages[index]!.cid;
        if (index > 0) {
          playurlWait.cancel("切换到指定分 P");
          playurlWait = interceptJson<BiliEnvelope<BiliPlayurlData>>(page, matchesPlayurl(bvid), remaining());
          await goto(page, `${BILI.videoUrl(bvid)}?p=${pageIndex}`, remaining());
          const switched = await waitForVideoState(page, remaining());
          playinfo = switched.playinfo;
        }
      }

      if (playinfo) return parsePlayurl(playinfo as BiliPlayurlData, bvid, targetCid);

      const latePlayinfo = await waitForPlayinfo(page, Math.min(remaining(), 5_000));
      if (latePlayinfo) return parsePlayurl(latePlayinfo as BiliPlayurlData, bvid, targetCid);

      try {
        const intercepted = await playurlWait.promise;
        const data = unwrap(intercepted.json, "播放地址");
        const responseCid = Number.parseInt(new URL(intercepted.url).searchParams.get("cid") ?? "", 10);
        const resolvedCid = targetCid > 0 ? targetCid : Number.isFinite(responseCid) && responseCid > 0 ? responseCid : 0;
        return parsePlayurl(data, bvid, resolvedCid);
      } catch (error) {
        if (error instanceof AppError && !FALLBACKABLE.has(error.code)) throw error;
        logger.warn("playurl 未取到，尝试兜底", { bvid, cid: targetCid, pageIndex, error: String(error) });
        return fallbackSources(page, bvid, targetCid, pageIndex, error, deadline);
      }
    } finally {
      viewWait.cancel("调用已结束");
      playurlWait.cancel("调用已结束");
    }
  }, deadline);
}

async function fallbackSources(
  page: Page,
  bvid: string,
  cid: number,
  pageIndex: number,
  original: unknown,
  deadline: Deadline,
): Promise<MediaSource> {
  deadline.remaining();
  const embedded = await page
    .evaluate(() => (globalThis as { __playinfo__?: unknown }).__playinfo__)
    .catch(() => undefined);
  if (embedded && typeof embedded === "object") {
    try {
      logger.info("using embedded __playinfo__", { bvid });
      const source = parsePlayurl(embedded as BiliPlayurlData, bvid, cid);
      return { ...source, raw: { via: "playinfo", payload: source.raw } };
    } catch (error) {
      logger.warn("__playinfo__ 解析失败", { bvid, error: String(error) });
    }
  }

  const code = original instanceof AppError ? original.code : "internal";
  // 超时不再额外花时间调 yt-dlp：保留原始分类，避免单次调用远超预算。
  if (code !== "timeout" && (await ytDlpAvailable(deadline))) {
    deadline.remaining();
    // This private directory and its sole cookie path belong to this invocation;
    // never overwrite or remove a pre-existing profile/user cookie file.
    const cookieDir = await mkdtemp(path.join(os.tmpdir(), "omni-ytdlp-"));
    const cookieFile = path.join(cookieDir, "cookies.txt");
    let result: Awaited<ReturnType<typeof resolveWithYtDlp>> | undefined;
    try {
      await exportCookies(PLATFORM, cookieFile);
      deadline.remaining();
      const videoUrl = pageIndex > 1 ? `${BILI.videoUrl(bvid)}?p=${pageIndex}` : BILI.videoUrl(bvid);
      result = await resolveWithYtDlp(videoUrl, cookieFile, deadline).catch((error: unknown) => {
        if (error instanceof AppError && error.code === "timeout") throw error;
        logger.warn("yt-dlp 兜底失败", { bvid, error: String(error) });
        return undefined;
      });
    } finally {
      try { await unlink(cookieFile); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      await rmdir(cookieDir);
    }
    if (result) {
      return {
        platform: PLATFORM,
        id: bvid,
        cid,
        kind: result.kind,
        streams: result.streams,
        audios: result.audios,
        headers: { ...MEDIA_HEADERS },
        raw: { via: "yt-dlp", ...(result.raw as Record<string, unknown>) },
      };
    }
  }

  // 兜底也没走通时，保留原始分类，不把风控/限流/超时说成"不支持"。
  throw original instanceof AppError
    ? original
    : new AppError("unsupported", "未能解析出可播地址", { cause: original });
}

async function revokeObservedLogin(): Promise<void> {
  invalidateLoginCache();
  await invalidateListSession(PLATFORM);
}

function withBilibiliLock<T>(action: () => Promise<T>, deadline: Deadline): Promise<T> {
  return withSessionLease(PLATFORM,async lease=>dispatchOperation(PLATFORM,'content',deadline,loginSignal(),async()=>{opsIdentity('managed');try{const result=await action();await commitBilibiliSuccessfulRead(lease);opsBusinessSuccess();if(currentOpsTask())await discardBilibiliWorkingSession(lease);return result;}catch(error){await discardBilibiliWorkingSession(lease).catch(()=>{});throw error;}}),deadline);
}

export async function list(options: ListOptions): Promise<ListResult> {
  validateListOptions(options);
  if (options.kind === "trending" && options.partitionId === undefined && (await shouldUseBilibiliPublicHttp(options.cursor !== undefined))) {
    const budget = new Deadline(resolveTimeoutMs(options));
    try {
      return await readList(options, {
        session: async () => "bilibili.public-http.v1",
        fetchBatch: async (_scope, next) => {
          let page = 1;
          if (next !== undefined) {
            const value = next as { version?: number; page?: number };
            if (!value || typeof value !== "object" || value.version !== 1 || !Number.isSafeInteger(value.page) || (value.page ?? 0) < 2) {
              throw new AppError("cursor_expired", "热门原生续取信息无效");
            }
            page = value.page!;
          }
          return dispatchOperation(PLATFORM, "list", budget, options.signal ?? loginSignal(), async () => {
            opsIdentity("anonymous");
            const result = await fetchBilibiliPublicPopular(page, budget, {
              ...(options.signal ? { signal: options.signal } : {}),
            });
            opsBusinessSuccess();
            return result;
          });
        },
      });
    } catch (error) {
      const canFallback =
        (options.cursor !== undefined && error instanceof AppError && (error.code === "cursor_expired" || error.code === "invalid_argument"))
        || (error instanceof AppError && (error.code === "login_required" || FALLBACKABLE.has(error.code)));
      if (!canFallback) throw error;
    }
  }
  return listBilibili(options, { requireLogin, navigate: goto, timeout: resolveTimeoutMs, invalidateLogin: revokeObservedLogin });
}

/** One native comment page; top-level comments or replies under the supplied parent chain. */
export async function comments(input: string, options: AdapterCommentOptions = {}): Promise<AdapterPage<CommentsV2>> {
  const deadline = new Deadline(resolveTimeoutMs(options));
  return withBilibiliLock(async () => {
    await requireLogin(deadline);
    const context = await getContext(PLATFORM, deadline);
    return fetchCommentsPage(context, { platform: PLATFORM, id: input }, options, deadline);
  }, deadline);
}

/** Exactly one native comment batch under the explicit Bilibili lease. */
export function commentsBatchWithLease(ref: ContentRef, options: AdapterCommentOptions, lease: SessionLease, deadline?: Deadline): Promise<AdapterPage<CommentsV2>> {
  return guardedBilibiliBatch(lease, async () => {
    if (ref.platform !== PLATFORM) throw new AppError("invalid_argument", "评论内容引用不属于 bilibili");
    const budget = deadline ?? new Deadline(resolveTimeoutMs(options));
    return observeLoginRequired(async () => {
      await requireLogin(budget);
      const context = await getContext(PLATFORM, budget);
      return fetchCommentsPage(context, ref, options, budget);
    }, revokeObservedLogin);
  });
}
