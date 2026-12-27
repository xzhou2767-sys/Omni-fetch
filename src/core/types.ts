export type Platform = "bilibili";

export interface MediaStats {
  play?: number;
  danmaku?: number;
  like?: number;
  coin?: number;
  favorite?: number;
  share?: number;
  reply?: number;
}

/** 视频特有信息；非视频内容不出现 video 块。缺失表示平台未提供，不填 0。 */
export interface VideoInfo {
  durationSec?: number;
}

/**
 * 最小内容外壳：跨平台只统一身份、链接、标题、作者、时间、封面、统计与原始原料。
 * 平台没有的字段就不出现，不伪造空串/0。
 */
export interface ContentItem {
  id: string;
  platform: Platform;
  url: string;
  title?: string;
  author?: string;
  coverUrl?: string;
  publishedAt?: string;
  stats?: MediaStats;
  video?: VideoInfo;
  /** 平台原始条目（不裁剪）；agent 可不用，也可据此自行判断。 */
  raw?: unknown;
}

/**
 * F01 兼容结果类型：搜索/详情仍要求 title、author 与扁平 durationSec。
 * 列表使用 ContentItem（时长在 video.durationSec），两者共用外壳但不强制同一类型。
 */
export interface MediaItem extends ContentItem {
  title: string;
  author: string;
  durationSec: number;
}

export interface SearchResult {
  platform: Platform;
  keyword: string;
  items: MediaItem[];
  fetchedAt: string;
  /** 本次返回对应的平台页码（从 1 开始）。 */
  page: number;
  /** 平台是否还有下一页；不替 agent 决定是否继续。 */
  hasMore: boolean;
  /** 本次调用实际取了几页（不传 limit 时恒为 1）。 */
  pagesFetched?: number;
  /** 平台报告的结果总数（有则透传）。 */
  total?: number;
  /** 本次检索请求的平台响应（含分页信息等）。 */
  raw?: unknown;
}

export interface VideoPageInfo {
  cid: number;
  title: string;
  durationSec: number;
}

export interface VideoDetail extends MediaItem {
  description?: string;
  pages: VideoPageInfo[];
}

export interface MediaStream {
  url: string;
  kind: "video" | "audio";
  height?: number;
  width?: number;
  codec?: string;
  mime?: string;
  /** 平台给出的码率（bps），用于 agent 自行选择清晰度。 */
  bandwidth?: number;
  /** 平台的清晰度 id（如 B 站 qn），透传不解释。 */
  qualityId?: number;
  /** 该地址来自哪条路径：页面接口 / 页内嵌 / yt-dlp。 */
  source: "dash" | "durl" | "playinfo" | "yt-dlp";
}

/**
 * 只给候选，不做选择：排序即判断，交给 agent。
 * streams / audios 保持平台返回顺序。
 */
export interface MediaSource {
  platform: Platform;
  id: string;
  cid: number;
  kind: "dash" | "direct";
  streams: MediaStream[];
  audios: MediaStream[];
  /** 各直链 deadline 中最早的一个；缺失表示平台未给出。 */
  expiresAt?: string;
  /** 取流时需要带上的请求头（平台防盗链），如实给出，不替 agent 决定用哪个下载器。 */
  headers?: Record<string, string>;
  /** 平台原始响应（可能较大，但这是取数能力的原料）。 */
  raw?: unknown;
}

export interface LoginStatus {
  platform: Platform;
  loggedIn: boolean;
  checkedAt: string;
  accountHint?: string;
  hint?: string;
}

/** list 的三类场景：全站热门、首页推荐、分区（最新/热门由 partitionId 是否携带区分）。 */
export type ListKind = "trending" | "feed" | "partition";

/** 列表批次的取数来源；续读快照不改变来源，只额外标 fromSnapshot。 */
export type ListSource = "xhr" | "page_state" | "dom";

export interface ListBatch {
  /** 平台原生批次序号（热门为 pn，从 1 开始）。 */
  index: number;
  /** 本批平台返回的原始条数。 */
  size: number;
  source: ListSource;
  /** 本批首次采集时间；续读沿用，不冒充刷新。 */
  collectedAt: string;
  /** 平台分页事实（页码、no_more 等），原样透传。 */
  platform?: Record<string, unknown>;
  pageUrl: string;
  tab: string;
  /** 本工具的观测，不混入平台分页事实。 */
  observation?: { allowedRequests: number; blockedRequests: number; blockedPages: number[]; domOrderMatched: boolean };
  /** 无签名、无追踪信息的请求身份。 */
  request?: { path: string; parameters: Record<string, string> };
}

export interface ListResult {
  platform: Platform;
  kind: ListKind;
  partitionId?: string;
  items: ContentItem[];
  batch: ListBatch;
  /** 可观察的平台排序入口，不猜推荐算法。 */
  orderSource: string;
  /** 续读游标；没有更多可交付时为 null。 */
  nextCursor: string | null;
  /** 是否仍可继续读取；null 表示平台没有可靠续取事实。 */
  hasMore: boolean | null;
  total?: number;
  /** 数据采集时间；快照续读沿用原始采集时间。 */
  fetchedAt: string;
  /** 本次是否从已观察快照交付（零次访问平台）。 */
  fromSnapshot?: boolean;
  source: ListSource;
  cached: boolean;
  delivery: { offset: number; remaining: number; nativeBatchesRead: number; boundary: "remainder" | "batch_end" | "platform_end" | "unknown" };
  /** 完整批次原料；快照续读仍内联保留，不能静默裁剪。 */
  raw: unknown;
}

export type TimeoutPreset = "fast" | "balanced" | "patient";

export interface CallOptions {
  /** Internal host cancellation; never a public JSON/schema input or cursor query field. */
  signal?: AbortSignal;
  /** 本次调用允许花多长时间（毫秒），优先于预设。 */
  timeoutMs?: number;
  /** 预设：fast≈10s / balanced≈30s / patient≈90s。 */
  preset?: TimeoutPreset;
}

export interface ListOptions extends CallOptions {
  kind: ListKind;
  partitionId?: string;
  limit?: number;
  cursor?: string;
}
