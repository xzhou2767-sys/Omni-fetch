import { AppError } from "../core/errors.js";
import type { CallOptions, ListOptions, ListResult, LoginStatus, MediaSource, SearchResult, VideoDetail } from "../core/types.js";
import * as bilibili from "./bilibili/index.js";
import { bilibiliContentAdapter } from "./bilibili/content-adapter.js";
import type { ContentAdapter } from "./contract.js";
import { xRuntime, xContentAdapter } from "./x/index.js";
import { xhsRuntime, xhsContentAdapter } from "./xiaohongshu/index.js";
import { youtubeRuntime, youtubeContentAdapter } from "./youtube/index.js";
import { zhihuRuntime, zhihuContentAdapter } from "./zhihu/index.js";
import { douyinRuntime, douyinContentAdapter } from "./douyin/index.js";
import { redditRuntime, redditContentAdapter } from "./reddit/index.js";
import { instagramRuntime, instagramContentAdapter } from "./instagram/index.js";
import { withSessionLease, revokeAccount, accountBindingStatus, accountBindingDetail, localPrincipalSessionFingerprint } from "../core/session.js";
import { browserProfileDir } from "../core/config.js";
import { currentAccount } from "../core/account-context.js";
import { attachRuntimeRiskAndHandoff } from "../core/runtime-risk.js";
import {Deadline} from '../core/deadline.js';
import {withLoginControl} from '../core/login-control.js';
import { localAccountStatus } from "../core/accounts.js";
import { capabilities } from "../core/capabilities.js";
import { searchBilibiliBatchWithLease, listBilibiliBatchWithLease } from "./bilibili/content-adapter.js";
import { commentsBatchWithLease } from "./bilibili/index.js";
import { legacyBilibiliBinding, type PlatformRuntime } from "./runtime.js";
export type { ContentAdapter, AdapterSearchOptions, AdapterListOptions, AdapterCommentOptions } from "./contract.js";
export { createPlatformRuntime } from "./runtime.js";
export type { PlatformRegistration, PlatformRuntime } from "./runtime.js";

export interface SearchOptions extends CallOptions {
  limit?: number;
  page?: number;
}

export interface ResolveMediaOptions extends CallOptions {
  cid?: number;
}

export interface PlatformAdapter {
  list(options: ListOptions): Promise<ListResult>;
  loginStatus(options?: { force?: boolean }): Promise<LoginStatus>;
  search(keyword: string, options?: SearchOptions): Promise<SearchResult>;
  detail(input: string, options?: CallOptions): Promise<VideoDetail>;
  resolveMedia(input: string, options?: ResolveMediaOptions): Promise<MediaSource>;
}

export const adapters = {
  bilibili: bilibili satisfies PlatformAdapter,
} as const;

/** Production generic registry. Legacy adapterFor remains available unchanged. */
export const contentAdapters = { bilibili: bilibiliContentAdapter, x: xContentAdapter, xiaohongshu: xhsContentAdapter, youtube: youtubeContentAdapter, zhihu: zhihuContentAdapter, douyin: douyinContentAdapter, reddit: redditContentAdapter, instagram: instagramContentAdapter } as const;
export function contentAdapterFor(platform: string): ContentAdapter {
  return platformRuntimeFor(platform).adapter;
}

/** Trusted static registrations only; external platform names are lookup keys, not registrations. */
const platformRuntimes: Readonly<Record<string, PlatformRuntime>> = Object.freeze({
  x: xRuntime,
  xiaohongshu: xhsRuntime,
  youtube: youtubeRuntime,
  zhihu: zhihuRuntime,
  douyin: douyinRuntime,
  reddit: redditRuntime,
  instagram: instagramRuntime,
  bilibili: Object.freeze({
    adapter: bilibiliContentAdapter,
    read: async <T>() : Promise<T> => { throw new AppError("unsupported", "B站使用既有读取流程"); },
    transaction: <T>(task: Parameters<PlatformRuntime['transaction']>[0], deadline?: Parameters<PlatformRuntime['transaction']>[1]) => withSessionLease('bilibili', task, deadline) as Promise<T>,
    binding: legacyBilibiliBinding,
    batchIdentity: () => 'managed' as const,
    principalBinding: async () => localPrincipalSessionFingerprint("bilibili", currentAccount(), browserProfileDir("bilibili")),
    accountStatus: () => localAccountStatus("bilibili"),
    capabilities: () => capabilities("bilibili"),
    loginStatus: (options:CallOptions={}) => {const ms=options.timeoutMs??30000,deadline=new Deadline(ms);return withLoginControl({timeoutMs:ms,deadline,signal:options.signal??new AbortController().signal},()=>bilibili.loginStatus({force:true,deadline,signal:options.signal}));},
    login: async () => { const { interactiveLogin } = await import("../cli/login.js"); await interactiveLogin(); },
    revoke: () => revokeAccount("bilibili"),
    bindingStatus: () => accountBindingStatus("bilibili"),
    bindingDetail: () => accountBindingDetail("bilibili"),
    searchBatch: async (...args: Parameters<typeof searchBilibiliBatchWithLease>) => {
      try { return await searchBilibiliBatchWithLease(...args); }
      catch (error) { throw await attachRuntimeRiskAndHandoff("bilibili", error, { operation: "search", identity: "managed", account: currentAccount(), stoppedStage: "search", recordTicket: false }); }
    },
    listBatch: async (...args: Parameters<typeof listBilibiliBatchWithLease>) => {
      try { return await listBilibiliBatchWithLease(...args); }
      catch (error) { throw await attachRuntimeRiskAndHandoff("bilibili", error, { operation: "list", identity: "managed", account: currentAccount(), stoppedStage: "list", recordTicket: false }); }
    },
    commentsBatch: async (...args: Parameters<typeof commentsBatchWithLease>) => {
      try { return await commentsBatchWithLease(...args); }
      catch (error) { throw await attachRuntimeRiskAndHandoff("bilibili", error, { operation: "comments", identity: "managed", account: currentAccount(), stoppedStage: "comments", recordTicket: false }); }
    },
  }),
});
export function platformRuntimeFor(platform: string): PlatformRuntime {
  const runtime = Object.prototype.hasOwnProperty.call(platformRuntimes, platform) ? platformRuntimes[platform] : undefined;
  if (!runtime) throw new AppError('unsupported', '不支持的平台: ' + platform);
  return runtime;
}

export type AdapterName = keyof typeof adapters;

export function adapterFor(platform: string): PlatformAdapter {
  if (platform === "x") throw new AppError("unsupported", "X 仅支持 contractVersion: 2", { hint: "显式选择 v2；搜索另需 paginationMode: cursor" });
  if (platform === "reddit") throw new AppError("unsupported", "Reddit 仅支持 contractVersion: 2", { hint: "显式选择 v2；搜索另需 paginationMode: cursor，先完成 login --platform reddit" });
  const adapter = Object.prototype.hasOwnProperty.call(adapters, platform)
    ? (adapters as Record<string, PlatformAdapter | undefined>)[platform]
    : undefined;
  if (!adapter) {
    throw new AppError("unsupported", `不支持的平台: ${platform}`, {
      hint: `当前可用平台: ${Object.keys(adapters).join(", ")}`,
    });
  }
  return adapter;
}
