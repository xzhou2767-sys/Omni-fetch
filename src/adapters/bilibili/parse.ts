import type { MediaItem, MediaSource, MediaStream, SearchResult, VideoDetail, VideoPageInfo } from "../../core/types.js";
import { AppError } from "../../core/errors.js";

export interface BiliEnvelope<T> {
  code: number;
  message?: string;
  data?: T | null;
}

/** 统一处理 {code, message, data} 信封；限流、风控、不存在、未登录分别映射。 */
export function unwrap<T>(envelope: BiliEnvelope<T> | undefined, what: string): T {
  if (!envelope || typeof envelope.code !== "number") {
    throw new AppError("parse_failed", `${what}：响应缺少 code`);
  }
  if (envelope.code === 0) {
    if (envelope.data === undefined || envelope.data === null) {
      throw new AppError("parse_failed", `${what}：响应缺少 data`);
    }
    return envelope.data;
  }
  const detail = envelope.message ? `：${envelope.message}` : "";
  // -799 是"请求太频繁"，等一会儿就能好；-412/-352 是风控拦截，再等也没用。
  if (envelope.code === -799) {
    throw new AppError("rate_limited", `${what}：触发平台限流（code ${envelope.code}）${detail}`, {
      retryAfterMs: 30_000,
      hint: "等 30 秒左右再试；这只是频率问题，不是账号被风控",
    });
  }
  if (envelope.code === -412 || envelope.code === -352) {
    throw new AppError("risk_control", `${what}被风控拦截（code ${envelope.code}）${detail}`, {
      hint: "需要在浏览器里人工处理验证码；继续自动重试没有意义",
    });
  }
  if (envelope.code === -101) {
    throw new AppError("login_required", `${what}需要登录${detail}`, { hint: "运行 npm run login 完成人工登录" });
  }
  if (envelope.code === -404 || envelope.code === 62002 || envelope.code === 62004 || envelope.code === 62012) {
    throw new AppError("not_found", `${what}：内容不存在或不可见（code ${envelope.code}）${detail}`);
  }
  if (envelope.code === -403) {
    throw new AppError("unsupported", `${what}：无权访问（私密、已删除或需要更高权限，code ${envelope.code}）${detail}`);
  }
  if (envelope.code === -10403) {
    throw new AppError("unsupported", `${what}：该内容在当前地区不可用（code ${envelope.code}）${detail}`);
  }
  if (envelope.code === 87008) {
    throw new AppError("unsupported", `${what}：需要大会员权限（code ${envelope.code}）${detail}`);
  }
  throw new AppError("internal", `${what}失败（code ${envelope.code}）${detail}`);
}

export interface BiliSearchVideo {
  type?: string;
  mid?: number;
  bvid?: string;
  aid?: number;
  title?: string;
  author?: string;
  pic?: string;
  duration?: string;
  pubdate?: number;
  play?: number;
  video_review?: number;
  arcurl?: string;
  [key: string]: unknown;
}

export interface BiliSearchGroup {
  result_type?: string;
  data?: BiliSearchVideo[];
}

export interface BiliSearchData {
  result?: Array<BiliSearchVideo | BiliSearchGroup>;
  numResults?: number;
  pagesize?: number;
  page?: number;
}

function stripTags(text: string | undefined): string {
  return (text ?? "").replace(/<[^>]*>/g, "").trim();
}

function absoluteUrl(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  if (raw.startsWith("//")) return `https:${raw}`;
  return raw;
}

/** 搜索接口的时长是 "MM:SS" 或 "HH:MM:SS"。 */
export function parseDurationText(text: string | undefined): number {
  if (!text) return 0;
  const parts = text.trim().split(":").map((part) => Number.parseInt(part, 10));
  if (parts.length === 0 || parts.some((part) => !Number.isFinite(part) || part < 0)) return 0;
  return parts.reduce((total, part) => total * 60 + part, 0);
}

function isoFromUnix(seconds: number | undefined): string | undefined {
  if (!seconds || seconds <= 0) return undefined;
  return new Date(seconds * 1000).toISOString();
}

/**
 * 外壳字段只做跨平台对齐；平台原始条目原样放进 raw，不裁剪。
 * agent 可以只用外壳，也可以下钻原始结构自己判断。
 */
function toMediaItem(video: BiliSearchVideo): MediaItem {
  const bvid = video.bvid as string;
  return {
    id: bvid,
    platform: "bilibili",
    url: `https://www.bilibili.com/video/${bvid}/`,
    title: stripTags(video.title),
    author: video.author ?? "",
    durationSec: parseDurationText(video.duration),
    ...(absoluteUrl(video.pic) ? { coverUrl: absoluteUrl(video.pic) } : {}),
    ...(isoFromUnix(video.pubdate) ? { publishedAt: isoFromUnix(video.pubdate) } : {}),
    ...(video.play !== undefined || video.video_review !== undefined
      ? {
          stats: {
            ...(video.play !== undefined ? { play: video.play } : {}),
            ...(video.video_review !== undefined ? { danmaku: video.video_review } : {}),
          },
        }
      : {}),
    raw: video,
  };
}

/**
 * 两种结构：
 * - 视频分类页（search/type）：result 是视频条目数组；
 * - 综合页（search/all/v2）：result 是 [{ result_type, data: [...] }] 分组。
 */
function collectVideos(raw: Array<BiliSearchVideo | BiliSearchGroup>): BiliSearchVideo[] {
  const isGroup = (item: BiliSearchVideo | BiliSearchGroup): item is BiliSearchGroup =>
    typeof (item as BiliSearchGroup).result_type === "string" && Array.isArray((item as BiliSearchGroup).data);
  const groups = raw.filter(isGroup);
  if (groups.length > 0) {
    const entries = groups.find((group) => group.result_type === "video")?.data ?? [];
    return entries.filter((video) => video.type === "video" && typeof video.bvid === "string" && video.bvid.length > 0);
  }
  return raw
    .filter((item) => !("result_type" in item))
    .map((item) => item as BiliSearchVideo)
    .filter((video) => video.type === "video" && typeof video.bvid === "string" && video.bvid.length > 0);
}

export function parseSearch(data: BiliSearchData, keyword: string, limit: number, page = 1): SearchResult {
  const raw = data.result;
  if (!Array.isArray(raw)) {
    throw new AppError("parse_failed", "搜索响应缺少 result 字段", { hint: "页面可能改版，检查 parse.ts 的字段映射" });
  }
  const videos = collectVideos(raw);
  if (raw.length > 0 && videos.length === 0) {
    throw new AppError("parse_failed", "搜索结果里没有视频类型条目", { hint: "关键词可能只命中其它分区，或字段已改名" });
  }
  const pageSize = data.pagesize && data.pagesize > 0 ? data.pagesize : videos.length;
  const total = typeof data.numResults === "number" ? data.numResults : undefined;
  const currentPage = data.page && data.page > 0 ? data.page : page;
  const hasMore = total !== undefined && pageSize > 0 ? currentPage * pageSize < total : false;
  return {
    platform: "bilibili",
    keyword,
    items: videos.slice(0, limit).map(toMediaItem),
    fetchedAt: new Date().toISOString(),
    page: currentPage,
    hasMore,
    ...(total !== undefined ? { total } : {}),
    raw: { page: currentPage, pagesize: pageSize, numResults: total, fetched: videos.length },
  };
}

export interface BiliViewPage {
  cid?: number;
  part?: string;
  duration?: number;
}

export interface BiliViewData {
  bvid?: string;
  title?: string;
  desc?: string;
  pic?: string;
  pubdate?: number;
  duration?: number;
  owner?: { name?: string };
  stat?: { view?: number; danmaku?: number; like?: number; coin?: number; favorite?: number; share?: number; reply?: number };
  pages?: BiliViewPage[];
  [key: string]: unknown;
}

export function parseView(data: BiliViewData, requestedBvid?: string): VideoDetail {
  const bvid = data.bvid ?? requestedBvid;
  if (!bvid) throw new AppError("parse_failed", "详情响应缺少 bvid");
  const pages: VideoPageInfo[] = (data.pages ?? []).map((page, index) => ({
    cid: page.cid ?? 0,
    title: page.part ?? `P${index + 1}`,
    durationSec: page.duration ?? 0,
  }));
  const stats = data.stat;
  return {
    id: bvid,
    platform: "bilibili",
    url: `https://www.bilibili.com/video/${bvid}/`,
    title: stripTags(data.title),
    author: data.owner?.name ?? "",
    durationSec: data.duration ?? 0,
    ...(absoluteUrl(data.pic) ? { coverUrl: absoluteUrl(data.pic) } : {}),
    ...(isoFromUnix(data.pubdate) ? { publishedAt: isoFromUnix(data.pubdate) } : {}),
    ...(data.desc ? { description: data.desc } : {}),
    ...(stats
      ? {
          stats: {
            ...(stats.view !== undefined ? { play: stats.view } : {}),
            ...(stats.danmaku !== undefined ? { danmaku: stats.danmaku } : {}),
            ...(stats.like !== undefined ? { like: stats.like } : {}),
            ...(stats.coin !== undefined ? { coin: stats.coin } : {}),
            ...(stats.favorite !== undefined ? { favorite: stats.favorite } : {}),
            ...(stats.share !== undefined ? { share: stats.share } : {}),
            ...(stats.reply !== undefined ? { reply: stats.reply } : {}),
          },
        }
      : {}),
    pages,
    raw: data,
  };
}

export interface BiliDashStream {
  id?: number;
  baseUrl?: string;
  base_url?: string;
  backupUrl?: string[];
  bandwidth?: number;
  mimeType?: string;
  codecs?: string;
  width?: number;
  height?: number;
}

export interface BiliPlayurlData {
  quality?: number;
  timelength?: number;
  durl?: Array<{ url?: string; backup_url?: string[]; length?: number; order?: number }>;
  dash?: { video?: BiliDashStream[]; audio?: BiliDashStream[] };
  [key: string]: unknown;
}

function toStream(stream: BiliDashStream, kind: "video" | "audio", source: MediaStream["source"]): MediaStream | undefined {
  const url = stream.baseUrl ?? stream.base_url ?? stream.backupUrl?.[0];
  if (!url) return undefined;
  return {
    url,
    kind,
    source,
    ...(stream.height !== undefined ? { height: stream.height } : {}),
    ...(stream.width !== undefined ? { width: stream.width } : {}),
    ...(stream.codecs ? { codec: stream.codecs } : {}),
    ...(stream.mimeType ? { mime: stream.mimeType } : {}),
    ...(stream.bandwidth !== undefined ? { bandwidth: stream.bandwidth } : {}),
    ...(stream.id !== undefined ? { qualityId: stream.id } : {}),
  };
}

/** 直链 query 里的 deadline 是秒级时间戳；没有就是未知。 */
export function deadlineToIso(url: string): string | undefined {
  try {
    const deadline = new URL(url).searchParams.get("deadline");
    if (!deadline) return undefined;
    const seconds = Number.parseInt(deadline, 10);
    if (!Number.isFinite(seconds) || seconds <= 0) return undefined;
    return new Date(seconds * 1000).toISOString();
  } catch {
    return undefined;
  }
}

/** 直链的防盗链请求头：不带 Referer 会被 403。 */
export const MEDIA_HEADERS: Record<string, string> = {
  Referer: "https://www.bilibili.com/",
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36",
};

function earliestDeadline(streams: MediaStream[]): string | undefined {
  const times = streams
    .map((stream) => deadlineToIso(stream.url))
    .filter((value): value is string => value !== undefined)
    .map((value) => Date.parse(value))
    .filter((value) => Number.isFinite(value));
  if (times.length === 0) return undefined;
  return new Date(Math.min(...times)).toISOString();
}

/**
 * 只做事实转换：把平台返回的每条流都列出来，保持平台顺序，不排序、不挑"最优"。
 * 选哪条（清晰度、编码、码率）由 agent 决定。
 */
export function parsePlayurl(data: BiliPlayurlData, bvid: string, cid: number): MediaSource {
  const dash = data.dash;
  if (dash?.video && dash.video.length > 0) {
    const streams = dash.video.map((stream) => toStream(stream, "video", "dash")).filter((s): s is MediaStream => s !== undefined);
    const audios = (dash.audio ?? []).map((stream) => toStream(stream, "audio", "dash")).filter((s): s is MediaStream => s !== undefined);
    if (streams.length === 0) {
      throw new AppError("unsupported", "DASH 响应里没有可用视频流地址", {
        hint: "可能是会员/地区限制；先确认 login_status 或改用 yt-dlp 兜底",
      });
    }
    const expiresAt = earliestDeadline([...streams, ...audios]);
    return {
      platform: "bilibili",
      id: bvid,
      cid,
      kind: "dash",
      streams,
      audios,
      headers: { ...MEDIA_HEADERS },
      ...(expiresAt ? { expiresAt } : {}),
      raw: data,
    };
  }

  const durl = data.durl ?? [];
  const streams = durl
    .filter((entry) => typeof entry.url === "string" && entry.url.length > 0)
    .map<MediaStream>((entry, index) => ({
      url: entry.url as string,
      kind: "video",
      source: "durl",
      ...(entry.order !== undefined ? { qualityId: entry.order } : { qualityId: index + 1 }),
    }));
  if (streams.length > 0) {
    const expiresAt = earliestDeadline(streams);
    return {
      platform: "bilibili",
      id: bvid,
      cid,
      kind: "direct",
      streams,
      audios: [],
      headers: { ...MEDIA_HEADERS },
      ...(expiresAt ? { expiresAt } : {}),
      raw: data,
    };
  }

  throw new AppError("unsupported", "接口没有返回可播地址（可能需要大会员、付费或额外权限）");
}
