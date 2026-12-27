import {registerWorkbenchTools,WORKBENCH_TOOL_NAMES} from './workbench-tools.js';
import {registerDownloadTools,DOWNLOAD_TOOL_NAMES} from './download-tools.js';
import { shouldRouteToResearchChrome } from '../research-browser/routing.js';
import { runResearchCapture } from '../research-browser/service.js';
import {recordWorkbench} from '../workbench/store.js';
import {closeWorkbenches} from '../workbench/panel.js';
import {config as workbenchConfig} from '../core/config.js';
import {withOpsTask,opsBudget,opsIdentity} from '../core/ops-audit.js';
import {diagnostics} from '../core/ops-diagnostics.js';
import {cleanup} from '../core/ops-cleanup.js';
import {dispatchOperation} from '../core/admission.js';
import path from 'node:path';
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerAccess, ACCESS_TOOL_NAMES } from './access.js';
import { z } from "zod";
import { LoginFlowController, MANAGED_LOGIN_PLATFORMS, accountLifecycleCapabilities, type LoginRunner } from '../core/login-flow.js';
import { runDouyinInteractiveLogin } from '../adapters/douyin/interactive-login.js';
import { listHandoffTickets, getHandoffTicket, cancelHandoffTicket, advanceHandoff, withHandoffResumeLock, type HandoffStatus } from '../core/handoffs.js';
import {withHandoffValidation,checkHandoffNativeBoundary,HandoffNativeBoundary} from '../core/handoff-validation.js';
import {withHandoffRequest,handoffRequestDigest} from '../core/handoff-request.js';
import { withLoginControl } from '../core/login-control.js';
import { attachRuntimeRiskAndHandoff, evaluateRuntimeContentSuccess } from '../core/runtime-risk.js';
import { adapterFor, contentAdapterFor, platformRuntimeFor, type PlatformAdapter, type ContentAdapter } from "../adapters/index.js";
import { validateSearch as validateXSearch, validateList as validateXList } from "../adapters/x/index.js";
import { normalizeRedditParent, normalizeRedditPostRef, projectRedditPageDelivery, validateRedditRequest, type RedditOperation } from "../adapters/reddit/index.js";
import { normalizeXRef, normalizeXParent } from "../adapters/x/refs.js";
import { youtubeTimeoutMs } from "../adapters/youtube/index.js";
import { readZhihuCallerList } from "../adapters/zhihu/caller-page.js";
import { readZhihuCallerSearch } from "../adapters/zhihu/caller-search.js";
import { readZhihuCallerComments } from "../adapters/zhihu/caller-comments.js";
import { readZhihuCallerDetail, readZhihuCallerMedia } from "../adapters/zhihu/caller-entity.js";
import { revokeZhihuCallerScope } from "../adapters/zhihu/caller-scope.js";
import { assertZhihuInput } from "../adapters/zhihu/public-input.js";
import { normalizeDouyinVideoRef, validateDouyinList, validateDouyinSearch } from "../adapters/douyin/index.js";
import { normalizeDouyinParent, validateDouyinDetailRef } from "../adapters/douyin/refs.js";
import { readPage } from "../core/list.js";
import { assertCommentIdentitySupported, assertOperationSupported, assertSearchIdentitySupported, nativeContinuationAvailable, type GuardedOperation, type PlatformRuntime } from "../adapters/runtime.js";
import { parseContentIdentity, selectContentRuntime, contentIdentityScope, type ContentIdentity } from '../core/content-identity.js';
import { Deadline } from "../core/deadline.js";
import { presets } from "../core/config.js";
import { accountBindingStatus, type SessionLease } from "../core/session.js";
import { withAccountContext, validateAccountSlot } from "../core/account-context.js";
import { localAccountSlots } from "../core/accounts.js";
import { analyzeMessages, MESSAGE_PLATFORMS, type MessageAnalysisInput } from "../core/message-analysis.js";
import { classifyRisk, riskPolicy, type RiskObservation } from "../core/risk-policy.js";
import { resolveBilibiliTimeoutMs } from "../adapters/bilibili/content-adapter.js";
import type { CursorStore, CursorValue, PageScope } from "../core/cursor.js";
import type { CommentRef, PositionV2 } from "../core/contract-v2.js";
import { AppError, toErrorPayload } from "../core/errors.js";
import { requestBindingContext, rejectIdentity, type RequestBindingContext } from "../adapters/request-context.js";
import { logger } from "../core/logger.js";
import { publicOutput } from "../core/public-output.js";
import { resolveSurface } from "../core/capabilities.js";
import { detailV2, listV2, mediaV2, searchV2 } from "../core/bilibili-v2.js";
import type { CallOptions, ListOptions, TimeoutPreset } from "../core/types.js";

export const TOOL_NAMES = ["search", "detail", "resolve_media", "login_status", "account_login", "handoff_list", "handoff_resume", "handoff_cancel", "ops_diagnostics", "ops_cleanup", "list", "capabilities", "accounts", "account_slots", "messages_analyze", "risk_policy", "risk_classify", "comments", "revoke_account", "account_binding_status", "revoke_caller_scope", ...WORKBENCH_TOOL_NAMES, ...DOWNLOAD_TOOL_NAMES, ...ACCESS_TOOL_NAMES] as const;

function textResult(payload: unknown, isError = false) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(publicOutput(payload), null, 2) }],
    ...(isError ? { isError: true } : {}),
  };
}

function fail(error: unknown, contractVersion?: 1 | 2) {
  if(error instanceof HandoffNativeBoundary)return textResult({validatedContinuation:true});
  const payload = toErrorPayload(error, contractVersion ?? 1);
  logger.warn("tool failed", publicOutput(payload) as Record<string, unknown>);
  return textResult(payload, true);
}

// Bound schema expansion and parsing before any recursive input reaches the handler.
const MAX_COMMENT_ANCESTORS = 16;
function commentRefSchema(): z.ZodType<CommentRef> {
  const fields = { platform: z.string(), id: z.string(), content: z.object({ platform: z.string(), id: z.string() }).strict() };
  let schema: z.ZodType<CommentRef> = z.object(fields).strict();
  for (let depth = 1; depth < MAX_COMMENT_ANCESTORS; depth++) {
    schema = z.object({ ...fields, parent: schema.optional() }).strict();
  }
  return schema;
}

const platformSchema = z.string().optional().describe("平台默认 bilibili；X、YouTube、知乎、抖音、Reddit 与 Instagram 内容显式 platform、contractVersion: 2");
const accountSchema = z.string().optional().describe("本地受管账号槽位；省略保持 default。命名槽位仅用于 capabilities.accountSlotSupport.named 为 true 的平台，不接受路径");
// Preserve undeclared inputs until the explicitly supported v2-only platform gate runs.
const V2_CONTENT_PLATFORMS = new Set(["x", "xiaohongshu", "youtube", "zhihu", "douyin", "reddit", "instagram"]);
function contentGate(input: Record<string, unknown>, operation: "search" | "detail" | "resolve_media" | "list" | "comments"): { identity?: ContentIdentity; context?: RequestBindingContext } {
  if (Object.hasOwn(input, "probeKeyword")) throw new AppError("unsupported", "probeKeyword 仅支持 Instagram 账户主动探测");
  let context: RequestBindingContext | undefined;
  let identity: ContentIdentity | undefined;
  if (input.platform === "instagram") {
    context = requestBindingContext(input, operation);
  } else {
    if (Object.hasOwn(input, "identityProbeKeyword") && !Object.hasOwn(input, "identity")) {
      throw new AppError("invalid_argument", "identityProbeKeyword 需要同时显式选择受管评论身份");
    }
    identity = parseContentIdentity(input, operation);
    if (Object.hasOwn(input, "identityProbeKeyword")) throw new AppError("unsupported", "identityProbeKeyword 仅支持显式 Instagram 受管评论");
  }
  // Reserved evidence input is never silently ignored, even on an unknown platform.
  if (Object.hasOwn(input, "callerPage")) throw new AppError("unsupported", "当前平台原语未声明支持 callerPage");
  if (Object.hasOwn(input, "callerSession")) throw new AppError("unsupported", "callerSession 是保留的调用方元数据；当前平台原语未声明支持");
  if (typeof input.platform !== "string" || !V2_CONTENT_PLATFORMS.has(input.platform)) return { identity, context };
  const label = input.platform === "x" ? "X" : input.platform;
  if (input.contractVersion !== 2) throw new AppError("unsupported", label + " 内容需要 contractVersion: 2", { hint: "使用 contractVersion: 2；search 还需 paginationMode: cursor" });
  if (operation === "search" && input.paginationMode !== "cursor") throw new AppError("unsupported", label + " 搜索需要 paginationMode: cursor", { hint: "使用 contractVersion: 2 和 paginationMode: cursor" });
  for (const key of ["cid", "bvid", "page", "kind", "partitionId"]) if (input[key] !== undefined) throw new AppError("invalid_argument", label + " 不接受旧参数 " + key);
  const fields = {
    search: ["keyword", "limit", "paginationMode", "cursor", "filters", ...(input.platform === "douyin" ? ["verificationMode", "identity"] : [])],
    detail: ["id"], resolve_media: ["id"],
    list: ["surface", "limit", "cursor", "parameters"],
    comments: ["id", "parent", "limit", "cursor", "commentsSource", ...(input.platform === "douyin" ? ["identity"] : [])],
  };
  const allowed = new Set(["platform", "account", "contractVersion", "preset", "timeout_ms", ...fields[operation], ...(context ? ["identity"] : []), ...(context?.operation === "comments" ? ["identityProbeKeyword"] : [])]);
  if (Object.keys(input).some(key => !allowed.has(key))) throw new AppError("unsupported", label + " 当前原语不支持额外参数", { hint: "请查看 capabilities 并仅使用该原语支持的参数" });
  if (input.limit !== undefined && (typeof input.limit !== "number" || !Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > 1000)) throw new AppError("invalid_argument", label + " limit 必须为 1..1000 的安全整数");
  if (input.cursor !== undefined && (typeof input.cursor !== "string" || !input.cursor.trim())) throw new AppError("invalid_argument", label + " cursor 必须为非空字符串");
  if (input.timeout_ms !== undefined && (typeof input.timeout_ms !== "number" || !Number.isFinite(input.timeout_ms) || input.timeout_ms <= 0)) throw new AppError("invalid_argument", label + " timeout_ms 必须为有限正数");
  return { identity, context };
}
/** Consume only the two approved evidence fields; every other field still crosses the unchanged shared gate. */
function entityContentGate(input: Record<string, unknown>, operation: "detail" | "resolve_media" | "comments"): { identity?: ContentIdentity; context?: RequestBindingContext } {
  if (input.platform === "zhihu" && input.contractVersion === 2 && Object.hasOwn(input, "callerSession")) {
    const { callerPage: _page, callerSession: _session, ...remaining } = input;
    return contentGate(remaining, operation);
  } else return contentGate(input, operation);
}
/** YouTube is v2-only with an identical parameter surface to X but different accepted values. */
function youtubeContentGate(input: Record<string, unknown>, operation: "search" | "detail" | "resolve_media" | "list" | "comments"): void {
  if (input.platform !== "youtube") return;
  if (input.contractVersion !== 2) throw new AppError("unsupported", "YouTube 内容需要 contractVersion: 2", { hint: "使用 contractVersion: 2；search 还需 paginationMode: cursor" });
  if (operation === "search" && input.paginationMode !== "cursor") throw new AppError("unsupported", "YouTube 搜索需要 paginationMode: cursor", { hint: "使用 contractVersion: 2 和 paginationMode: cursor" });
  for (const key of ["cid", "bvid", "page", "kind", "partitionId"]) if (input[key] !== undefined) throw new AppError("invalid_argument", "YouTube 不接受旧参数 " + key);
  const fields: Record<string, string[]> = {
    search: ["keyword", "limit", "paginationMode", "cursor", "filters"],
    detail: ["id"], resolve_media: ["id"],
    list: ["surface", "parameters", "limit", "cursor"],
    comments: ["id", "parent", "limit", "cursor"],
  };
  const allowed = new Set(["platform", "account", "contractVersion", "preset", "timeout_ms", ...fields[operation]!]);
  if (Object.keys(input).some(key => !allowed.has(key))) throw new AppError("unsupported", "YouTube 当前原语不支持额外参数", { hint: "请查看 capabilities 并仅使用该原语支持的参数" });
  if (input.limit !== undefined && (typeof input.limit !== "number" || !Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > 1000)) throw new AppError("invalid_argument", "YouTube limit 必须为 1..1000 的安全整数");
  if (input.cursor !== undefined && (typeof input.cursor !== "string" || !input.cursor.trim())) throw new AppError("invalid_argument", "YouTube cursor 必须为非空字符串");
  if (input.timeout_ms !== undefined && (typeof input.timeout_ms !== "number" || !Number.isFinite(input.timeout_ms) || input.timeout_ms <= 0)) throw new AppError("invalid_argument", "YouTube timeout_ms 必须为有限正数");
}
const versionSchema = z.union([z.literal(1), z.literal(2)]).optional().describe("显式选择 v2 契约；B站不传保持旧格式，X/YouTube/Reddit 内容必须传2");

/** Reddit: public inputs are validated before account/runtime lookup, then the
 * registered adapter runs the managed Chrome native route. No other platform changes. */
function redditGate(input: Record<string, unknown>, operation: RedditOperation): void {
  if (input.platform !== "reddit") return;
  validateRedditRequest(operation, input);
  const fields: Record<RedditOperation, string[]> = {
    search: ["keyword", "limit", "paginationMode", "cursor", "filters"],
    list: ["surface", "limit", "cursor", "parameters"],
    detail: ["id"],
    resolveMedia: ["id"],
    comments: ["id", "parent", "limit", "cursor", "commentsSource"],
  };
  const allowed = new Set(["platform", "account", "contractVersion", "preset", "timeout_ms", ...fields[operation]]);
  if (Object.keys(input).some(key => !allowed.has(key))) throw new AppError("unsupported", "Reddit 当前原语不支持额外参数", { hint: "请查看 capabilities 并仅使用该原语支持的参数" });
}

/** 条数与耗时都是调用方的选择；这里只表达"可选"，不给隐含默认判断。 */
const timingSchema = {
  preset: z
    .enum(["fast", "balanced", "patient"])
    .optional()
    .describe("本次等待预算：fast≈10s / balanced≈30s / patient≈90s；不传按 balanced，只作安全上限"),
  timeout_ms: z.number().optional().describe("精确指定本次超时（毫秒），优先于 preset"),
};

function pageDeadline(options: CallOptions, platform?: string): Deadline {
  // Bilibili retains its historical floor/cap; other content runtimes own exact budgets.
  const ms=platform !== undefined && platform !== "bilibili"
    ? options.timeoutMs ?? presets.timeoutMs[options.preset ?? "balanced"]
    : resolveBilibiliTimeoutMs(options);opsBudget(ms);return new Deadline(ms);
}

function timingOptions(preset: TimeoutPreset | undefined, timeoutMs: number | undefined, signal?: AbortSignal): CallOptions {
  return {
    ...(signal ? { signal } : {}),
    ...(preset ? { preset } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  };
}

/** 仅校验新 list 的语义参数；旧工具的参数与适配器行为保持不变。 */
function listOptions(input: {
  kind?: string;
  surface?: string;
  partitionId?: string;
  limit?: number;
  cursor?: string;
  preset?: TimeoutPreset;
  timeout_ms?: number;
}): ListOptions {
  const { partitionId, limit, cursor, preset, timeout_ms } = input;
  let kind = input.kind;
  if (input.surface !== undefined) {
    if (kind !== undefined && kind !== "trending" && kind !== "feed" && kind !== "partition") throw new AppError("invalid_argument", "未知的列表 kind: " + kind);
    kind = resolveSurface(input.surface, partitionId, kind).kind;
  }
  if (kind !== "trending" && kind !== "feed" && kind !== "partition") {
    throw new AppError("invalid_argument", "未知的列表 kind: " + kind, { hint: "可用 trending / feed / partition" });
  }
  if (partitionId !== undefined && !partitionId.trim()) throw new AppError("invalid_argument", "partitionId 不能为空");
  if (kind === "feed" && partitionId !== undefined) throw new AppError("invalid_argument", "feed 不接受 partitionId");
  if (kind === "partition" && partitionId === undefined) throw new AppError("invalid_argument", "partition 必须指定 partitionId");
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) throw new AppError("invalid_argument", "limit 必须是正整数");
  if (cursor !== undefined && !cursor.trim()) throw new AppError("invalid_argument", "cursor 不能为空");
  if (timeout_ms !== undefined && (!Number.isFinite(timeout_ms) || timeout_ms < 1_000)) {
    throw new AppError("invalid_argument", "timeout_ms 必须是至少 1000 的有限毫秒数");
  }
  return {
    kind,
    ...(partitionId !== undefined ? { partitionId } : {}),
    ...(limit !== undefined ? { limit } : {}),
    ...(cursor !== undefined ? { cursor } : {}),
    ...timingOptions(preset, timeout_ms),
  };
}

/** 组装 MCP server；resolver 注入供纯离线内存回归，不改变旧工具契约。 */
export interface McpContentDependencies {
  loginRunner?: LoginRunner;
  loginRunners?: Partial<Record<string, LoginRunner>>;
  opsDir?: string;
  resolveContentAdapter?: (platform: string) => ContentAdapter;
  runtime?: (platform: string) => import("../adapters/runtime.js").PlatformRuntime;
  session?: (platform: string, context?: RequestBindingContext, lease?: SessionLease) => Promise<string>;
  store?: CursorStore;
  revokeAccount?: (platform: string) => Promise<void>;
  accountBindingStatus?: typeof accountBindingStatus;
  transaction?: <T>(platform: string, task: (lease: SessionLease) => Promise<T>, deadline?: Deadline) => Promise<T>;
  researchCapture?: typeof runResearchCapture;
  hasSystemBrowser?: boolean;
}
export function createServer(resolveAdapter: (platform: string) => PlatformAdapter = adapterFor, deps: McpContentDependencies = {}): McpServer {
  const hasInjectedTestDouble = Boolean(
    deps.resolveContentAdapter ||
    deps.runtime ||
    deps.session ||
    resolveAdapter !== adapterFor ||
    (globalThis as Record<string, unknown>).__f07dProcessDependencies,
  );
  const researchRoot = deps.opsDir ? path.dirname(deps.opsDir) : workbenchConfig.dataDir;
  const invokeResearch = deps.researchCapture ?? runResearchCapture;
  const content = (platform: string) => { const adapter = deps.resolveContentAdapter ? deps.resolveContentAdapter(platform) : deps.runtime ? deps.runtime(platform).adapter : contentAdapterFor(platform); if (adapter.platform !== platform) throw new AppError("invalid_argument", "适配器平台不匹配"); return adapter; };
  const runtime = deps.runtime ?? platformRuntimeFor;
  const guard = (platform: string, operation: GuardedOperation, options?: { selected?: PlatformRuntime; context?: RequestBindingContext }) => {
    const { selected, context } = options ?? {};
    if (selected || !deps.resolveContentAdapter || deps.runtime) {
      const capabilities = (selected ?? runtime(platform)).capabilities();
      if (operation === "search") assertSearchIdentitySupported(capabilities, context);
      else if (operation === "comments" && context !== undefined) assertCommentIdentitySupported(capabilities, context);
      else assertOperationSupported(capabilities, operation);
    }
  };
  const contentRuntime = (platform: string, identity?: ContentIdentity): PlatformRuntime | undefined => {
    if (deps.resolveContentAdapter && !deps.runtime) { if (identity === "managed/default") throw new AppError("unsupported", "当前接缝未注册受管身份运行时"); return; }
    const base = runtime(platform); if (base.adapter.platform !== platform) throw new AppError("invalid_argument", "适配器平台不匹配");
    return selectContentRuntime(base, identity);
  };
  const session = (platform: string, lease: SessionLease, options?: { selected?: PlatformRuntime; context?: RequestBindingContext }) => {
    const { selected, context } = options ?? {};
    return deps.session
      ? context ? deps.session(platform, context, lease) : deps.session(platform)
      : selected ? selected.binding(lease, context) : context ? runtime(platform).binding(lease, context) : runtime(platform).binding(lease);
  };
  const transaction = <T>(platform: string, task: (lease: SessionLease) => Promise<T>, deadline?: Deadline) => deps.transaction ? deps.transaction(platform, task, deadline) : runtime(platform).transaction(task, deadline);
  const checkContent = (platform: string, timing: CallOptions) => {
    if (platform !== "bilibili" && timing.signal?.aborted) throw new AppError("timeout", "调用已取消");
  };
  // Await the original lease and cleanup. Cancellation never detaches safety work.
  const contentTransaction = async <T>(platform: string, timing: CallOptions, task: (lease: SessionLease) => Promise<T>, deadline: Deadline, selected?: PlatformRuntime) => {
    checkContent(platform, timing);
    const run = <R>(work: (lease: SessionLease) => Promise<R>) => selected ? selected.transaction(work, deadline) : transaction(platform, work, deadline);
    const result = await run(async lease => { checkContent(platform, timing); return task(lease); });
    checkContent(platform, timing);
    return result;
  };
  const readContent = async <T>(platform: string, kind: GuardedOperation, operation: (adapter: ContentAdapter, lease?: SessionLease) => Promise<T>, timing: CallOptions) => {
    const adapter = content(platform);
    checkContent(platform, timing);
    const invoke = async (lease?: SessionLease) => { checkContent(platform, timing); const value = await operation(adapter, lease); checkContent(platform, timing); return value; };
    const result = await (platform === "bilibili" || deps.resolveContentAdapter && !deps.runtime ? invoke() : runtime(platform).read(kind, (_adapter, lease) => invoke(lease), pageDeadline(timing, platform)));
    checkContent(platform, timing);
    return result;
  };
  async function pageResult<T extends { positions: PositionV2[]; hasMore: boolean | null; nextCursor?: CursorValue }>(scope: Omit<PageScope, "session">, options: { limit?: number; cursor?: string }, timing: CallOptions, fetch: (cursor: CursorValue | undefined, lease: SessionLease, deadline: Deadline) => Promise<T>, bindingOptions: { selected?: PlatformRuntime; context?: RequestBindingContext } = {}) {
    const { selected, context } = bindingOptions;
    const deadline = pageDeadline(timing, scope.platform);
    let fetched = false;
    return contentTransaction(scope.platform, timing, async lease => {
      const observed = await readPage(options, { store: deps.store, nativeContinuationAvailable: deps.resolveContentAdapter && !deps.runtime ? true : nativeContinuationAvailable((selected ?? runtime(scope.platform)).capabilities(), scope.operation as "search" | "list"), scope: async () => {
        if (!fetched) checkContent(scope.platform, timing);
        // Do not skip local generation rechecks after a failed/cancelled fetch.
        const current = await session(scope.platform, lease, { selected, context });
        const targetRuntime = selected ?? (deps.resolveContentAdapter && !deps.runtime ? undefined : runtime(scope.platform));
        const principalSession = !deps.session && targetRuntime?.principalBinding ? await targetRuntime.principalBinding(lease, context) : undefined;
        if (!fetched) checkContent(scope.platform, timing);
        return { ...scope, session: current, ...(principalSession ? { principalSession } : {}) };
      }, fetchPage: async continuation => {
        checkHandoffNativeBoundary();
        fetched = true;
        checkContent(scope.platform, timing);
        const { positions, hasMore, nextCursor, ...metadata } = await fetch(continuation, lease, deadline);
        checkContent(scope.platform, timing);
        return { positions, hasMore, ...(nextCursor != null ? { continuation: nextCursor } : {}), metadata };
      }});
      const delivery = scope.platform === "reddit" ? projectRedditPageDelivery(observed) : observed;
      if (delivery.cached && !deps.session && (!deps.resolveContentAdapter || deps.runtime)) {
        const identity = (selected ?? runtime(scope.platform)).batchIdentity?.(scope.operation as "search" | "list", context);
        if (identity) opsIdentity(identity);
      }
      checkContent(scope.platform, timing);
      return textResult({ ...(delivery.metadata as Omit<T, "positions" | "hasMore" | "nextCursor">), positions: delivery.positions, hasMore: delivery.hasMore, nextCursor: delivery.nextCursor, delivery: delivery.delivery, cached: delivery.cached });
    }, deadline, selected);
  }
  const server = new McpServer({ name: "omni-fetch", version: "0.1.0" });
  registerAccess(server);
  // Every account-aware tool resolves one explicit local slot for its whole handler.
  const accountOf = (request: unknown): string => {
    const value = (request as { account?: unknown } | null | undefined)?.account;
    return validateAccountSlot(typeof value === "string" ? value : "default");
  };
  const assertSlotDeclared = (request: unknown, account: string): void => {
    if (account === "default") return;
    const target = typeof (request as { platform?: unknown } | null)?.platform === "string" ? (request as { platform: string }).platform : "bilibili";
    const capabilities = runtime(target).capabilities() as { accountSlotSupport?: { named?: unknown } } | null;
    if (capabilities?.accountSlotSupport?.named !== true) throw new AppError("unsupported", `平台 ${target} 尚未声明命名账号槽位`, { hint: "省略 account 使用 default；槽位支持以 capabilities 为准" });
  };
  const recordHandoff = (!deps.runtime && !deps.resolveContentAdapter && resolveAdapter === adapterFor) || deps.opsDir !== undefined;
  const failContent = async (
    platform: string,
    error: unknown,
    context: {
      operation: string;
      surface?: string;
      target?: string;
      query?: string;
      parent?: string;
      nextCursor?: string;
      identity?: 'anonymous' | 'managed';
      account?: string;
    },
    contractVersion?: 1 | 2,
  ) => {
    const decorated = recordHandoff
      ? await attachRuntimeRiskAndHandoff(platform, error, {
          ...context,
          stoppedStage: context.operation,
          recordTicket: true,
          opsDir: deps.opsDir,
        })
      : error;
    return fail(decorated, contractVersion);
  };
  const registerTool = server.registerTool.bind(server);
  const handlers=new Map<string,(request:any,extra:any)=>Promise<any>>();
  const resuming=new Map<string,AbortController>();
  (server as unknown as {registerTool:typeof registerTool}).registerTool=((name:string,config:any,handler:(request:any,extra:any)=>unknown)=>{
    const invoke=async(request:any,extra:any)=>{
      let receipt:any;
      try{
        request=config.inputSchema.parse(request);
        const account=accountOf(request);if(!name.startsWith('handoff_'))assertSlotDeclared(request,account);
        const result=await withOpsTask({platform:(name.startsWith('ops_')||['workbench_panel','panel_current_context','video_asr_status'].includes(name)||(WORKBENCH_TOOL_NAMES as readonly string[]).includes(name)&&request.file&&!request.platform)?'local':request.platform??'bilibili',operation:name,account,identity:(name.startsWith('ops_')||(WORKBENCH_TOOL_NAMES as readonly string[]).includes(name))?'local':request.platform==='youtube'?'anonymous':request.platform==='zhihu'?'caller-declared':'unknown',budgetMs:request.online?.timeout_ms??request.timeout_ms??presets.timeoutMs[request.preset as TimeoutPreset??'balanced'],signal:extra.signal,observe:t=>{receipt=t;},...deps.opsDir?{dataDir:path.dirname(deps.opsDir)}:{},enabled:recordHandoff&&name!=='capabilities',readOnly:name==='ops_diagnostics'&&!request.online||['panel_current_context','video_asr_status'].includes(name)},()=>withAccountContext(account,()=>withHandoffRequest(request,async()=>{
          const result=await handler(request,extra);
          if(['search','list','detail','comments','resolve_media','messages_analyze'].includes(name)&&!(result as any)?.isError){try{const body=JSON.parse((result as any).content?.find((v:any)=>v.type==='text')?.text??'null');await recordWorkbench(body,{operation:name,platform:request.platform,account,identity:typeof request.identity==='string'?request.identity:request.identity?.mode,id:request.id??request.bvid,capturePosters:!deps.runtime&&!deps.resolveContentAdapter&&resolveAdapter===adapterFor},deps.opsDir?path.dirname(deps.opsDir):workbenchConfig.dataDir);}catch{logger.warn('workbench index unavailable');}}
          if(request.platform&&request.platform!=='bilibili'&&['search','list','detail','comments','resolve_media','messages_analyze'].includes(name)&&extra.signal?.aborted&&!(result as any)?.isError)throw new AppError('timeout','工作台结果交付前已取消');
          if(['search','list','detail','resolve_media','comments'].includes(name)&&!(result as any)?.isError&&(MESSAGE_PLATFORMS as readonly string[]).includes(request.platform??'bilibili'))evaluateRuntimeContentSuccess(request.platform??'bilibili',{operation:name,titleContainsVerificationWord:JSON.stringify((result as any)?.content??[]).includes('验证码')});
          return result;
        })));
        return receipt?{...result as any,_meta:{...(result as any)?._meta,ops:receipt}}:result;
      }catch(error){const result=fail(error,request?.contractVersion===2||request?.paginationMode==='cursor'?2:1);return receipt?{...result,_meta:{ops:receipt}}:result;}
    };
    handlers.set(name,invoke);return registerTool(name as never,config,invoke as never);
  }) as typeof registerTool;
  const superviseLogin=(platform:string,runner:LoginRunner,injected=false):LoginRunner=>options=>{if(injected&&!deps.opsDir)return runner(options);const deadline=new Deadline(options.timeoutMs);return withOpsTask({platform,operation:'account_login',account:options.account,identity:'managed',budgetMs:options.timeoutMs,signal:options.signal,independent:true,enabled:recordHandoff,...deps.opsDir?{dataDir:path.dirname(deps.opsDir)}:{}},()=>dispatchOperation(platform,'account_login',deadline,options.signal,()=>runner({...options,timeoutMs:deadline.remaining()})));};
  const login = new LoginFlowController(superviseLogin('douyin',deps.loginRunner??runDouyinInteractiveLogin,!!deps.loginRunner),'douyin');
  for (const managedPlatform of MANAGED_LOGIN_PLATFORMS) {
    if (managedPlatform === 'douyin') continue;
    const injected = deps.loginRunners?.[managedPlatform];
    login.register(managedPlatform, superviseLogin(managedPlatform,injected ?? (async ({ account, onState, timeoutMs, signal, probeKeyword, onWaiting }) => {
      onState('waiting_for_user');
      await withLoginControl({ timeoutMs, signal }, () => runtime(managedPlatform).login({ timeoutMs, signal,...(probeKeyword!==undefined?{probeKeyword}:{}),...(managedPlatform==='instagram'?{ready:true as const,onWaiting}: {}) }));
      onState('verifying');
      return { platform: managedPlatform, account: account ?? 'default', state: 'completed', verifiedAt: new Date().toISOString() };
    }),!!injected));
  }
  const onclose = server.server.onclose;
  server.server.onclose = () => { onclose?.();for(const controller of resuming.values())controller.abort();void login.close();void closeWorkbenches(); };
  server.registerTool('account_login', {
    title: '打开或查询人工登录',
    description: '显式开始声明支持受管交互登录平台的专用账号登录（哔哩哔哩/X/小红书/抖音/Reddit/Instagram）：Instagram start 需 probeKeyword，等待本人调用 complete 后才独立验证；小红书仅受管专用 Profile 材料交接、不打开通用弹窗；其它 start 打开专用窗口并立即返回 loginRef，关闭后 status 查询独立恢复验证和发布结果；cancel 取消并等待清理。未声明平台（如 YouTube 匿名、知乎调用方本机管理）在启动后端前拒绝。status 不重新登录。凭据由组件保管，不要求用户向 agent 提供密码或 Cookie。',
    inputSchema: z.object({ platform: z.string().min(1), account: accountSchema, action: z.enum(['start', 'status', 'complete', 'cancel']), loginRef: z.string().min(1).optional(), probeKeyword:z.string().min(1).optional(),timeout_ms: z.number().int().min(1).max(600000).optional() }).strict(),
  }, async request => { try {
    if (request.action === 'start') {
      if (request.loginRef !== undefined) throw new AppError('invalid_argument', 'start 不接受 loginRef');
      if(request.platform==='instagram'&&(!request.probeKeyword||request.timeout_ms!==undefined&&request.timeout_ms>180000))throw new AppError('invalid_argument','Instagram 需明确 probeKeyword 和至多180000毫秒的原始预算');
      if(request.platform!=='instagram'&&request.probeKeyword!==undefined)throw new AppError('invalid_argument','probeKeyword 仅用于 Instagram');
      return textResult(login.start(request.timeout_ms??(request.platform==='instagram'?180000:undefined), request.platform, request.account,{probeKeyword:request.probeKeyword}));
    }
    if (!request.loginRef || request.timeout_ms !== undefined||request.probeKeyword!==undefined) throw new AppError('invalid_argument', 'status/complete/cancel 需要 loginRef，不接受新预算或关键词');
    if(request.action==='complete')return textResult(login.complete(request.loginRef,request.platform,accountOf(request)));
    return textResult(request.action === 'status' ? login.status(request.loginRef, request.platform, accountOf(request)) : await login.cancel(request.loginRef, request.platform, accountOf(request)));
  } catch (error) { return fail(error, 2); } });

  server.registerTool('handoff_cancel',{
    title:'取消暂停票据',description:'显式取消固定平台/账号票据；取消后不能恢复或重放，不撤销账户。',
    inputSchema:z.object({platform:z.string().min(1),account:accountSchema,ticketId:z.string().min(1)}).strict(),
  },async request=>{const ticket=await getHandoffTicket(request.ticketId,{opsDir:deps.opsDir});
    if(!ticket||ticket.platform!==request.platform||ticket.accountRef.account!==accountOf(request))throw new AppError('invalid_argument','票据与平台或账号槽位不一致');
    const cancelled=await cancelHandoffTicket(request.ticketId,{opsDir:deps.opsDir});resuming.get(request.ticketId)?.abort();return textResult(cancelled);
  });
  server.registerTool('handoff_resume',{
    title:'显式恢复暂停目标',description:'使用新显式预算恢复原平台、账号、目标及原有效游标；human_completed 仅记录本人完成信号，独立核验身份和取回原批次后才 resumed_ok。到期、取消及已完成票据拒绝重放。',
    inputSchema:z.object({platform:z.string().min(1),account:accountSchema,ticketId:z.string().min(1),stage:z.enum(['human_completed','continue']),timeout_ms:z.number().int().min(1).max(180000),request:z.record(z.string(),z.unknown())}).strict(),
  },async(request,extra)=>{
    if(resuming.has(request.ticketId))throw new AppError('invalid_argument','票据恢复正在执行');
    const controller=new AbortController(),deadline=new Deadline(request.timeout_ms),options={opsDir:deps.opsDir,signal:controller.signal,deadline};resuming.set(request.ticketId,controller);
    const abort=()=>controller.abort();extra.signal?.addEventListener('abort',abort,{once:true});if(extra.signal?.aborted)abort();
    let timer:NodeJS.Timeout|undefined,poll:NodeJS.Timeout|undefined,watching:Promise<unknown>|undefined;
    const checkTicket=async()=>{const t=await getHandoffTicket(request.ticketId,options);if(!t||['expired','cancelled','resumed_ok'].includes(t.status)){controller.abort();throw new AppError('invalid_argument','票据已到期、取消或完成');}if(controller.signal.aborted)throw new AppError('timeout','票据恢复已取消');deadline.remaining();return t;};
    try{return await withHandoffResumeLock(request.ticketId,deadline.remaining(),async()=>{
      const scope={platform:request.platform,account:accountOf(request)};let ticket=await checkTicket();
      if(ticket.platform!==scope.platform||ticket.accountRef.account!==scope.account)throw new AppError('invalid_argument','票据不属于所选平台或账号');
      const original=request.request,operation=ticket.originalRequest.operation==='resolveMedia'?'resolve_media':ticket.originalRequest.operation;
      if(!['search','list','detail','resolve_media','comments'].includes(operation)||!ticket.originalRequest.requestDigest||handoffRequestDigest(original)!==ticket.originalRequest.requestDigest||(original.platform??'bilibili')!==scope.platform||(original.account??'default')!==scope.account)throw new AppError('invalid_argument','恢复请求与原始完整目标/游标不一致，或旧票据缺少请求摘要；请发起新的显式调用');
      const execute=handlers.get(operation);if(!execute)throw new AppError('unsupported','原操作入口不可用');
      const extraOwned={...extra,signal:controller.signal};
      if(original.cursor!==undefined){
        if(original.contractVersion!==2||operation==='search'&&original.paginationMode!=='cursor')throw new AppError('unsupported','旧格式游标请发起新的显式读取');
        const preflight=await withHandoffValidation(()=>execute({...original,timeout_ms:deadline.remaining()},extraOwned));if(preflight.isError)return textResult({ticket,result:preflight},true);
      }
      ticket=await checkTicket();if(!ticket.attemptId)ticket=await advanceHandoff(request.ticketId,scope,'begin',undefined,options);
      if(request.stage==='human_completed')return textResult(await advanceHandoff(request.ticketId,scope,'human',ticket.attemptId,options));
      timer=setTimeout(abort,Math.min(deadline.remaining(),Math.max(1,Date.parse(ticket.expiresAt)-Date.now())));
      poll=setInterval(()=>{if(!watching)watching=checkTicket().catch(abort).finally(()=>{watching=undefined;});},25);
      return withLoginControl({timeoutMs:deadline.remaining(),deadline,signal:controller.signal},async()=>{
        const caller=scope.platform==='zhihu',anonymous=ticket.identity==='anonymous';
        if(!anonymous&&!caller){
          const observed=await runtime(scope.platform).loginStatus({...typeof original.identityProbeKeyword==='string'?{probeKeyword:original.identityProbeKeyword}:scope.platform==='instagram'&&typeof original.keyword==='string'?{probeKeyword:original.keyword}:{},timeoutMs:deadline.remaining(),signal:controller.signal});
          if(!observed.loggedIn)throw new AppError('login_required','原账号尚未通过独立正向核验');
          ticket=await advanceHandoff(request.ticketId,scope,'identity',ticket.attemptId,options);
        }
        await checkTicket();const result=await execute({...original,timeout_ms:deadline.remaining()},extraOwned);await checkTicket();
        if(!result.isError){
          if(anonymous)ticket=await advanceHandoff(request.ticketId,scope,'identity',ticket.attemptId,options);
          // Caller-managed evidence remains explicitly not attested. Return the
          // successful business result without manufacturing verified identity.
          if(!caller)ticket=await advanceHandoff(request.ticketId,scope,'batch',ticket.attemptId,options);
        }
        return textResult({ticket,result,...caller?{identityVerification:'caller-declared-not-attested'}:{}},Boolean(result.isError));
      });
    },options);}finally{
      if(timer)clearTimeout(timer);if(poll)clearInterval(poll);extra.signal?.removeEventListener('abort',abort);await watching;resuming.delete(request.ticketId);
    }
  });

  server.registerTool('ops_diagnostics',{
    title:'离线优先运行诊断',description:'默认零浏览器、零平台请求，报告绝对数据根、非凭据绑定、锁/租约、冷却、票据及受限审计。在线账号探测须显式目标、managed 身份和预算；不自动登录。',
    inputSchema:z.object({platform:z.string().optional(),account:accountSchema,expectedDataDir:z.string().optional(),online:z.object({target:z.literal('account'),identity:z.literal('managed'),timeout_ms:z.number().int().min(1).max(180000),probeKeyword:z.string().min(1).optional()}).strict().optional()}).strict(),
  },async(request,extra)=>{
    const report=await diagnostics({platform:request.platform,account:request.account,expectedDataDir:request.expectedDataDir,...deps.opsDir?{dataDir:path.dirname(deps.opsDir)}:{}});
    if(!request.online)return textResult(report);
    if(!request.platform||['youtube','zhihu'].includes(request.platform))throw new AppError('unsupported','在线账号探测需要已支持受管平台');
    opsBudget(request.online.timeout_ms);opsIdentity('managed');const deadline=new Deadline(request.online.timeout_ms),probe=await dispatchOperation(request.platform,'login_status',deadline,extra.signal,()=>runtime(request.platform!).loginStatus({timeoutMs:deadline.remaining(),signal:extra.signal,...request.online!.probeKeyword?{probeKeyword:request.online!.probeKeyword}:{}}));
    return textResult({...report,networkRequests:null,browsersStarted:null,mode:'explicit-online',online:{target:'account',identity:'managed',evidence:'explicit-current-probe',probe}});
  });
  server.registerTool('ops_cleanup',{
    title:'受管本地数据清理',description:'显式清理已确认归属的过期游标、审计、终态票据、失活准入及任务临时文件；支持 dryRun。保护有效账号/profile、锁、联接、未知归属和下载成品。',
    inputSchema:z.object({dryRun:z.boolean().default(true),nowMs:z.number().finite().optional(),auditRetentionMs:z.number().int().min(60000).max(90*86400000).optional()}).strict(),
  },async request=>textResult(await cleanup({...request,...deps.opsDir?{dataDir:path.dirname(deps.opsDir)}:{}})));

  server.registerTool('handoff_list', {
    title: '待人工处理清单',
    description: '离线只读查询 <OMNI_DATA_DIR>/ops/handoffs.json 中的无凭据暂停票据（PendingHandoffTicket），不启动浏览器、不发平台请求；到期票据自动投影为 expired，不自动续期或重放。',
    inputSchema: z.object({
      platform: platformSchema,
      account: accountSchema,
      status: z.enum(['waiting_for_human', 'in_progress', 'human_completed', 'resumed_ok', 'expired', 'cancelled']).optional(),
      includeExpired: z.boolean().optional(),
    }).strict(),
  }, async request => { try {
    return textResult(await listHandoffTickets({
      ...(request.platform !== undefined ? { platform: request.platform } : {}),
      ...(request.account !== undefined ? { account: request.account } : {}),
      ...(request.status !== undefined ? { status: request.status as HandoffStatus } : {}),
      ...(request.includeExpired !== undefined ? { includeExpired: request.includeExpired } : {}),
    }, { opsDir: deps.opsDir }));
  } catch (error) { return fail(error, 2); } });

  server.registerTool("account_slots", { title: "本地账号槽位", description: "读取静态槽位支持与本机已观察的槽位目录；不读凭据、不启动浏览器、不发平台请求。", inputSchema: z.object({ platform: platformSchema }).passthrough() },
    async (request) => { try {
      const target = request.platform ?? "bilibili";
      if (request.account !== undefined) throw new AppError("unsupported", "account_slots 不接受 account；本工具列出可用槽位");
      const declared = runtime(target).capabilities() as { accountSlotSupport?: unknown } | null;
      const observed = await localAccountSlots(target);
      return textResult({ platform: target, accountSlotSupport: declared?.accountSlotSupport ?? { default: true, named: false }, accountLifecycle: accountLifecycleCapabilities(target), slots: observed.slots, observationKind: "local_directory_only" });
    } catch (error) { return fail(error); } });

  server.registerTool("accounts", { title: "本地账户状态", description: "读取最近一次登录观察，不发起实时探测。account 可选本地受管槽位，省略保持 default。", inputSchema: z.object({ platform: platformSchema, account: accountSchema, identity: z.unknown().optional() }).passthrough() },
    async (request) => { try { rejectIdentity(request); parseContentIdentity(request, "accounts"); return textResult(await runtime(request.platform ?? "bilibili").accountStatus()); } catch (error) { return fail(error); } });

  server.registerTool("risk_policy", {
    title: "风险规则清单",
    description: "返回指定平台的版本化风险规则、来源、适用入口、信号与恢复条件。advisory 条目仅为可审阅清单，未接入运行时；不探测账号或平台。",
    inputSchema: z.object({ platform: z.string() }).strict(),
  }, async (request) => { try { return textResult(riskPolicy(request.platform)); } catch (error) { return fail(error, 2); } });

  server.registerTool("risk_classify", {
    title: "风险观察分类",
    description: "按调用方提供的当次观察事实分类。普通 403、200 空壳或标题含“验证码”保持 unknown/正常，不推断登录失效；429 的等待值按 seconds/http-date/epoch-ms 解释并回报来源、观察时间和最早重试时间；缺失或坏值记未知。",
    inputSchema: z.object({
      platform: z.string(),
      observedAt: z.string(),
      identity: z.enum(["anonymous", "managed"]).optional(),
      target: z.object({ url: z.string().optional(), operation: z.string().optional(), query: z.string().optional(), parent: z.string().optional() }).passthrough().optional(),
      httpStatus: z.number().optional(),
      retryAfter: z.object({ value: z.union([z.number(), z.string()]), unit: z.enum(["seconds", "http-date", "epoch-ms", "unknown"]), source: z.enum(["http-retry-after", "platform-body", "local-advisory"]).optional() }).passthrough().optional(),
      facts: z.object({
        loginWall: z.boolean().optional(), challenge: z.boolean().optional(), captcha: z.boolean().optional(), verificationRequired: z.boolean().optional(),
        permissionDenied: z.boolean().optional(), accountLocked: z.boolean().optional(), rateLimitMessage: z.boolean().optional(), emptyShell: z.boolean().optional(),
        contentPresent: z.boolean().optional(), networkFailure: z.boolean().optional(), parseFailure: z.boolean().optional(), titleContainsVerificationWord: z.boolean().optional(),
      }).passthrough().optional(),
      liveProbe: z.enum(["logged_in", "logged_out", "unknown"]).optional(),
    }).strict(),
  }, async (request) => { try { return textResult(classifyRisk(request as RiskObservation)); } catch (error) { return fail(error, 2); } });

  server.registerTool("messages_analyze", {
    title: "消息去重与推广辨别",
    description: "按 F09 R8 对调用方本次提供的多平台消息做显式派生：稳定重复、确认对应或完整内容一致的重复可折叠；相似/同链接/短模板仅提示疑似；高频门槛默认3且回传；推广按平台标记、内容证据或未知逐条标注，不传播、不隐藏。仅处理输入，不取数、不补页、不写库。",
    inputSchema: z.object({
      operation: z.enum(["deduplicate", "promotion", "both"]).optional(),
      scope: z.object({ taskId: z.string(), platforms: z.array(z.string()), accounts: z.array(z.object({ platform: z.string(), account: z.string() })).optional() }).passthrough(),
      messages: z.array(z.object({ platform: z.string(), id: z.string() }).passthrough()),
      window: z.object({ from: z.string().optional(), to: z.string().optional() }).passthrough().optional(),
      frequency: z.object({ minOccurrences: z.number().optional() }).passthrough().optional(),
      maxMessages: z.number().optional(),
      maxBytes: z.number().optional(),
    }).strict(),
  }, async (request) => {
    try { return textResult(analyzeMessages(request as MessageAnalysisInput)); }
    catch (error) { return fail(error, 2); }
  });

  server.registerTool("account_binding_status", { title: "本地账户绑定状态", description: "只读历史保存快照和撤销标志；不观察活动浏览器认证、不探测服务端，结果不代表当前登录状态；不返回认证材料或指纹。account 可选本地受管槽位。", inputSchema: z.object({ platform: platformSchema, account: accountSchema, identity: z.unknown().optional() }).passthrough() },
    async (request) => { try {
      rejectIdentity(request);
      parseContentIdentity(request, "account_binding_status");
      const target = request.platform ?? "bilibili";
      const account = validateAccountSlot(typeof request.account === "string" ? request.account : "default");
      if (deps.accountBindingStatus) {
        const binding = await deps.accountBindingStatus(target);
        return textResult({ accountRef: { platform: target, account }, status: binding.status, observationKind: "persisted_snapshot_only" });
      }
      const rt = runtime(target);
      if (rt.bindingDetail) {
        const detail = await rt.bindingDetail();
        return textResult({
          accountRef: { platform: target, account },
          status: detail.status,
          protection: detail.protection,
          ...(detail.protectionNote ? { protectionNote: detail.protectionNote } : {}),
          ...(detail.bindingDomain ? { bindingDomain: detail.bindingDomain } : {}),
          ...(detail.updatedAt ? { updatedAt: detail.updatedAt } : {}),
          ...(detail.principalEpoch ? { principalEpoch: detail.principalEpoch } : {}),
          ...(detail.materialGeneration ? { materialGeneration: detail.materialGeneration } : {}),
          observationKind: "persisted_snapshot_only",
        });
      }
      const binding = await rt.bindingStatus();
      return textResult({ accountRef: { platform: target, account }, status: binding.status, observationKind: "persisted_snapshot_only" });
    } catch (error) { return fail(error); } });

  server.registerTool("revoke_account", { title: "撤销本地账户会话", description: "显式撤销本地账户会话并使旧游标失效；这是有副作用的操作，不删除 profile。account 可选本地受管槽位。", inputSchema: z.object({ platform: platformSchema, account: accountSchema, identity: z.unknown().optional() }).passthrough() },
    async (request) => { try { rejectIdentity(request); parseContentIdentity(request, "revoke_account"); const target = request.platform ?? "bilibili"; const account = validateAccountSlot(typeof request.account === "string" ? request.account : "default"); if (deps.revokeAccount) await deps.revokeAccount(target); else await runtime(target).revoke(); return textResult({ accountRef: { platform: target, account }, revoked: true }); } catch (error) { return fail(error); } });

  server.registerTool("capabilities", {
    title: "平台能力", description: "读取静态能力声明，无需启动浏览器；不表示当前账号登录状态。",
    inputSchema: z.object({ platform: platformSchema, identity: z.unknown().optional() }).passthrough(),
  }, async (request) => {
    try { rejectIdentity(request); parseContentIdentity(request, "capabilities"); if (request.account !== undefined) throw new AppError("unsupported", "capabilities 不接受 account；槽位支持见 accountSlotSupport，使用 account_slots 列出本机槽位"); return textResult(runtime(request.platform ?? "bilibili").capabilities()); } catch (error) { return fail(error); }
  });

  server.registerTool(
    "search",
    {
      title: "搜索平台内容",
      description:
        "按平台访问方式搜索内容并保留原序与 raw。B站使用已登录真实浏览器；X 显式 v2；YouTube 使用匿名 HTTPS 页面状态（不启动浏览器），须 contractVersion:2、paginationMode:cursor。知乎 v2/cursor 使用 callerSession 和 callerPage，同次浏览器原料由调用方提供。抖音须 v2/cursor、identity:managed/default；缺登录按 recovery 调用 account_login，安全验证可显式 verificationMode:manual 交由用户在可见窗口处理。nextCursor 原样续取，一次最多一个新批次，limit 仅限制交付，不自动翻批凑数。",
      inputSchema: z.object({
        keyword: z.string().describe("搜索关键词（非空）"),
        contractVersion: versionSchema,
        limit: z.number().optional().describe("本次交付上限（正整数）；cursor 模式支持 1..1000，不传交付当前批次余项，以 nextCursor 显式续取，不自动跨批凑数。B站旧搜索保留最多50及原 page/limit 语义"),
        page: z.number().optional().describe("B站旧搜索的起始页（正整数，默认1）；cursor 模式不接受 page，YouTube 必须使用 cursor"),
        paginationMode: z.string().optional(),
        cursor: z.string().optional(),
        filters: z.record(z.string(), z.unknown()).optional(),
        callerSession: z.unknown().optional().describe("仅zhihu/v2/cursor搜索：{kind:anonymous|authorized,id,generation}非凭据声明；非独立认证，不接文件路径"),
        callerPage: z.unknown().optional().describe("仅zhihu/v2/cursor搜索：有界page_response内联JSON，representation.responseUrl必填；首批或已交完余项的原生边界提交，不发平台请求"),
        identity: z.unknown().optional().describe('抖音可选 anonymous | managed/default；Instagram v2 cursor search 可选 {"mode":"managed","account":"default"}（省略仍匿名，定义变化即停）；选择本身不是身份认证或隐式登录'),
        verificationMode: z.unknown().optional().describe('仅抖音受管搜索接受 manual：显式打开可见窗口，由用户正常验证后继续同次搜索；不会自动启用'),
        account: accountSchema,
        ...timingSchema,
        platform: platformSchema,
      }).passthrough(),
    },
    async (request, extra) => {
      const { keyword, limit, page, preset, timeout_ms, platform, contractVersion, paginationMode, cursor, filters } = request;
      const account = validateAccountSlot(typeof request.account === "string" ? request.account : "default");
      const timing = timingOptions(preset, timeout_ms, platform !== undefined && platform !== "bilibili" ? extra.signal : undefined);
      try {
        let gate: { identity?: ContentIdentity; context?: RequestBindingContext };
        if (platform === "zhihu" && contractVersion === 2 && paginationMode === "cursor" && Object.hasOwn(request, "callerSession")) {
          const { callerPage: _callerPage, callerSession: _callerSession, ...remainingInput } = request;
          gate = contentGate(remainingInput, "search");
        } else gate = contentGate(request, "search");
        const { identity, context } = gate;
        const verificationMode = request.verificationMode;
        if (verificationMode !== undefined && (verificationMode !== "manual" || platform !== "douyin" || identity !== "managed/default")) throw new AppError("invalid_argument", "manual 验证只适用于抖音显式受管搜索");
        assertZhihuInput(request, "search");
        if (platform === "zhihu") {
          const route = shouldRouteToResearchChrome({ platform: "zhihu", operation: "search", hasCallerPage: request.callerPage !== undefined || request.callerSession !== undefined || cursor !== undefined, hasInjectedTestDouble, hasSystemBrowser: deps.hasSystemBrowser });
          if (route.transport === "research-chrome") {
            return textResult(await invokeResearch({ platform: "zhihu", operation: "search", target: keyword, timeoutMs: timing.timeoutMs, signal: timing.signal, root: researchRoot }));
          }
          return textResult(await readZhihuCallerSearch({ keyword, paginationMode, ...(filters === undefined ? {} : { filters }), ...(request.callerSession === undefined ? {} : { callerSession: request.callerSession }), ...(request.callerPage === undefined ? {} : { callerPage: request.callerPage }), ...(cursor === undefined ? {} : { cursor }), ...(limit === undefined ? {} : { limit }), ...timingOptions(preset, timeout_ms, extra.signal) }, { ...(deps.store ? { store: deps.store } : {}) }));
        }
        youtubeContentGate(request, "search");
        redditGate(request, "search");
        if (platform === "x") validateXSearch({ keyword, paginationMode: "cursor", ...(filters !== undefined ? { filters } : {}), ...timing });
        if (platform === "douyin") validateDouyinSearch({ keyword, paginationMode: "cursor", ...(filters !== undefined ? { filters } : {}), ...timing });
        const target = platform ?? "bilibili";
        if ((target === "xiaohongshu" || target === "douyin" || target === "instagram") && cursor === undefined) {
          const route = shouldRouteToResearchChrome({ platform: target, operation: "search", identity, hasInjectedTestDouble, hasSystemBrowser: deps.hasSystemBrowser });
          if (route.transport === "research-chrome") {
            return textResult(await invokeResearch({ platform: target, operation: "search", target: keyword, timeoutMs: timing.timeoutMs, signal: timing.signal, root: researchRoot }));
          }
        }
        const selected = paginationMode === "cursor" ? contentRuntime(target, identity) : undefined;
        guard(target, "search", { selected, context });
        if (paginationMode !== undefined && paginationMode !== "cursor") throw new AppError("invalid_argument", "paginationMode 仅支持 cursor");
        if (paginationMode === "cursor") {
          if (page !== undefined) throw new AppError("invalid_argument", "cursor 模式不接受 page");
          if (!keyword.trim()) throw new AppError("invalid_argument", "关键词不能为空");
          const adapter = selected?.adapter ?? content(target);
          return await pageResult({ platform: target, account, operation: "search", surface: "search", query: { keyword, ...(filters ? { filters: filters as CursorValue } : {}), ...contentIdentityScope(identity), ...(context ? { identity: context.identity } : {}) } }, { limit, cursor }, timing, (native, lease, deadline) => {
            const options = { keyword, paginationMode: "cursor" as const, ...(verificationMode === "manual" ? { verificationMode: "manual" as const } : {}), ...(filters ? { filters } : {}), ...(native !== undefined ? { cursor: native } : {}), ...contentIdentityScope(identity), ...(context ? { identity: context.identity } : {}), ...timing };
            return deps.resolveContentAdapter && !deps.runtime ? adapter.search(options) : (selected ?? runtime(target)).searchBatch(options, lease, deadline);
          }, { selected: identity === "managed/default" ? selected : undefined, context });
        }
        if (cursor !== undefined || filters !== undefined) throw new AppError("invalid_argument", "cursor 和 filters 需要 cursor 模式");
        if (contractVersion === 2) { const target = platform ?? "bilibili"; const { nextCursor: _nativeCursor, ...result } = await readContent(target, "search", adapter => adapter.search({ keyword, ...(limit !== undefined ? { limit } : {}), ...(page !== undefined ? { page } : {}), ...timing }), timing); return textResult(result); }
        const result = await resolveAdapter(platform ?? "bilibili").search(keyword, {
            ...(limit !== undefined ? { limit } : {}),
            ...(page !== undefined ? { page } : {}),
            ...timing,
          });
        return textResult(result);
      } catch (error) {
        return await failContent(
          platform ?? "bilibili",
          error,
          {
            operation: "search",
            surface: "search",
            ...(typeof keyword === "string" && keyword.trim() ? { query: keyword } : {}),
            ...(typeof cursor === "string" && cursor.trim() ? { nextCursor: cursor } : {}),
            identity: (platform === "youtube" || (platform === "instagram" && !request.identity) || (platform === "douyin" && request.identity !== "managed/default")) ? "anonymous" : "managed",
            account,
          },
          paginationMode === "cursor" ? 2 : contractVersion,
        );
      }
    },
  );

  server.registerTool(
    "detail",
    {
      title: "内容详情",
      description: "按平台原生内容 ID 或支持的内容 URL 读取详情；B站兼容 BV/视频链接，X 显式 v2，YouTube 接受视频 ID 或 watch/shorts/youtu.be URL。raw 保留平台原料并脱敏已知认证材料。",
      inputSchema: z.object({
        bvid: z.string().optional().describe("BV 号或视频 URL（兼容参数）"),
        id: z.string().optional().describe("平台原生内容 ID 或支持的内容 URL"),
        callerSession: z.unknown().optional().describe("仅明确zhihu/v2实体：非凭据kind/id/generation声明，caller-declared-not-attested"),
        callerPage: z.unknown().optional().describe("仅zhihu/v2：问题/文章DOM或回答/文章page_state；媒体支持文章原生封面与DOM正文图片/视频，按输入解析"),
        contractVersion: versionSchema,
        account: accountSchema,
        ...timingSchema,
        platform: platformSchema,
      }).passthrough(),
    },
    async (request, extra) => {
      const { bvid, id, preset, timeout_ms, platform, contractVersion } = request;
      const timing = timingOptions(preset, timeout_ms, platform !== undefined && platform !== "bilibili" ? extra.signal : undefined);
      try {
        entityContentGate(request, "detail");
        assertZhihuInput(request, "detail");
        if (platform === "zhihu") {
          if (!id?.trim()) throw new AppError("invalid_argument", "需要明确知乎内容ID");
          const route = shouldRouteToResearchChrome({ platform: "zhihu", operation: "detail", hasCallerPage: request.callerPage !== undefined || request.callerSession !== undefined, hasInjectedTestDouble, hasSystemBrowser: deps.hasSystemBrowser });
          if (route.transport === "research-chrome") {
            return textResult(await invokeResearch({ platform: "zhihu", operation: "detail", target: id, timeoutMs: timing.timeoutMs, signal: timing.signal, root: researchRoot }));
          }
          return textResult(await readZhihuCallerDetail({ platform, id }, { ...timing, ...(request.callerSession === undefined ? {} : { callerSession: request.callerSession }), ...(request.callerPage === undefined ? {} : { callerPage: request.callerPage }) }, { ...(deps.store ? { store: deps.store } : {}) }));
        }
        youtubeContentGate(request, "detail");
        redditGate(request, "detail");
        const xRef = platform === "x" ? normalizeXRef({ platform, id: id ?? "" }) : platform === "douyin" ? validateDouyinDetailRef({ platform, id: id ?? "" }) : undefined;
        guard(platform ?? "bilibili", "detail");
        if (bvid !== undefined && id !== undefined && bvid !== id) throw new AppError("invalid_argument", "id 与 bvid 冲突");
        const input = id ?? bvid; if (!input?.trim()) throw new AppError("invalid_argument", "需要内容 ID");
        if (contractVersion === 2) {
          const target = platform ?? "bilibili";
          if (target === "xiaohongshu" || target === "douyin" || target === "instagram") {
            const route = shouldRouteToResearchChrome({ platform: target, operation: "detail", hasInjectedTestDouble, hasSystemBrowser: deps.hasSystemBrowser });
            if (route.transport === "research-chrome") {
              return textResult(await invokeResearch({ platform: target, operation: "detail", target: input, timeoutMs: timing.timeoutMs, signal: timing.signal, root: researchRoot }));
            }
          }
          return textResult(await readContent(target, "detail", (adapter, lease) => adapter.detail(xRef ?? { platform: target, id: input }, timing, lease), timing));
        }
        return textResult(await resolveAdapter(platform ?? "bilibili").detail(input, timing));
      } catch (error) {
        return await failContent(
          platform ?? "bilibili",
          error,
          {
            operation: "detail",
            ...(id ?? bvid ? { target: id ?? bvid } : {}),
            identity: (platform === "youtube"||platform === "douyin"||platform === "instagram"||platform === "xiaohongshu"&&request.surface!==undefined) ? "anonymous" : "managed",
            account: validateAccountSlot(typeof request.account === "string" ? request.account : "default"),
          },
          contractVersion,
        );
      }
    },
  );

  server.registerTool(
    "resolve_media",
    {
      title: "解析可播地址",
      description:
        "按平台内容引用解析已观察媒体附件与候选；X 显式 v2，B站保留 streams 视频、audios 音频兼容格式，YouTube 返回本次匿名 Safari 播放响应中实际观察的格式/直链、HLS清单候选、SABR端点及缩略图，缺失直链如实标注；候选不是完整播放保证，本工具不读取清单或分片。不替你挑最优，选哪条由你判断。只返回地址，不下载。",
      inputSchema: z.object({
        bvid: z.string().optional().describe("BV 号或视频 URL（兼容参数）"),
        id: z.string().optional().describe("平台原生内容 ID 或支持的内容 URL"),
        callerSession: z.unknown().optional().describe("仅明确zhihu/v2实体：非凭据kind/id/generation声明，caller-declared-not-attested"),
        callerPage: z.unknown().optional().describe("仅zhihu/v2：问题/文章DOM或回答/文章page_state；媒体支持文章原生封面与DOM正文图片/视频，按输入解析"),
        contractVersion: versionSchema,
        cid: z.number().optional().describe("分 P 的 cid（正整数），省略时取第一个 P；不存在时返回 invalid_argument"),
        account: accountSchema,
        ...timingSchema,
        platform: platformSchema,
      }).passthrough(),
    },
    async (request, extra) => {
      const { bvid, id, cid, preset, timeout_ms, platform, contractVersion } = request;
      const timing = timingOptions(preset, timeout_ms, platform !== undefined && platform !== "bilibili" ? extra.signal : undefined);
      try {
        entityContentGate(request, "resolve_media");
        assertZhihuInput(request, "resolve_media");
        if (platform === "zhihu") {
          if (!id?.trim()) throw new AppError("invalid_argument", "需要明确知乎内容ID");
          return textResult(await readZhihuCallerMedia({ platform, id }, { ...timing, ...(request.callerSession === undefined ? {} : { callerSession: request.callerSession }), ...(request.callerPage === undefined ? {} : { callerPage: request.callerPage }) }, { ...(deps.store ? { store: deps.store } : {}) }));
        }
        youtubeContentGate(request, "resolve_media");
        redditGate(request, "resolveMedia");
        const xRef = platform === "x" ? normalizeXRef({ platform, id: id ?? "" }) : platform === "douyin" ? validateDouyinDetailRef({ platform, id: id ?? "" }) : undefined;
        guard(platform ?? "bilibili", "resolveMedia");
        if (bvid !== undefined && id !== undefined && bvid !== id) throw new AppError("invalid_argument", "id 与 bvid 冲突");
        const input = id ?? bvid; if (!input?.trim()) throw new AppError("invalid_argument", "需要内容 ID");
        if (contractVersion === 2 && cid === undefined) { const target = platform ?? "bilibili"; return textResult(await readContent(target, "resolveMedia", (adapter, lease) => adapter.resolveMedia(xRef ?? { platform: target, id: input }, timing, lease), timing)); }
        const result = await resolveAdapter(platform ?? "bilibili").resolveMedia(input, {
            ...(cid !== undefined ? { cid } : {}),
            ...timing,
          });
        return textResult(contractVersion === 2 ? mediaV2(result) : result);
      } catch (error) {
        return await failContent(
          platform ?? "bilibili",
          error,
          {
            operation: "resolveMedia",
            ...(id ?? bvid ? { target: id ?? bvid } : {}),
            identity: platform === "youtube" ? "anonymous" : "managed",
            account: validateAccountSlot(typeof request.account === "string" ? request.account : "default"),
          },
          contractVersion,
        );
      }
    },
  );

  server.registerTool(
    "login_status",
    {
      title: "登录态",
      description: "检查当前平台登录态，返回账号掩码，不返回任何 cookie 或凭据。Instagram 需显式 probeKeyword，最多60秒、一次身份核验读取；未知/失败不当作登出，本地材料存在不代表实时在线。",
      inputSchema: z.object({ platform: platformSchema, account: accountSchema, probeKeyword: z.string().optional().describe("仅 Instagram：调用方选择的一次性主体核验关键词；不进入内容游标"), identity: z.unknown().optional(), ...timingSchema }).passthrough(),
    },
    async (request, extra) => {
      try {
        const { probeKeyword, preset, timeout_ms, ...rest } = request;
        rejectIdentity(rest);
        parseContentIdentity(rest, "login_status");
        const target = request.platform ?? "bilibili";
        if (target === "instagram") {
          if (Object.keys(rest).some(key => key !== "platform" && key !== "account")) throw new AppError("unsupported", "Instagram 账户探测不支持额外参数");
          return textResult(await runtime(target).loginStatus({ ...(probeKeyword !== undefined ? { probeKeyword } : {}), ...timingOptions(preset, timeout_ms, extra.signal) }));
        }
        if (Object.hasOwn(request, "probeKeyword") || preset !== undefined || timeout_ms !== undefined) throw new AppError("unsupported", "账户探测关键词与预算仅支持显式 Instagram");
        return textResult(target === "bilibili" && !deps.runtime ? await resolveAdapter(target).loginStatus() : await runtime(target).loginStatus());
      } catch (error) {
        return fail(error, request.platform === "instagram" ? 2 : undefined);
      }
    },
  );

  server.registerTool(
    "list",
    {
      title: "读取平台列表",
      description: "读取一个平台原生列表批次，或用 nextCursor 交付已观察批次的余项。limit 只限制本次交付，不自动翻批凑数；保留平台顺序、来源、原料与分页事实。YouTube 当前仅 surface: channel/videos（parameters.channelId）；B站首页/分区当前只交付首批。",
      inputSchema: z.object({
        kind: z.string().optional().describe("列表种类：trending、feed 或 partition；也可使用 surface"),
        contractVersion: versionSchema,
        surface: z.string().optional().describe("稳定列表入口：popular/all、home/feed、channel/head-cards、channel/feed"),
        partitionId: z.string().optional().describe("频道 slug（如 douga）；trending 可选、partition 必填、feed 不接受"),
        parameters: z.record(z.string(), z.unknown()).optional().describe("通用入口查询参数；知乎仅 callerSession:{kind:anonymous|authorized,id,generation}（非凭据声明）"),
        callerPage: z.unknown().optional().describe("仅zhihu/v2/list/explore：有界内联schemaVersion1页面状态或HTML、最终pageUrl/collectedAt/httpStatus与1..32个已执行动作；来源caller-declared-not-attested；首批必需，余项禁止，不执行动作或读取路径。见capabilities输入说明"),
        limit: z.number().optional().describe("本次最多交付多少条（正整数）；不自动翻批凑数"),
        cursor: z.string().optional().describe("上次 list 返回的 nextCursor，原样传回"),
        account: accountSchema,
        ...timingSchema,
        platform: platformSchema,
      }).passthrough(),
    },
    async (request, extra) => {
      const { kind, surface, partitionId, parameters: queryParameters, limit, cursor, preset, timeout_ms, platform, contractVersion } = request;
      const account = validateAccountSlot(typeof request.account === "string" ? request.account : "default");
      const timing = timingOptions(preset, timeout_ms, platform !== undefined && platform !== "bilibili" ? extra.signal : undefined);
      try {
        // The sole approved caller-input dispatcher consumes only this reserved field.
        // Every other parameter still passes the unchanged shared v2-only gate.
        if (platform === "zhihu" && contractVersion === 2 && surface === "explore") {
          const { callerPage: _callerPage, ...remainingInput } = request;
          contentGate(remainingInput, "list");
        } else contentGate(request, "list");
        assertZhihuInput(request, "list");
        youtubeContentGate(request, "list");
        redditGate(request, "list");
        if (platform === "x") validateXList({ surface: surface ?? "", ...(queryParameters !== undefined ? { parameters: queryParameters } : {}), ...timing });
        if (platform === "douyin") validateDouyinList({ surface: surface ?? "", ...(queryParameters !== undefined ? { parameters: queryParameters } : {}), ...timing });
        if (platform === "zhihu") {
          const route = shouldRouteToResearchChrome({ platform: "zhihu", operation: "list", hasCallerPage: request.callerPage !== undefined || request.callerSession !== undefined || cursor !== undefined, hasInjectedTestDouble, hasSystemBrowser: deps.hasSystemBrowser });
          if (route.transport === "research-chrome") {
            return textResult(await invokeResearch({ platform: "zhihu", operation: "list", target: surface, timeoutMs: timing.timeoutMs, signal: timing.signal, root: researchRoot }));
          }
          return textResult(await readZhihuCallerList({ surface: surface ?? "", ...(queryParameters === undefined ? {} : { parameters: queryParameters }), ...(request.callerPage === undefined ? {} : { callerPage: request.callerPage }), ...(limit === undefined ? {} : { limit }), ...(cursor === undefined ? {} : { cursor }), ...timingOptions(preset, timeout_ms, extra.signal) }, { ...(deps.store ? { store: deps.store } : {}) }));
        }
        const target = platform ?? "bilibili";
        guard(target, "list");
        if (contractVersion === 2 && !(cursor?.startsWith("f02.") && target === "bilibili")) {
          if ((target === "xiaohongshu" || target === "douyin") && cursor === undefined) {
            const route = shouldRouteToResearchChrome({ platform: target, operation: "list", hasInjectedTestDouble, hasSystemBrowser: deps.hasSystemBrowser });
            if (route.transport === "research-chrome") {
              return textResult(await invokeResearch({ platform: target, operation: "list", target: surface, timeoutMs: timing.timeoutMs, signal: timing.signal, root: researchRoot }));
            }
          }
          let effectiveSurface: string;
          if (target === "bilibili") {
            const options = listOptions({ kind, surface, partitionId, limit, cursor, preset, timeout_ms });
            effectiveSurface = surface ?? (options.kind === "feed" ? "home/feed" : options.kind === "partition" ? "channel/feed" : options.partitionId ? "channel/head-cards" : "popular/all");
          } else {
            if (!surface || kind !== undefined || partitionId !== undefined) throw new AppError("invalid_argument", "通用列表需要 surface，不能使用 B站参数");
            effectiveSurface = surface;
          }
          if (target === "bilibili" && queryParameters && Object.keys(queryParameters).length) throw new AppError("invalid_argument", "B站列表请使用 partitionId");
          const parameters: Record<string, unknown> = { ...(queryParameters ?? {}), ...(partitionId === undefined ? {} : { partitionId }) };
          const adapter = content(target);
          return await pageResult({ platform: target, account, operation: "list", surface: effectiveSurface, query: parameters as CursorValue }, { limit, cursor }, timing, (native, lease, deadline) => {
            const options = { surface: effectiveSurface, parameters, ...(native !== undefined ? { cursor: native } : {}), ...timing };
            return deps.resolveContentAdapter && !deps.runtime ? adapter.list(options) : runtime(target).listBatch(options, lease, deadline);
          });
        }
        if (queryParameters !== undefined) throw new AppError("invalid_argument", "旧列表不接受 parameters");
        const options = listOptions({ kind, surface, partitionId, limit, cursor, preset, timeout_ms });
        const result = await resolveAdapter(target).list(options);
        return textResult(contractVersion === 2 ? listV2(result) : result);
      } catch (error) {
        return await failContent(
          platform ?? "bilibili",
          error,
          {
            operation: "list",
            ...(surface ? { surface } : kind ? { surface: kind } : {}),
            ...(typeof cursor === "string" && cursor.trim() ? { nextCursor: cursor } : {}),
            identity: platform === "youtube" ? "anonymous" : "managed",
            account,
          },
          contractVersion,
        );
      }
    },
  );

  server.registerTool("revoke_caller_scope", {
    title: "撤销调用方数据声明域",
    description: "仅zhihu/v2：明确撤销本机caller-input缓存/游标域；不读Cookie/profile、不注销平台、不认证声明。同旧声明/旧cursor在ack后新读也拒，不能撤回此前已完成而传输迟到的响应。",
    inputSchema: z.object({ platform: platformSchema, contractVersion: versionSchema, callerSession: z.unknown().optional().describe("严格kind/id/generation非凭据声明"), reason: z.unknown().optional().describe("仅caller-local-revoke或caller-identity-replaced"), ...timingSchema }).passthrough(),
  }, async (request, extra) => {
    const { preset, timeout_ms, ...control } = request;
    try { return textResult(await revokeZhihuCallerScope(control, timingOptions(preset, timeout_ms, extra.signal), { ...(deps.store ? { store: deps.store } : {}) })); }
    catch (error) { return fail(error, 2); }
  });

  server.registerTool("comments", { title: "读取评论", description: "按平台内容引用读取一个评论批次；知乎显式v2 caller JSON支持按类型声明的根首批、Q/A/article指定root线程、question非root父与签名余项；仅Q-root同一运行三批可在已签边界提交cursor+新page_response，不签第四、不声明完整28；无HTTP/浏览器/身份托管，非attested。Reddit 走受管浏览器原生路线读取根评论续批与指定父直接回复；Instagram 显式 managed/default 时须同时提供 identityProbeKeyword；其它平台保持既有范围。", inputSchema: z.object({ contractVersion: versionSchema, ...timingSchema, platform: platformSchema, account: accountSchema, id: z.string(), parent: commentRefSchema().optional().describe("父评论及其祖先，最多 16 层；知乎已证Q/A/article root；question非根父须附线程根祖先并配parentThreadEvidence"), identity: z.unknown().optional().describe('抖音可选 anonymous | managed/default；Instagram v2 comments 可选 {"mode":"managed","account":"default"}（须配 identityProbeKeyword）'), identityProbeKeyword: z.string().optional().describe("Instagram 显式受管评论的一次只读主体核验关键词；不进入内容游标作用域"), cursor: z.string().optional(), limit: z.number().optional(), commentsSource: z.enum(["atom", "native"]).optional().describe("Reddit 可选评论来源：默认或 native 走受管浏览器根评论续批，指定 parent 时请省略"), callerSession: z.unknown().optional().describe("仅zhihu/v2/comments：kind/id/generation非凭据声明，不证明身份"), callerPage: z.unknown().optional().describe("仅知乎已证page_response；Q/A/article指定root须一层parentRootEvidence独立包，question非根父另须parentThreadEvidence，合计2MiB/32动作；余项只cursor、不重交page/proof；仅Q-root已证原生边界可cursor+新page_response") }).passthrough() }, async (request, extra) => {
    const { platform, id, parent: inputParent, cursor, limit, preset, timeout_ms, commentsSource, identityProbeKeyword } = request;
    const account = validateAccountSlot(typeof request.account === "string" ? request.account : "default");
    const timing = timingOptions(preset, timeout_ms, platform !== undefined && platform !== "bilibili" ? extra.signal : undefined);
    try {
      const { identity, context } = entityContentGate(request, "comments");
      youtubeContentGate(request, "comments");
      redditGate(request, "comments");
      assertZhihuInput(request, "comments");
      if (platform === "zhihu") return textResult(await readZhihuCallerComments({ platform, id }, { ...timing, ...(inputParent === undefined ? {} : { parent: inputParent }), ...(cursor === undefined ? {} : { cursor }), ...(limit === undefined ? {} : { limit }), ...(request.callerSession === undefined ? {} : { callerSession: request.callerSession }), ...(request.callerPage === undefined ? {} : { callerPage: request.callerPage }) }, { ...(deps.store ? { store: deps.store } : {}) }));
      const target = platform ?? "bilibili";
      if (commentsSource !== undefined && target !== "reddit") throw new AppError("unsupported", "commentsSource 仅支持 Reddit 评论");
      if (commentsSource === "native" && inputParent !== undefined) throw new AppError("unsupported", "Reddit native 根评论模式不接受 parent", { hint: "指定父回复请省略 commentsSource" });
      const ref = target === "x" ? normalizeXRef({ platform: target, id }) : target === "douyin" ? normalizeDouyinVideoRef({ platform: target, id }) : target === "reddit" ? normalizeRedditPostRef({ platform: target, id }) : { platform: target, id };
      const parent = target === "x" && inputParent ? normalizeXParent(inputParent, ref) : target === "douyin" && inputParent ? normalizeDouyinParent(inputParent, ref) : target === "reddit" && inputParent ? normalizeRedditParent(inputParent, ref) : inputParent;
      if (!id.trim()) throw new AppError("invalid_argument", "内容 ID 为空");
      for (let ancestor = parent; ancestor; ancestor = ancestor.parent) {
        if (!ancestor.id.trim() || ancestor.platform !== target || ancestor.content.platform !== target || ancestor.content.id !== ref.id) throw new AppError("invalid_argument", "父评论与所属内容不一致或 ID 为空");
      }
      const selected=contentRuntime(target,identity),adapter=selected?.adapter??content(target);
      // Default/anonymous calls keep the existing dependency-injection seams.
      // Only the explicit managed variant owns a different transaction/binding.
      const managed = identity === "managed/default" ? selected : undefined;
      // Static capability gates the operation before any account state is touched.
      // The isolated adapter-only injection seam has no runtime declaration.
      if (!deps.resolveContentAdapter || deps.runtime) {
        guard(target, "comments", { selected, context });
      }
      // Default and explicit atom share one scope; only native adds the source
      // binding, so old atom snapshot remainders stay resumable.
      const scope: Omit<PageScope, "session"> = { platform: target, account, operation: "comments", surface: "comments", query: { content: ref, ...(parent ? { parent } : {}), ...(commentsSource === "native" ? { source: "native" } : {}), ...contentIdentityScope(identity), ...(context ? { identity: context.identity } : {}) } as unknown as CursorValue };
      const deadline = pageDeadline(timing, target);
      let fetched = false;
      return await contentTransaction(target, timing, async lease => {
        const delivery = await readPage({ cursor, limit }, { store: deps.store, nativeContinuationAvailable: deps.resolveContentAdapter && !deps.runtime ? true : nativeContinuationAvailable((selected ?? runtime(target)).capabilities(), "comments"), scope: async () => {
          if (!fetched) checkContent(target, timing);
          const current = await session(target, lease, { selected: managed, context });
          const targetRuntime = managed ?? (deps.resolveContentAdapter && !deps.runtime ? undefined : runtime(target));
          const principalSession = !deps.session && targetRuntime?.principalBinding ? await targetRuntime.principalBinding(lease, context) : undefined;
          if (!fetched) checkContent(target, timing);
          return { ...scope, session: current, ...(principalSession ? { principalSession } : {}) };
        }, fetchPage: async native => {
          checkHandoffNativeBoundary();
          fetched = true;
          checkContent(target, timing);
          const options = { ...(parent ? { parent } : {}), ...(native !== undefined ? { cursor: native } : {}), ...(limit !== undefined ? { limit } : {}), ...(commentsSource !== undefined ? { source: commentsSource } : {}), ...contentIdentityScope(identity), ...(context?.operation === "comments" ? { identity: context.identity, identityProbeKeyword: identityProbeKeyword as string } : {}), ...timing };
          const requestRef = target === "reddit" ? { platform: target, id } : ref;
          const result = deps.resolveContentAdapter && !deps.runtime ? await adapter.comments(requestRef, options) : await (selected ?? runtime(target)).commentsBatch(requestRef, options, lease, deadline);
          checkContent(target, timing);
          const { comments, hasMore, nextCursor, ...metadata } = result;
          return { positions: comments, hasMore, ...(nextCursor != null ? { continuation: nextCursor } : {}), metadata };
        } });
        checkContent(target, timing);
        if (delivery.cached && !deps.session && (!deps.resolveContentAdapter || deps.runtime)) {
          const batchIdentity = (selected ?? runtime(target)).batchIdentity?.("comments", context);
          if (batchIdentity) opsIdentity(batchIdentity);
        }
        return textResult({ ...(delivery.metadata as object), comments: delivery.positions, hasMore: delivery.hasMore, nextCursor: delivery.nextCursor, delivery: delivery.delivery, cached: delivery.cached });
      }, deadline, managed);
    } catch (error) {
      return await failContent(
        platform ?? "bilibili",
        error,
        {
          operation: "comments",
          surface: "comments",
          ...(id ? { target: id } : {}),
          ...(inputParent?.id ? { parent: inputParent.id } : {}),
          ...(typeof cursor === "string" && cursor.trim() ? { nextCursor: cursor } : {}),
          identity: (platform === "youtube" || (platform === "instagram" && !request.identity) || (platform === "douyin" && request.identity !== "managed/default")) ? "anonymous" : "managed",
          account,
        },
        2,
      );
    }
  });
  registerWorkbenchTools(server,deps.opsDir?path.dirname(deps.opsDir):workbenchConfig.dataDir);
  registerDownloadTools(server,deps.opsDir?path.dirname(deps.opsDir):workbenchConfig.dataDir);
  return server;
}
