#!/usr/bin/env node
import {recordWorkbench} from '../workbench/store.js';
import {dispatchOperation} from '../core/admission.js';
import {withLoginControl} from '../core/login-control.js';
import {currentOpsTask,withOpsTask,opsStopSignal,opsCleanup,opsBudget,opsIdentity} from '../core/ops-audit.js';
import "../core/env.js";
import {handoffRequestDigest} from '../core/handoff-request.js';
import { parseArgs } from "node:util";
import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline/promises";
import { adapterFor, contentAdapterFor, platformRuntimeFor } from "../adapters/index.js";
import { validateSearch as validateXSearch, validateList as validateXList } from "../adapters/x/index.js";
import { normalizeXRef, normalizeXParent } from "../adapters/x/refs.js";
import { youtubeTimeoutMs } from "../adapters/youtube/index.js";
import { normalizeVideoRef as normalizeYouTubeVideoRef } from "../adapters/youtube/refs.js";
import { runZhihuContentCLI, runZhihuScopeCLI } from "../adapters/zhihu/cli.js";
import { normalizeDouyinVideoRef, validateDouyinList, validateDouyinSearch } from "../adapters/douyin/index.js";
import { normalizeDouyinParent, validateDouyinDetailRef } from "../adapters/douyin/refs.js";
import { normalizeRedditParent, normalizeRedditPostRef, projectRedditPageDelivery, validateRedditRequest, type RedditOperation } from "../adapters/reddit/index.js";
import { verifyRedditAnonymousProfile } from "../adapters/reddit/browser-comments.js";
import { readPage } from "../core/list.js";
import { assertCommentIdentitySupported, assertOperationSupported, assertSearchIdentitySupported, nativeContinuationAvailable, type GuardedOperation, type PlatformRuntime } from "../adapters/runtime.js";
import { parseContentIdentity, selectContentRuntime, contentIdentityScope, type ContentIdentity } from '../core/content-identity.js';
import { Deadline } from "../core/deadline.js";
import type { SessionLease } from "../core/session.js";
import { resolveBilibiliTimeoutMs } from "../adapters/bilibili/content-adapter.js";
import { presets,config } from "../core/config.js";
import type { CursorValue, PageScope } from "../core/cursor.js";
import type { PositionV2 } from "../core/contract-v2.js";
import { interactiveLogin } from "./login.js";
import {runDouyinInteractiveLogin} from '../adapters/douyin/interactive-login.js';
import { AppError, toErrorPayload } from "../core/errors.js";
import { assertIdentityRoute, parseIdentityJSON, requestBindingContext, type RequestBindingContext } from "../adapters/request-context.js";
import { logger } from "../core/logger.js";
import { publicOutput } from "../core/public-output.js";
import { closeAll } from "../core/session.js";
import { withAccountContext, validateAccountSlot } from "../core/account-context.js";
import { localAccountSlots } from "../core/accounts.js";
import { accountLifecycleCapabilities } from "../core/login-flow.js";
import { listHandoffTickets, type HandoffStatus } from "../core/handoffs.js";
import { attachRuntimeRiskAndHandoff,evaluateRuntimeContentSuccess } from "../core/runtime-risk.js";
import { analyzeMessages, MESSAGE_PLATFORMS, type MessageAnalysisInput } from "../core/message-analysis.js";
import { classifyRisk, riskPolicy, type RiskObservation } from "../core/risk-policy.js";
import { resolveSurface } from "../core/capabilities.js";
import { detailV2, listV2, mediaV2, searchV2 } from "../core/bilibili-v2.js";
import type { CallOptions, ListOptions, TimeoutPreset } from "../core/types.js";

const HELP = `
  diagnostics [--expected-data-dir <绝对目录>] [--platform 平台] [--account 槽位]
              [--online --target account --identity managed --timeout 毫秒 --probe-keyword 关键词]
  cleanup [--dry-run] [--now <Unix毫秒>] [--audit-retention-ms <毫秒>]
omni-fetch CLI（人用排障入口，与 MCP 共用同一套适配器）
  workbench                     打开最近抓取工作台（无视频环境变量或登记文件）
  panel-current-context         只读当前条目与播放秒数
  video-overview --platform P --id ID [--file 本地视频]
  video-frames --platform P --id ID --seconds 秒
  video-subtitles --platform P --id ID [--subtitle-file 本机SRT/VTT]
  video-asr --platform P --id ID --enabled [--language zh|auto] [--cpu]
  asr-configure --executable whisper-cli路径 --model 多语模型路径 [--gpu auto|cpu]
  download-capabilities             查看八平台图片/视频/实况图/封面/评论配图下载能力（离线）
  download --platform P --id ID --target video|image|images|live_photo|cover|comment_image [--ndjson]

用法：
  npm run cli -- login              打开有头浏览器完成人工登录（专用账号）
  npm run cli -- login-status       打印当前登录态
  Instagram 主动探测：login-status --platform instagram --probe-keyword "<主体核验关键词>" [--timeout 60000]
  Instagram 重新授权：login --platform instagram --probe-keyword "<主体核验关键词>" [--from-profile] [--timeout 180000]
    --from-profile 显式只读导入已登录的专用 default profile；省略时由人在受控浏览器输入，当前交互路径待真实人工验收。
  npm run cli -- capabilities       查看静态能力声明
  npm run cli -- accounts           查看最近观察的本地账户状态
  npm run cli -- account-slots      查看声明的槽位支持、受管登录生命周期能力与本机已观察槽位（离线）
  npm run cli -- handoff-list [--platform 平台] [--account 槽位] [--status 状态] [--include-expired]
                                    离线只读查看待人工处理暂停票据（<OMNI_DATA_DIR>/ops/handoffs.json）
  npm run cli -- handoff-resume <票据ID> --platform 平台 [--account 槽位] --input <原请求JSON文件>
                     --stage human_completed|continue --timeout <新显式毫秒预算>
  npm run cli -- handoff-cancel <票据ID> --platform 平台 [--account 槽位]
  npm run cli -- messages-analyze --input <JSON文件|-> [--operation deduplicate|promotion|both]
    [--min-occurrences N] [--window-from ISO] [--window-to ISO] [--max-messages N] [--max-bytes N]
    显式多平台消息去重/推广辨别；仅处理本次输入，不取数、不写库；作用域与预算见 R8。
  npm run cli -- risk-policy --platform <平台>   查看版本化风险规则清单与来源（不探测平台）
  npm run cli -- risk-classify --input <JSON文件|->  按观察事实分类；普通 403/空壳/标题含“验证码”保持未知或正常
    429 等待值支持 seconds/http-date/epoch-ms；缺失或坏值记为未知；平台专属条目仍为 advisory。
  npm run cli -- revoke-account     撤销本地账户会话（有副作用；不删除 profile）
  npm run cli -- account-binding-status  查看历史保存快照（不观察活动认证或实时登录状态）
    --account <槽位>                显式选择本地受管槽位；省略保持 default。命名槽位仅用于声明支持的平台，
                                    默认根不变，槽位材料位于 <平台根>/slots/<槽位>。
  npm run cli -- list (--kind trending|feed|partition | --surface SURFACE) [--partition ID] [--limit N]
                     [--cursor TOKEN | --cursor-file PATH] [--preset …] [--timeout ms]
  npm run cli -- comments <BV/av/cv或URL> [--parent RPID] [--limit N]
                     [--cursor TOKEN | --cursor-file PATH] [--preset …] [--timeout ms]
  npm run cli -- comments <帖子URL或t3> --platform reddit --contract-version 2
                     [--comments-source atom|native] [--parent t1_…] [--limit N] [--cursor …]
  npm run cli -- reddit-verify     在专用匿名浏览器配置中完成一次 Reddit 正常人机验证（不登录）
  列表场景：trending 全站热门；trending --partition douga 频道头部卡片；
            feed 首页推荐；partition --partition douga 频道推荐流。
  SURFACE: popular/all、home/feed、channel/head-cards、channel/feed。
  npm run cli -- search <关键词> [--limit N] [--page N] [--preset fast|balanced|patient] [--timeout ms]
  搜索续读：--pagination-mode cursor [--cursor TOKEN | --cursor-file PATH] [--filters JSON]
  通用 v2：--contract-version 2 [--platform PLATFORM]；list 可用 --parameters JSON。
  抖音受管选择：search cursor 或指定父 comments 可显式 --identity managed/default；anonymous 保持原匿名。
  抖音搜索人工验证：--verification-mode manual --timeout 180000；仅显式选择时打开窗口，由用户完成平台验证。
  X 内容五原语必须 --platform x --contract-version 2；search 还需 --pagination-mode cursor。
  YouTube（匿名公开访问，无需登录/API key，全部使用 --platform youtube --contract-version 2）：
    npm run cli -- search "关键词" --platform youtube --contract-version 2 --pagination-mode cursor [--limit N] [--cursor-file 上次结果.json]
    npm run cli -- detail <视频ID或watch/shorts/youtu.be URL> --platform youtube --contract-version 2
    npm run cli -- sources <视频ID或URL> --platform youtube --contract-version 2
    npm run cli -- comments <视频ID> --platform youtube --contract-version 2 [--parent 评论ID] [--limit N]
    npm run cli -- list --platform youtube --contract-version 2 --surface channel/videos --parameters '{"channelId":"UC…|@handle"}'
  知乎语义输入：list --platform zhihu --contract-version 2 --surface explore
    --parameters '{"callerSession":{"kind":"anonymous","id":"opaque-id","generation":"g1"}}'
    --caller-page <JSON或-读取有界stdin>；余项仅相同parameters + --cursor TOKEN，不带caller-page。
  知乎搜索：search <keyword> --platform zhihu --contract-version 2 --pagination-mode cursor
    --caller-session <内联JSON> --caller-page <page_response JSON或->；余项只cursor，原生边界才cursor+新页。
  知乎实体：detail <typed-id|URL> / sources <article-id|URL> --platform zhihu --contract-version 2
    --caller-session <JSON> --caller-page <JSON或->；Q仅DOM，A/article仅page_state，媒体仅article原生封面。
  知乎评论：comments <typed-id|URL> --platform zhihu --contract-version 2
    --caller-session <JSON> --caller-page <page_response JSON或-> [--parent PARENT_ID] [--parent-root THREAD_ROOT_ID]；Q/A/article根首批，Q/A root线程须parentRootEvidence，question非root父另须parentThreadEvidence；余项仅cursor。
    仅Q根评论已验证同次三批：原生边界用cursor加新page_response；末批余项仍用快照cursor，不签第四原生批cursor；其他评论范围未验证原生续批。
  数据声明域撤销：revoke-caller-scope --platform zhihu --contract-version 2 --caller-session <JSON>
    [--reason caller-local-revoke|caller-identity-replaced]；仅本机缓存/游标，不读profile/不注销账号。
  知乎输入仅声明本机浏览器来源，不是本服务live抓取或身份认证；不执行动作、不接管profile。
  cursor 搜索每次最多一个原生批次，不接受 --page。
  Instagram 受管选择：--identity '{"mode":"managed","account":"default"}' 用于显式 v2 cursor search 或 v2 comments；省略保持匿名。
  受管评论还需 --identity-probe-keyword "<一次性只读主体核验关键词>"；该词不进入内容游标作用域。
  search 新抓取前核对完整 keyword operation；comments 支持根评论原生续批与指定父回复首批。
  npm run cli -- detail <BV号或URL> [--preset …] [--timeout ms]
  npm run cli -- sources <BV号或URL> [--cid N] [--preset …] [--timeout ms]
  npm run cli -- bench <search|sources> <参数> [--runs 3] [--preset …]
  npm run cli -- help

条数与时延都是可选项，由调用方决定：
  条数：--limit N，或预设 quick=5 / standard=20 / thorough=50
  时延：--preset fast≈10s / balanced≈30s / patient≈90s，或 --timeout <毫秒>

环境变量：
  OMNI_HEADLESS=0        以有头模式运行（排障用）
  OMNI_DATA_DIR=...      数据目录（浏览器配置、日志、下载）
  OMNI_TIMEOUT_FAST_MS / OMNI_TIMEOUT_BALANCED_MS / OMNI_TIMEOUT_PATIENT_MS
`;

function parsePreset(raw: string | undefined): TimeoutPreset | undefined {
  if (!raw) return undefined;
  if (raw === "fast" || raw === "balanced" || raw === "patient") return raw;
  throw new AppError("invalid_argument", `未知的时延预设: ${raw}`, { hint: "可用 fast / balanced / patient" });
}

function timingFrom(preset: TimeoutPreset | undefined, timeout: string | undefined): CallOptions {
  const options: CallOptions = {};
  if (preset) options.preset = preset;
  if (timeout) {
    const parsed = Number.parseInt(timeout, 10);
    if (!Number.isFinite(parsed)) throw new AppError("invalid_argument", `--timeout 必须是毫秒数，收到 ${timeout}`);
    options.timeoutMs = parsed;
  }
  return options;
}

function listInteger(raw: string | undefined, flag: string, minimum = 1): number | undefined {
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!raw.trim() || !Number.isSafeInteger(value) || value < minimum) {
    throw new AppError("invalid_argument", flag + " 必须是至少 " + minimum + " 的整数，收到 " + raw);
  }
  return value;
}

function listTiming(preset: string | undefined, timeout: string | undefined): CallOptions {
  if (preset !== undefined && !preset.trim()) throw new AppError("invalid_argument", "--preset 不能为空");
  const parsedPreset = parsePreset(preset);
  const timeoutMs = listInteger(timeout, "--timeout", 1_000);
  return {
    ...(parsedPreset !== undefined ? { preset: parsedPreset } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  };
}

async function listCursor(token: string | undefined, file: string | undefined): Promise<string | undefined> {
  if (token !== undefined && file !== undefined) throw new AppError("invalid_argument", "--cursor 与 --cursor-file 互斥");
  if (file !== undefined) {
    if (!file.trim()) throw new AppError("invalid_argument", "--cursor-file 路径不能为空");
    let text: string;
    try {
      text = (await readFile(file, "utf8")).trim();
    } catch (cause) {
      throw new AppError("invalid_argument", "无法读取 --cursor-file: " + file, { cause, hint: "请提供可读的 token 文件或上次完整结果 JSON" });
    }
    if (text.startsWith("{") || text.startsWith("[")) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch (cause) {
        throw new AppError("invalid_argument", "--cursor-file 不是合法 JSON", { cause });
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) ||
          typeof (parsed as { nextCursor?: unknown }).nextCursor !== "string") {
        throw new AppError("invalid_argument", "结果 JSON 必须包含非空 nextCursor；列表结束时不可续读");
      }
      token = (parsed as { nextCursor: string }).nextCursor;
    } else {
      token = text;
    }
  }
  if (token !== undefined) {
    token = token.trim();
    if (!token) throw new AppError("invalid_argument", "cursor 不能为空");
  }
  return token;
}


async function readBoundedJson(source: string, maxBytes = 4 * 1024 * 1024): Promise<unknown> {
  let text: string;
  if (source === "-") {
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of process.stdin) {
      const buffer = Buffer.from(chunk);
      total += buffer.byteLength;
      if (total > maxBytes) throw new AppError("invalid_argument", "--input 超过 4 MiB 上限");
      chunks.push(buffer);
    }
    text = Buffer.concat(chunks).toString("utf8");
  } else {
    try { text = await readFile(source, "utf8"); }
    catch (cause) { throw new AppError("invalid_argument", "无法读取 --input: " + source, { cause }); }
    if (Buffer.byteLength(text, "utf8") > maxBytes) throw new AppError("invalid_argument", "--input 超过 4 MiB 上限");
  }
  try { return JSON.parse(text); }
  catch (cause) { throw new AppError("invalid_argument", "--input 不是合法 JSON", { cause }); }
}

function jsonObject(raw: string | undefined, flag: string): Record<string, unknown> | undefined {
  if (raw === undefined) return undefined;
  try {
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("not an object");
    return value as Record<string, unknown>;
  } catch (cause) { throw new AppError("invalid_argument", flag + " 必须是 JSON 对象", { cause }); }
}

/** Non-Bilibili content uses the exact finite budget; B retains its floor and cap. */
function operationTimeoutMs(platform: string, options: CallOptions): number {
  if (platform === "bilibili") return resolveBilibiliTimeoutMs(options);
  if (options.timeoutMs !== undefined) {
    if (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0) throw new AppError("invalid_argument", "timeoutMs 必须为有限正数");
    return options.timeoutMs;
  }
  const preset = options.preset ?? "balanced";
  if (!(preset in presets.timeoutMs)) throw new AppError("invalid_argument", "未知的时延预设");
  return presets.timeoutMs[preset as keyof typeof presets.timeoutMs];
}

function checkContent(platform: string, timing: CallOptions): void {
  if (platform !== "bilibili" && timing.signal?.aborted) throw new AppError("timeout", "调用已取消");
}
async function contentTransaction<T>(runtime: PlatformRuntime, platform: string, timing: CallOptions, deadline: Deadline, task: (lease: SessionLease) => Promise<T>): Promise<T> {
  checkContent(platform, timing);
  const result = await runtime.transaction(async lease => { checkContent(platform, timing); return task(lease); }, deadline);
  checkContent(platform, timing);
  return result;
}

async function pageResult<T extends { positions: PositionV2[]; hasMore: boolean | null; nextCursor?: CursorValue }>(scope: Omit<PageScope, "session">, options: { limit?: number; cursor?: string }, timing: CallOptions, fetch: (cursor: CursorValue | undefined, lease: SessionLease, deadline: Deadline) => Promise<T>, bindingOptions: { selected?: PlatformRuntime; context?: RequestBindingContext } = {}) {
  const { selected, context } = bindingOptions;
  const deadline = new Deadline(operationTimeoutMs(scope.platform, timing));
  const runtime = selected ?? platformRuntimeFor(scope.platform);
  let fetched = false;
  return contentTransaction(runtime, scope.platform, timing, deadline, async lease => {
    const observed = await readPage(options, { nativeContinuationAvailable: nativeContinuationAvailable(runtime.capabilities(), scope.operation as 'search' | 'list'), scope: async () => {
      if (!fetched) checkContent(scope.platform, timing);
      const current = await (context ? runtime.binding(lease, context) : runtime.binding(lease));
      const principalSession = runtime.principalBinding ? await runtime.principalBinding(lease, context) : undefined;
      if (!fetched) checkContent(scope.platform, timing);
      return { ...scope, session: current, ...(principalSession ? { principalSession } : {}) };
    }, fetchPage: async continuation => {
      fetched = true;
      checkContent(scope.platform, timing);
      const { positions, hasMore, nextCursor, ...metadata } = await fetch(continuation, lease, deadline);
      checkContent(scope.platform, timing);
      return { positions, hasMore, ...(nextCursor != null ? { continuation: nextCursor } : {}), metadata };
    }});
    const delivery = scope.platform === "reddit" ? projectRedditPageDelivery(observed) : observed;
    const identity = delivery.cached && runtime.batchIdentity?.(scope.operation as 'search' | 'list', context);
    if (identity) opsIdentity(identity);
    checkContent(scope.platform, timing);
    return { ...(delivery.metadata as Omit<T, "positions" | "hasMore" | "nextCursor">), positions: delivery.positions, hasMore: delivery.hasMore, nextCursor: delivery.nextCursor, delivery: delivery.delivery, cached: delivery.cached };
  });
}
function content(platform: string) {
  const adapter = contentAdapterFor(platform);
  if (adapter.platform !== platform) throw new AppError("invalid_argument", "适配器平台不匹配");
  return adapter;
}

async function readContent<T>(platform: string, kind: GuardedOperation, operation: (adapter: ReturnType<typeof content>, lease?: SessionLease) => Promise<T>, timing: CallOptions): Promise<T> {
  const adapter = content(platform);
  const invoke = async (lease?: SessionLease) => { checkContent(platform, timing); const value = await operation(adapter, lease); checkContent(platform, timing); return value; };
  checkContent(platform, timing);
  const result = await (platform === "bilibili" ? invoke() : platformRuntimeFor(platform).read(kind, (_adapter, lease) => invoke(lease), new Deadline(operationTimeoutMs(platform, timing))));
  checkContent(platform, timing);
  return result;
}

async function print(value: unknown): Promise<void> {
  const argv=process.argv.slice(2),flag=(name:string)=>{const i=argv.indexOf(name);return i>=0?argv[i+1]:argv.find(v=>v.startsWith(name+'='))?.slice(name.length+1);};
  try{await recordWorkbench(value,{operation:argv[0]??'',platform:flag('--platform'),account:flag('--account'),identity:flag('--identity'),id:argv[1],capturePosters:true});}catch{logger.warn('workbench index unavailable');}
  if(!(value as {code?:unknown})?.code&&currentOpsTask()?.platform!=='bilibili'&&currentOpsTask()?.signal?.aborted)throw new AppError('timeout','工作台结果交付前已取消');
  process.stdout.write(JSON.stringify(publicOutput(value), null, 2) + "\n");
}

/** Named slots are a per-platform declared capability, never assumed from a flag. */
function assertNamedSlotSupported(platform: string, account: string): void {
  if (account === "default") return;
  const capabilities = platformRuntimeFor(platform).capabilities() as { accountSlotSupport?: { named?: unknown } } | null;
  if (capabilities?.accountSlotSupport?.named !== true) {
    throw new AppError("unsupported", `平台 ${platform} 尚未声明命名账号槽位`, { hint: "省略 --account 使用 default；槽位支持以 capabilities 为准" });
  }
}

async function bench(command: string, argument: string, runs: number, timing: CallOptions): Promise<void> {
  const samples: number[] = [];
  for (let index = 0; index < runs; index += 1) {
    const start = Date.now();
    if (command === "search") {
      await adapterFor("bilibili").search(argument, timing);
    } else if (command === "sources") {
      await adapterFor("bilibili").resolveMedia(argument, timing);
    } else {
      throw new AppError("invalid_argument", `bench 不支持子命令: ${command}`);
    }
    samples.push(Math.round((Date.now() - start) * 10) / 10);
    process.stderr.write(`run ${index + 1}: ${samples[index]}ms\n`);
  }
  const sorted = [...samples].sort((left, right) => left - right);
  await print({
    command,
    runs,
    preset: timing.preset ?? null,
    samplesMs: samples,
    maxMs: Math.max(...samples),
    medianMs: sorted[Math.floor(sorted.length / 2)],
  });
}

let accountErrorVersion: 1 | 2 = 1;
async function main(): Promise<void> {
  if(['workbench','clip','research-capture','panel-current-context','video-overview','video-frames','video-subtitles','video-asr','video-asr-status','asr-configure'].includes(process.argv[2]??'')){const {runWorkbenchCLI}=await import('../workbench/cli.js');await runWorkbenchCLI(process.argv[2]!,process.argv.slice(3));return;}
  if(['download-capabilities','download'].includes(process.argv[2]??'')){const {runDownloadCLI}=await import('./download.js');await runDownloadCLI(process.argv[2]!,process.argv.slice(3));return;}
  if(['diagnostics','cleanup'].includes(process.argv[2]??'')){const {runOpsCLI}=await import('./ops.js');await runOpsCLI(process.argv[2]!,process.argv.slice(3));return;}

  if(['handoff-resume','handoff-cancel'].includes(process.argv[2]??'')){const {runHandoffCLI}=await import('./handoff.js');await runHandoffCLI(process.argv[2]!,process.argv.slice(3));return;}
  if (process.argv[2] === 'access') { const { runAccessCLI } = await import('./access.js'); await runAccessCLI(process.argv.slice(3)); return; }
  if (process.argv.slice(2).filter(arg => arg === "--identity" || arg.startsWith("--identity=")).length > 1) throw new AppError("invalid_argument", "--identity 只能提供一次");
  const { values, positionals, tokens } = (() => {
    try {
      return parseArgs({
        args: process.argv.slice(2),
        allowPositionals: true,
        tokens: true,
        options: {
          limit: { type: "string" },
          page: { type: "string" },
          cid: { type: "string" },
          runs: { type: "string" },
          preset: { type: "string" },
          timeout: { type: "string" },
          kind: { type: "string" },
          surface: { type: "string" },
          "contract-version": { type: "string" },
          partition: { type: "string" },
          cursor: { type: "string" },
          "cursor-file": { type: "string" },
          "caller-page": { type: "string" },
          "caller-session": { type: "string" },
          reason: { type: "string" },
          platform: { type: "string" },
          account: { type: "string" },
          "pagination-mode": { type: "string" },
          filters: { type: "string" },
          identity: { type: "string" },
          "identity-probe-keyword": { type: "string" },
          "probe-keyword": { type: "string" },
          "from-profile": { type: "boolean" },
          parameters: { type: "string" },
          parent: { type: "string" },
          "verification-mode": { type: "string" },
          "parent-root": { type: "string" },
          "comments-source": { type: "string" },
          input: { type: "string" },
          operation: { type: "string" },
          "min-occurrences": { type: "string" },
          "window-from": { type: "string" },
          "window-to": { type: "string" },
          "max-messages": { type: "string" },
          "max-bytes": { type: "string" },
          status: { type: "string" },
          "include-expired": { type: "boolean" },
        },
      });
    } catch (cause) {
      if (process.argv[2] === "revoke-caller-scope") throw new AppError("invalid_argument", "数据域控制命令参数无效，不接受路径、认证或未知选项");
      if (process.argv.some(arg => arg.startsWith("--identity") || arg === "--account" || arg.startsWith("--account="))) throw new AppError("invalid_argument", "identity 只支持单个 --identity JSON 选择");
      if (["list", "search", "detail", "sources", "comments"].includes(process.argv[2] ?? "")) {
        throw new AppError("invalid_argument", cause instanceof Error ? cause.message : String(cause), { cause });
      }
      throw cause;
    }
  })();

  const [command, ...rest] = positionals;
  if (command !== "handoff-list" && (values.status !== undefined || values["include-expired"] !== undefined)) {
    throw new AppError("unsupported", "--status/--include-expired 仅用于 handoff-list");
  }
  if (!["messages-analyze", "risk-classify"].includes(command ?? "") && [values.input, values.operation, values["min-occurrences"], values["window-from"], values["window-to"], values["max-messages"], values["max-bytes"]].some(value => value !== undefined)) {
    throw new AppError("unsupported", "--input/--operation/--min-occurrences/--window-*/--max-* 仅用于派生或风险分类命令");
  }
  if (command !== "messages-analyze" && [values.operation, values["min-occurrences"], values["window-from"], values["window-to"], values["max-messages"], values["max-bytes"]].some(value => value !== undefined)) {
    throw new AppError("unsupported", "--operation/--min-occurrences/--window-*/--max-* 仅用于 messages-analyze");
  }
  const account = validateAccountSlot(values.account ?? "default");
  if (values.account !== undefined && (command === undefined || ["help", "capabilities", "account-slots", "messages-analyze", "risk-policy", "risk-classify", "reddit-verify", "bench", "revoke-caller-scope"].includes(command))) throw new AppError("unsupported", "--account 仅用于账户与内容操作");
  if (values["probe-keyword"] !== undefined && !(values.platform === "instagram" && ["login-status", "login"].includes(command ?? ""))) throw new AppError("unsupported", "--probe-keyword 仅支持显式 Instagram 账户探测或登录");
  if (values["from-profile"] !== undefined && !(values.platform === "instagram" && command === "login")) throw new AppError("unsupported", "--from-profile 仅支持显式 Instagram 人工重新授权");
  const { "from-profile": _fromProfile, status: _status, "include-expired": _includeExpired, ...zhihuValues } = values;
  if (command === "revoke-caller-scope") { await print(await runZhihuScopeCLI(zhihuValues, rest)); return; }
  if (values.reason !== undefined) throw new AppError("unsupported", "--reason仅用于显式revoke-caller-scope，不扩展其它命令参数");
  if (tokens.filter(token => token.kind === "option" && token.name === "identity").length > 1) throw new AppError("invalid_argument", "--identity 只能指定一次");
  const isContent = ["search", "list", "detail", "sources", "comments"].includes(command ?? "");
  const isZhihuCallerList = values.platform === "zhihu" && values["contract-version"] === "2" && command === "list" && values.surface === "explore";
  const isZhihuCallerSearch = values.platform === "zhihu" && values["contract-version"] === "2" && command === "search" && values["pagination-mode"] === "cursor" && values["caller-session"] !== undefined;
  const isZhihuCallerEntity = values.platform === "zhihu" && values["contract-version"] === "2" && ["detail", "sources"].includes(command ?? "") && values["caller-session"] !== undefined;
  const isZhihuCallerComments = values.platform === "zhihu" && values["contract-version"] === "2" && command === "comments" && values["caller-session"] !== undefined;
  if (values["caller-page"] !== undefined && !isZhihuCallerList && !isZhihuCallerSearch && !isZhihuCallerEntity && !isZhihuCallerComments) throw new AppError("unsupported", "--caller-page仅支持明确知乎v2列表/搜索/实体/评论输入，不读取其它目标stdin");
  if (values["caller-session"] !== undefined && !isZhihuCallerSearch && !isZhihuCallerEntity && !isZhihuCallerComments) throw new AppError("unsupported", "--caller-session是保留声明；仅支持知乎v2/cursor搜索或实体/评论输入，不读取路径或第二stdin");
  let context: RequestBindingContext | undefined;
  let identity: ContentIdentity | undefined;
  if (values.platform === "instagram") {
    if (values.identity !== undefined) {
      const route = { platform: values.platform, contractVersion: values["contract-version"] === "2" ? 2 : undefined, paginationMode: values["pagination-mode"], ...(values["identity-probe-keyword"] !== undefined ? { identityProbeKeyword: values["identity-probe-keyword"] } : {}) };
      assertIdentityRoute(route, command ?? "");
      context = requestBindingContext({ ...route, identity: parseIdentityJSON(values.identity) }, command!);
    } else if (values["identity-probe-keyword"] !== undefined) {
      throw new AppError("invalid_argument", "--identity-probe-keyword 需要同时提供 --identity");
    }
  } else {
    if (values["identity-probe-keyword"] !== undefined && values.identity === undefined) {
      throw new AppError("invalid_argument", "--identity-probe-keyword 需要同时提供 --identity");
    }
    identity = parseContentIdentity({ platform: values.platform, contractVersion: values["contract-version"] === "2" ? 2 : undefined, paginationMode: values["pagination-mode"], parent: values.parent, ...(Object.hasOwn(values, "identity") ? { identity: values.identity } : {}) }, command === "sources" ? "resolve_media" : command ?? "help");
    if (values["identity-probe-keyword"] !== undefined) throw new AppError("unsupported", "--identity-probe-keyword 仅支持显式 Instagram 受管评论");
  }
  const isXContent = values.platform === "x" && isContent;
  const isV2OnlyContent = values.platform !== undefined && ["x", "xiaohongshu", "youtube", "zhihu", "douyin", "reddit", "instagram"].includes(values.platform) && isContent;
  const contentLabel = values.platform === "x" ? "X" : values.platform;
  const isNonBContent = values.platform !== undefined && values.platform !== "bilibili" && isContent;
  const isYouTubeContent = values.platform === "youtube" && isContent;
  const isRedditContent = values.platform === "reddit" && isContent;
  if (isV2OnlyContent) {
    if (values["contract-version"] !== "2") throw new AppError("unsupported", contentLabel + " 内容需要 --contract-version 2", { hint: "search 还需 --pagination-mode cursor" });
    if (command === "search" && values["pagination-mode"] !== "cursor") throw new AppError("unsupported", contentLabel + " 搜索需要 --pagination-mode cursor", { hint: "使用 --contract-version 2 --pagination-mode cursor" });
    for (const key of ["cid", "page", "kind", "partition", "runs"] as const) if (values[key] !== undefined) throw new AppError("invalid_argument", contentLabel + " 不接受旧参数 --" + key);
    const commandFields: Record<string, string[]> = {
      search: ["limit", "pagination-mode", "cursor", "cursor-file", "filters", ...(values.platform === "douyin" ? ["verification-mode", "identity"] : []), ...(isZhihuCallerSearch ? ["caller-page", "caller-session"] : [])],
      list: ["surface", "limit", "cursor", "cursor-file", "parameters", ...(isZhihuCallerList ? ["caller-page"] : [])],
      detail: isZhihuCallerEntity ? ["caller-page", "caller-session"] : [], sources: isZhihuCallerEntity ? ["caller-page", "caller-session"] : [], comments: ["parent", "parent-root", "limit", "cursor", "cursor-file", "comments-source", ...(values.platform === "douyin" ? ["identity"] : []), ...(isZhihuCallerComments ? ["caller-page", "caller-session"] : [])],
    };
    const allowed = new Set(["platform", "contract-version", "preset", "timeout", "account", ...commandFields[command!]!, ...(context ? ["identity"] : []), ...(context?.operation === "comments" ? ["identity-probe-keyword"] : [])]);
    if (Object.keys(values).some(key => !allowed.has(key))) throw new AppError("unsupported", contentLabel + " 当前命令不支持额外参数", { hint: "请查看 capabilities 并仅使用该原语支持的参数" });
  }
  if (values["contract-version"] !== undefined && values["contract-version"] !== "2") throw new AppError("invalid_argument", "--contract-version 仅支持 2");
  const v2 = values["contract-version"] === "2";
  const platform = values.platform ?? "bilibili";
  if (values.account !== undefined && command !== "handoff-list") assertNamedSlotSupported(platform, account);
  const isInstagramAccount = platform === "instagram" && ["login-status", "login"].includes(command ?? "");
  if (isInstagramAccount) accountErrorVersion = 2;
  if (values["pagination-mode"] !== undefined && (command !== "search" || values["pagination-mode"] !== "cursor")) throw new AppError("invalid_argument", "--pagination-mode 仅支持 search cursor");
  const exactContent = isXContent || isYouTubeContent;
  const commentsSourceRaw = values["comments-source"];
  if (commentsSourceRaw !== undefined) {
    if (command !== "comments") throw new AppError("invalid_argument", "--comments-source 仅用于 comments");
    if (platform !== "reddit") throw new AppError("unsupported", "--comments-source 仅支持 Reddit 评论");
    if (commentsSourceRaw !== "atom" && commentsSourceRaw !== "native") throw new AppError("invalid_argument", "--comments-source 必须为 atom 或 native");
    if (commentsSourceRaw === "native" && values.parent !== undefined) throw new AppError("unsupported", "Reddit native 根评论模式不接受 --parent", { hint: "指定父回复请省略 --comments-source" });
  }
  const commentsSource = commentsSourceRaw as "atom" | "native" | undefined;
  const timing: CallOptions = isNonBContent || isInstagramAccount
    ? { ...(values.preset !== undefined ? { preset: parsePreset(values.preset) } : {}), ...(values.timeout !== undefined ? { timeoutMs: Number(values.timeout) } : {}) }
    : command === "list" ? listTiming(values.preset, values.timeout) : timingFrom(parsePreset(values.preset), values.timeout);
  if (isNonBContent && timing.timeoutMs !== undefined && (!Number.isFinite(timing.timeoutMs) || timing.timeoutMs <= 0 || !values.timeout?.trim())) throw new AppError("invalid_argument", "--timeout 必须为有限正数");
  if (isNonBContent && values.preset !== undefined && !values.preset) throw new AppError("invalid_argument", "--preset 不能为空");
  if (isInstagramAccount && values.timeout !== undefined && (!values.timeout.trim() || !Number.isFinite(timing.timeoutMs) || timing.timeoutMs! <= 0)) throw new AppError("invalid_argument", "--timeout 必须为有限正数");
  if(isContent)opsBudget(operationTimeoutMs(platform,timing));
  const strictLimit = isV2OnlyContent ? listInteger(values.limit, "--limit") : undefined;
  if (strictLimit !== undefined && strictLimit > 1000) throw new AppError("invalid_argument", contentLabel + " --limit 必须为 1..1000 的安全整数");
  if (values.platform === "zhihu" && isContent) { await print(await runZhihuContentCLI(command!, zhihuValues, rest)); return; }
  // Managed identity selections must be statically eligible before cursor-file IO
  // or any profile/root transaction. Anonymous keeps historical cursor-file ordering.
  if (isV2OnlyContent && command === "search" && context) assertSearchIdentitySupported(platformRuntimeFor(platform).capabilities(), context);
  if (isV2OnlyContent && command === "comments" && context) assertCommentIdentitySupported(platformRuntimeFor(platform).capabilities(), context);
  const earlyCursor = isV2OnlyContent && identity !== "managed/default" && !context ? await listCursor(values.cursor, values["cursor-file"]) : undefined;
  if (platform === "instagram" && isV2OnlyContent && command === "search" && !context) assertSearchIdentitySupported(platformRuntimeFor(platform).capabilities(), context);
  const strictFilters = exactContent && command === "search" ? jsonObject(values.filters, "--filters") : undefined;
  const strictParameters = exactContent && command === "list" ? jsonObject(values.parameters, "--parameters") : undefined;
  if (isXContent && command === "search") validateXSearch({ keyword: rest.join(" "), paginationMode: "cursor", ...(strictFilters !== undefined ? { filters: strictFilters } : {}), ...timing });
  if (isXContent && command === "list") validateXList({ surface: values.surface ?? "", ...(strictParameters !== undefined ? { parameters: strictParameters } : {}), ...timing });
  // Identity is pure input validation, before capability/runtime/account lookup.
  const xRef = platform === "x" && ["detail", "sources", "comments"].includes(command ?? "")
    ? normalizeXRef({ platform, id: rest.join(" ") }) : platform === "douyin" && ["detail", "sources", "comments"].includes(command ?? "") ? (command === "comments" ? normalizeDouyinVideoRef : validateDouyinDetailRef)({ platform, id: rest.join(" ") }) : undefined;
  const youtubeRef = isYouTubeContent && ["detail", "sources", "comments"].includes(command ?? "")
    ? normalizeYouTubeVideoRef(command === "comments" ? (rest[0] ?? "") : rest.join(" ")) : undefined;
  if (platform === "douyin" && command === "list") validateDouyinList({ surface: values.surface ?? "", ...(values.parameters !== undefined ? { parameters: jsonObject(values.parameters, "--parameters") } : {}), ...timing });
  if (platform === "douyin" && command === "search") validateDouyinSearch({ keyword: rest.join(" "), paginationMode: "cursor", ...(values.filters !== undefined ? { filters: jsonObject(values.filters, "--filters") } : {}), ...timing });
  const xParent = xRef && command === "comments" && values.parent !== undefined
    ? platform === "douyin" ? normalizeDouyinParent({ platform, id: values.parent, content: xRef }, xRef) : normalizeXParent({ platform, id: values.parent, content: xRef }, xRef) : undefined;
  const redditRef = platform === "reddit" && ["detail", "sources", "comments"].includes(command ?? "")
    ? normalizeRedditPostRef({ platform, id: rest.join(" ") }) : undefined;
  const redditParent = redditRef && command === "comments" && values.parent !== undefined
    ? normalizeRedditParent({ platform, id: values.parent, content: redditRef }, redditRef) : undefined;
  // Reddit: identical public validation as MCP; the registered adapter executes the managed route.
  if (isRedditContent) {
    const operation: RedditOperation = command === "sources" ? "resolveMedia" : command as RedditOperation;
    const identifier = ["detail", "sources", "comments"].includes(command!) ? rest.join(" ").trim() : undefined;
    const request: Record<string, unknown> = {
      contractVersion: 2,
      ...(command === "search" ? { keyword: rest.join(" ").trim(), ...(values["pagination-mode"] !== undefined ? { paginationMode: values["pagination-mode"] } : {}) } : {}),
      ...(values.limit !== undefined ? { limit: listInteger(values.limit, "--limit") } : {}),
      ...(values.cursor !== undefined ? { cursor: values.cursor } : {}),
      ...(values.surface !== undefined ? { surface: values.surface } : {}),
      ...(values.filters !== undefined ? { filters: jsonObject(values.filters, "--filters") } : {}),
      ...(values.parameters !== undefined ? { parameters: jsonObject(values.parameters, "--parameters") } : {}),
      ...(identifier !== undefined && identifier ? { id: identifier } : {}),
    };
    if (command === "comments" && values.parent !== undefined) {
      const root = normalizeRedditPostRef({ platform: "reddit", id: identifier ?? "" });
      request.parent = { platform: "reddit", id: values.parent, content: root };
    }
    validateRedditRequest(operation, request);
  }
  const guardedOperations: Record<string, GuardedOperation> = { search: "search", list: "list", detail: "detail", sources: "resolveMedia", comments: "comments" };
  const guardedOperation = command && guardedOperations[command];
  const baseRuntime = guardedOperation ? platformRuntimeFor(platform) : undefined;
  if (identity === "managed/default" && baseRuntime?.adapter.platform !== platform) throw new AppError("invalid_argument", "适配器平台不匹配");
  const selectedRuntime = baseRuntime ? selectContentRuntime(baseRuntime, identity) : undefined;
  if (guardedOperation === "search") assertSearchIdentitySupported(selectedRuntime!.capabilities(), context);
  else if (guardedOperation === "comments" && context !== undefined) assertCommentIdentitySupported(selectedRuntime!.capabilities(), context);
  else if (guardedOperation) assertOperationSupported(selectedRuntime!.capabilities(), guardedOperation);
  // Managed identity selection precedes cursor-file IO and every signed scope.
  const strictCursor = isV2OnlyContent && (identity === "managed/default" || context) ? await listCursor(values.cursor, values["cursor-file"]) : earlyCursor;
  const isInstagramAccountProbe = platform === "instagram" && command === "login-status";
  const controller = isNonBContent || command === "login" || isInstagramAccount ? new AbortController() : undefined;
  const cancel = () => controller?.abort(new AppError("timeout", "调用已取消"));
  if (controller) {
    timing.signal = controller.signal;opsStopSignal(controller.signal);
    process.on("SIGINT", cancel);
    process.on("SIGTERM", cancel);
  }
  // Non-B content is only published after global cleanup and a final signal check.
  // B keeps its existing print-before-close ordering.
  const printContentResult = async (value: unknown) => {
    if ((MESSAGE_PLATFORMS as readonly string[]).includes(platform)) evaluateRuntimeContentSuccess(platform,{operation:command,titleContainsVerificationWord:JSON.stringify(value).includes('验证码')});
    if (controller) { await closeAll(); checkContent(platform, timing); await print(value); }
    else { await print(value); await closeAll(); }
  };
  // Await the original operation and its cleanup; a signal never exits mid-lease.
  try {
  return await withAccountContext(account, async () => {
  try {
  switch (command) {
    case "list": {
      if (rest.length) throw new AppError("invalid_argument", "list 不接受位置参数，请使用 --kind");
      if (values.page !== undefined || values.cid !== undefined || values.runs !== undefined) {
        throw new AppError("invalid_argument", "list 不接受 --page、--cid 或 --runs");
      }
      const cursor = isV2OnlyContent ? strictCursor : await listCursor(values.cursor, values["cursor-file"]);
      const parameters = exactContent ? strictParameters : jsonObject(values.parameters, "--parameters");
      if (v2 && !(cursor?.startsWith("f02.") && platform === "bilibili") && platform !== "bilibili") {
        if (!values.surface || values.kind !== undefined || values.partition !== undefined) throw new AppError("invalid_argument", "通用列表需要 surface，不能使用 B站参数");
        const limit = listInteger(values.limit, "--limit");
        const query = parameters ?? {};
        await printContentResult(await pageResult({ platform, account, operation: "list", surface: values.surface, query: query as CursorValue }, { limit, cursor }, timing, (native, lease, deadline) => platformRuntimeFor(platform).listBatch({ surface: values.surface!, parameters: query, ...(native !== undefined ? { cursor: native } : {}), ...timing }, lease, deadline)));
        return;
      }
      const surfaceScope = values.surface !== undefined
        ? resolveSurface(values.surface, values.partition, values.kind as ListOptions["kind"] | undefined)
        : undefined;
      const kind = surfaceScope?.kind ?? values.kind;
      if (kind !== "trending" && kind !== "feed" && kind !== "partition") {
        throw new AppError("invalid_argument", "--kind 必须是 trending / feed / partition");
      }
      const partitionId = values.partition;
      if (partitionId !== undefined && !partitionId.trim()) throw new AppError("invalid_argument", "--partition 不能为空");
      if (kind === "feed" && partitionId !== undefined) throw new AppError("invalid_argument", "feed 不接受 --partition");
      if (kind === "partition" && partitionId === undefined) throw new AppError("invalid_argument", "partition 必须指定 --partition");
      const limit = listInteger(values.limit, "--limit");
      const options: ListOptions = {
        kind,
        ...(partitionId !== undefined ? { partitionId } : {}),
        ...(limit !== undefined ? { limit } : {}),
        ...(cursor !== undefined ? { cursor } : {}),
        ...timing,
      };
      if (v2 && !cursor?.startsWith("f02.")) {
        if (parameters && Object.keys(parameters).length) throw new AppError("invalid_argument", "B站列表请使用 --partition");
        const surface = values.surface ?? (kind === "feed" ? "home/feed" : kind === "partition" ? "channel/feed" : partitionId ? "channel/head-cards" : "popular/all");
        const query: Record<string, string> = partitionId === undefined ? {} : { partitionId };
        await print(await pageResult({ platform, account, operation: "list", surface, query }, { limit, cursor }, timing, (native, lease, deadline) => { const options = { surface, parameters: query, ...(native !== undefined ? { cursor: native } : {}), ...timing }; return platformRuntimeFor(platform).listBatch(options, lease, deadline); }));
      } else {
        if (parameters !== undefined) throw new AppError("invalid_argument", "旧列表不接受 parameters");
        const result = await adapterFor(platform).list(options);
        await print(v2 ? listV2(result) : result);
      }
      await closeAll();
      return;
    }
    case "login": {
      opsIdentity('managed');opsBudget(timing.timeoutMs??(timing.preset?presets.timeoutMs[timing.preset]:config.loginWaitMs));const loginBudget=new Deadline(timing.timeoutMs??(timing.preset?presets.timeoutMs[timing.preset]:config.loginWaitMs));
      return withLoginControl({timeoutMs:loginBudget.remaining(),deadline:loginBudget,signal:controller?.signal??new AbortController().signal},()=>dispatchOperation(platform,'login',loginBudget,controller?.signal,async()=>{
      if (platform === "instagram") {
        if (rest.length || Object.keys(values).some(key => !["platform", "account", "probe-keyword", "preset", "timeout", "from-profile"].includes(key))) throw new AppError("invalid_argument", "Instagram login 只接受专用来源、关键词与调用预算");
        const options = { ...timing, ...(values["probe-keyword"] !== undefined ? { probeKeyword: values["probe-keyword"] } : {}) };
        if (values["from-profile"] === true) await platformRuntimeFor(platform).login({ ...options, fromProfile: true });
        else {
          if (!process.stdin.isTTY) throw new AppError("invalid_argument", "人工登录需交互终端；已有专用登录可显式 --from-profile");
          const rl = createInterface({ input: process.stdin, output: process.stderr });
          try {
            await rl.question("准备好在新浏览器人工登录后按回车开始（人工等待与验证共180秒以内，Ctrl+C取消）：", { signal: controller!.signal });
            await platformRuntimeFor(platform).login({ ...options, ready: true, onWaiting: complete => {
              void rl.question("请在浏览器完成正常登录；完成后回到此处按回车，随后独立验证，不自动代填凭据：", { signal: controller!.signal }).then(() => { if (!controller!.signal.aborted) complete(); }).catch(() => controller!.abort());
            } });
          } finally { rl.close(); }
        }
        if (controller?.signal.aborted) throw new AppError("timeout", "Instagram 登录已取消；如发布已发生，报错不代表回滚，请读取本地状态");
        await print({ accountRef: { platform, account }, published: true, verified: true });
        await closeAll();
        return;
      }
      if (platform === "bilibili") await interactiveLogin();
      else if(platform==='douyin')await print(await runDouyinInteractiveLogin({...(values.timeout!==undefined?{timeoutMs:Number(values.timeout)}:{}),signal:controller?.signal,onState:state=>process.stderr.write(JSON.stringify({platform:'douyin',loginState:state})+'\n')}));
      else await platformRuntimeFor(platform).login();
      await closeAll();
      return;
      }));
    }
    case "capabilities":
      await print(platformRuntimeFor(platform).capabilities());
      return;
    case "accounts":
      await print(await platformRuntimeFor(platform).accountStatus());
      return;
    case "account-slots": {
      if (rest.length) throw new AppError("invalid_argument", "account-slots 不接受位置参数");
      const declared = platformRuntimeFor(platform).capabilities() as { accountSlotSupport?: unknown } | null;
      const observed = await localAccountSlots(platform);
      await print({ platform, accountSlotSupport: declared?.accountSlotSupport ?? { default: true, named: false }, accountLifecycle: accountLifecycleCapabilities(platform), slots: observed.slots, observationKind: "local_directory_only" });
      return;
    }
    case "handoff-list": {
      if (rest.length) throw new AppError("invalid_argument", "handoff-list 不接受位置参数");
      const validStatuses: readonly HandoffStatus[] = ["waiting_for_human", "in_progress", "human_completed", "resumed_ok", "expired", "cancelled"];
      if (values.status !== undefined && !validStatuses.includes(values.status as HandoffStatus)) {
        throw new AppError("invalid_argument", "无效的 --status: " + values.status, { hint: "可用 " + validStatuses.join(" / ") });
      }
      await print(await listHandoffTickets({
        ...(values.platform !== undefined ? { platform: values.platform } : {}),
        ...(values.account !== undefined ? { account } : {}),
        ...(values.status !== undefined ? { status: values.status as HandoffStatus } : {}),
        ...(values["include-expired"] !== undefined ? { includeExpired: values["include-expired"] } : {}),
      }));
      return;
    }
    case "risk-policy": {
      if (rest.length) throw new AppError("invalid_argument", "risk-policy 不接受位置参数；使用 --platform");
      if (values.input !== undefined) throw new AppError("invalid_argument", "risk-policy 不接受 --input");
      await print(riskPolicy(platform));
      return;
    }
    case "risk-classify": {
      if (rest.length) throw new AppError("invalid_argument", "risk-classify 不接受位置参数；使用 --input");
      if (!values.input) throw new AppError("invalid_argument", "risk-classify 需要 --input <JSON文件|->");
      const parsed = await readBoundedJson(values.input);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new AppError("invalid_argument", "--input 顶层必须是 JSON 对象");
      const observation = parsed as Record<string, unknown>;
      if (observation.platform === undefined) observation.platform = platform;
      else if (values.platform !== undefined && observation.platform !== platform) throw new AppError("invalid_argument", "输入 platform 与 --platform 不一致");
      await print(classifyRisk(observation as unknown as RiskObservation));
      return;
    }
    case "messages-analyze": {
      if (rest.length) throw new AppError("invalid_argument", "messages-analyze 不接受位置参数；使用 --input");
      if (!values.input) throw new AppError("invalid_argument", "messages-analyze 需要 --input <JSON文件|->");
      const parsed = await readBoundedJson(values.input);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new AppError("invalid_argument", "--input 顶层必须是 JSON 对象");
      const merged = { ...(parsed as Record<string, unknown>) };
      if (values.operation !== undefined) merged.operation = values.operation;
      if (values["min-occurrences"] !== undefined) {
        const existing = merged.frequency && typeof merged.frequency === "object" && !Array.isArray(merged.frequency) ? merged.frequency as Record<string, unknown> : {};
        merged.frequency = { ...existing, minOccurrences: listInteger(values["min-occurrences"], "--min-occurrences", 2) };
      }
      if (values["window-from"] !== undefined || values["window-to"] !== undefined) {
        const existing = merged.window && typeof merged.window === "object" && !Array.isArray(merged.window) ? merged.window as Record<string, unknown> : {};
        merged.window = { ...existing, ...(values["window-from"] !== undefined ? { from: values["window-from"] } : {}), ...(values["window-to"] !== undefined ? { to: values["window-to"] } : {}) };
      }
      if (values["max-messages"] !== undefined) merged.maxMessages = listInteger(values["max-messages"], "--max-messages");
      if (values["max-bytes"] !== undefined) merged.maxBytes = listInteger(values["max-bytes"], "--max-bytes", 1_024);
      await print(analyzeMessages(merged as unknown as MessageAnalysisInput));
      return;
    }
    case "account-binding-status": {
      if (rest.length) throw new AppError("invalid_argument", "account-binding-status 不接受位置参数");
      const rt = platformRuntimeFor(platform);
      if (rt.bindingDetail) {
        const detail = await rt.bindingDetail();
        await print({
          accountRef: { platform, account },
          status: detail.status,
          protection: detail.protection,
          ...(detail.protectionNote ? { protectionNote: detail.protectionNote } : {}),
          ...(detail.bindingDomain ? { bindingDomain: detail.bindingDomain } : {}),
          ...(detail.updatedAt ? { updatedAt: detail.updatedAt } : {}),
          ...(detail.principalEpoch ? { principalEpoch: detail.principalEpoch } : {}),
          ...(detail.materialGeneration ? { materialGeneration: detail.materialGeneration } : {}),
          observationKind: "persisted_snapshot_only",
        });
        return;
      }
      const binding = await rt.bindingStatus();
      await print({ accountRef: { platform, account }, status: binding.status, observationKind: "persisted_snapshot_only" });
      return;
    }
    case "revoke-account":
      if (rest.length) throw new AppError("invalid_argument", "revoke-account 不接受位置参数");
      await platformRuntimeFor(platform).revoke();
      await print({ accountRef: { platform, account }, revoked: true });
      await closeAll();
      return;
    case "login-status":
      if (isInstagramAccountProbe && (rest.length || Object.keys(values).some(key => !["platform", "account", "probe-keyword", "preset", "timeout"].includes(key)))) throw new AppError("invalid_argument", "Instagram login-status 只接受关键词与调用预算");
      const loginObservation = platform === "bilibili" ? await adapterFor(platform).loginStatus({ force: true }) : await platformRuntimeFor(platform).loginStatus(isInstagramAccountProbe ? { ...timing, ...(values["probe-keyword"] !== undefined ? { probeKeyword: values["probe-keyword"] } : {}) } : undefined);
      if (isInstagramAccountProbe && controller?.signal.aborted) throw new AppError("timeout", "Instagram 主动探测已取消");
      await print(loginObservation);
      await closeAll();
      return;
    case "search": {
      const verificationMode=values['verification-mode'];
      if(verificationMode!==undefined&&(verificationMode!=='manual'||platform!=='douyin'||identity!=='managed/default'))throw new AppError('invalid_argument','manual 验证只适用于抖音显式受管搜索');
      const keyword = platform === "x" ? rest.join(" ") : rest.join(" ").trim();
      if (!keyword.trim()) throw new AppError("invalid_argument", "缺少搜索关键词");
      const cursorMode = values["pagination-mode"] === "cursor";
      const filters = exactContent ? strictFilters : jsonObject(values.filters, "--filters");
      if (!cursorMode && (values.cursor !== undefined || values["cursor-file"] !== undefined || filters !== undefined)) throw new AppError("invalid_argument", "cursor 和 filters 需要 cursor 模式");
      if (cursorMode && values.page !== undefined) throw new AppError("invalid_argument", "cursor 模式不接受 page");
      const limit = cursorMode ? listInteger(values.limit, "--limit") : values.limit ? Number.parseInt(values.limit, 10) : undefined;
      const page = values.page ? Number.parseInt(values.page, 10) : undefined;
      const started = Date.now();
      if (cursorMode) {
        const cursor = isV2OnlyContent ? strictCursor : await listCursor(values.cursor, values["cursor-file"]);
        const result = await pageResult({ platform, account, operation: "search", surface: "search", query: { keyword, ...(filters ? { filters: filters as CursorValue } : {}), ...contentIdentityScope(identity), ...(context ? { identity: context.identity } : {}) } }, { limit, cursor }, timing, (native, lease, deadline) => { const options = { keyword, paginationMode: "cursor" as const, ...(verificationMode === "manual" ? { verificationMode: "manual" as const } : {}), ...(filters ? { filters } : {}), ...(native !== undefined ? { cursor: native } : {}), ...contentIdentityScope(identity), ...(context ? { identity: context.identity } : {}), ...timing }; return selectedRuntime!.searchBatch(options, lease, deadline); }, { selected: selectedRuntime, context });
        await printContentResult({ ...result, tookMs: Date.now() - started }); return;
      }
      if (v2) {
        const { nextCursor: _nativeCursor, ...result } = await readContent(platform, "search", adapter => adapter.search({ keyword, ...(limit !== undefined ? { limit } : {}), ...(page !== undefined ? { page } : {}), ...timing }), timing);
        await printContentResult({ ...result, tookMs: Date.now() - started }); return;
      }
      const result = await adapterFor(platform).search(keyword, {
        ...(limit !== undefined ? { limit } : {}),
        ...(page !== undefined ? { page } : {}),
        ...timing,
      });
      await print({ ...(v2 ? searchV2(result) : result), tookMs: Math.round((Date.now() - started) * 10) / 10 });
      await closeAll();
      return;
    }
    case "detail": {
      const target = xRef?.id ?? youtubeRef?.id ?? rest.join(" ").trim();
      if (!target) throw new AppError("invalid_argument", "缺少 BV 号或视频 URL");
      const result = v2 ? await readContent(platform, "detail", (adapter, lease) => adapter.detail({ platform, id: target }, timing, lease), timing) : await adapterFor(platform).detail(target, timing);
      await printContentResult(result);
      return;
    }
    case "sources": {
      const target = xRef?.id ?? rest.join(" ").trim();
      if (!target) throw new AppError("invalid_argument", "缺少 BV 号或视频 URL");
      const cid = values.cid ? Number.parseInt(values.cid, 10) : undefined;
      if (v2 && cid === undefined) { await printContentResult(await readContent(platform, "resolveMedia", (adapter, lease) => adapter.resolveMedia({ platform, id: target }, timing, lease), timing)); return; }
      else { const result = await adapterFor(platform).resolveMedia(target, { ...(cid !== undefined ? { cid } : {}), ...timing }); await print(v2 ? mediaV2(result) : result); }
      await closeAll();
      return;
    }
    case "reddit-verify": {
      if (values.platform !== undefined && values.platform !== "reddit") throw new AppError("invalid_argument", "reddit-verify 仅支持 --platform reddit");
      if (rest.length) throw new AppError("invalid_argument", "reddit-verify 不接受位置参数");
      const result = await verifyRedditAnonymousProfile();
      await print(result);
      await closeAll();
      return;
    }
    case "comments": {
      if (rest.length !== 1 || !rest[0]!.trim()) throw new AppError("invalid_argument", "用法: comments <BV/av/cv或URL> [--parent RPID]");
      const targetId = xRef?.id ?? youtubeRef?.id ?? redditRef?.id ?? rest[0]!.trim();
      if (values.page !== undefined || values.cid !== undefined || values.runs !== undefined || values.filters !== undefined || values.parameters !== undefined) {
        throw new AppError("invalid_argument", "comments 不接受 --page、--cid、--runs、--filters 或 --parameters");
      }
      const cursor = isV2OnlyContent ? strictCursor : await listCursor(values.cursor, values["cursor-file"]);
      const limit = listInteger(values.limit, "--limit");
      const parentId = values.parent;
      if (parentId !== undefined && !parentId.trim()) throw new AppError("invalid_argument", "--parent 不能为空");
      const parent = platform === "x" || platform === "douyin" ? xParent : platform === "reddit" ? redditParent : parentId !== undefined ? { platform, id: parentId.trim(), content: { platform, id: targetId } } : undefined;
      const ref = { platform, id: targetId };
      const requestRef = platform === "reddit" ? { platform, id: rest[0]!.trim() } : ref;
      // Default and explicit atom share one scope; only native adds the source
      // binding, so old atom snapshot remainders stay resumable.
      const scope: Omit<PageScope, "session"> = { platform, account, operation: "comments", surface: "comments", query: { content: ref, ...(parent ? { parent } : {}), ...(commentsSource === "native" ? { source: "native" } : {}), ...contentIdentityScope(identity), ...(context ? { identity: context.identity } : {}) } as unknown as CursorValue };
      const deadline = new Deadline(operationTimeoutMs(platform, timing));
      const runtime = selectedRuntime!;
      let fetched = false;
      const result = await contentTransaction(runtime, platform, timing, deadline, async lease => {
        const delivery = await readPage({ limit, cursor }, { nativeContinuationAvailable: nativeContinuationAvailable(runtime.capabilities(), "comments"), scope: async () => {
          if (!fetched) checkContent(platform, timing);
          const binding = await runtime.binding(lease, context);
          const principalSession = runtime.principalBinding ? await runtime.principalBinding(lease, context) : undefined;
          if (!fetched) checkContent(platform, timing);
          return { ...scope, session: binding, ...(principalSession ? { principalSession } : {}) };
        }, fetchPage: async native => {
          fetched = true;
          checkContent(platform, timing);
          const page = await runtime.commentsBatch(requestRef, { ...(parent ? { parent } : {}), ...(native !== undefined ? { cursor: native } : {}), ...(limit !== undefined ? { limit } : {}), ...(commentsSource !== undefined ? { source: commentsSource } : {}), ...contentIdentityScope(identity), ...(context?.operation === "comments" ? { identity: context.identity, identityProbeKeyword: values["identity-probe-keyword"]! } : {}), ...timing }, lease, deadline);
          checkContent(platform, timing);
          const { comments, hasMore, nextCursor, ...metadata } = page;
          return { positions: comments, hasMore, ...(nextCursor !== null && nextCursor !== undefined ? { continuation: nextCursor } : {}), metadata };
        } });
        checkContent(platform, timing);
        const batchIdentity = delivery.cached && runtime.batchIdentity?.("comments", context);
        if (batchIdentity) opsIdentity(batchIdentity);
        return { ...(delivery.metadata as object), comments: delivery.positions, hasMore: delivery.hasMore, nextCursor: delivery.nextCursor, delivery: delivery.delivery, cached: delivery.cached };
      });
      await printContentResult(result);
      return;
    }
    case "bench": {
      const [subcommand, ...args] = rest;
      if (!subcommand || args.length === 0) throw new AppError("invalid_argument", "用法: bench <search|sources> <参数> [--runs 3]");
      const runs = values.runs ? Number.parseInt(values.runs, 10) : 3;
      await bench(subcommand, args.join(" "), runs, timing);
      await closeAll();
      return;
    }
    case undefined:
    case "help":
      process.stdout.write(HELP);
      return;
    default:
      throw new AppError("invalid_argument", `未知命令: ${command}`, { hint: "运行 npm run cli -- help" });
  }
  } catch (error) {
    if (isContent) {
      throw await attachRuntimeRiskAndHandoff(platform, error, {
        operation: command === "sources" ? "resolveMedia" : command!,
        ...(values.surface ? { surface: values.surface } : {}),
        ...(command === "search" && rest.length ? { query: rest.join(" ") } : rest.length ? { target: rest.join(" ") } : {}),
        ...(values.parent ? { parent: values.parent } : {}),
        ...(values.cursor ? { nextCursor: values.cursor } : {}),
        identity: (platform === "youtube" || (platform === "instagram" && !context) || (platform === "douyin" && identity !== "managed/default")) ? "anonymous" : "managed",
        account,
        requestDigest:handoffRequestDigest({platform,account,...(v2?{contractVersion:2}:{}),...(command==='search'?{keyword:rest.join(' ')}:command==='list'?{}:{id:rest.join(' ')}),...(values.surface?{surface:values.surface}:{}),...(values.kind?{kind:values.kind}:{}),...(values.partition?{partitionId:values.partition}:{}),...(values['pagination-mode']?{paginationMode:values['pagination-mode']}:{}),...(values.limit?{limit:Number(values.limit)}:{}),...(values.cursor||strictCursor?{cursor:values.cursor??strictCursor}:{}),...(values.filters?{filters:JSON.parse(values.filters)}:{}),...(values.parameters?{parameters:JSON.parse(values.parameters)}:{}),...(values.identity?{identity:platform==='douyin'?values.identity:JSON.parse(values.identity)}:{}),...(values['verification-mode']?{verificationMode:values['verification-mode']}:{}),...(values['identity-probe-keyword']?{identityProbeKeyword:values['identity-probe-keyword']}:{}),...(commentsSource?{commentsSource}:{}),...(values.parent?{parent:{platform,id:values.parent,content:{platform,id:rest.join(' ')}}}:{})}),
        stoppedStage: command!,
        recordTicket: true,
      });
    }
    throw error;
  }
  });
  } finally {
    if (controller) {
      process.removeListener("SIGINT", cancel);
      process.removeListener("SIGTERM", cancel);
    }
  }
}

withOpsTask({readOnly:['diagnostics','capabilities','panel-current-context','video-asr-status'].includes(process.argv[2]??'')&&!process.argv.includes('--online'),platform:(()=>{if(['diagnostics','cleanup','workbench','panel-current-context','video-asr-status','asr-configure'].includes(process.argv[2]??''))return 'local';const i=process.argv.indexOf('--platform');return i>=0?process.argv[i+1]??'bilibili':process.argv.find(x=>x.startsWith('--platform='))?.split('=')[1]??'bilibili';})(),operation:process.argv[2]??'help',account:(()=>{const i=process.argv.indexOf('--account');return i>=0?process.argv[i+1]:process.argv.find(x=>x.startsWith('--account='))?.slice(10)??'default';})(),budgetMs:(()=>{const i=process.argv.indexOf('--timeout');return i>=0?Number(process.argv[i+1]):Number(process.argv.find(x=>x.startsWith('--timeout='))?.slice(10)??30000);})(),observe:t=>process.stderr.write(JSON.stringify({ops:t})+'\n')},async()=>{try{return await main();}catch(error){try{await closeAll();}catch{opsCleanup('uncertain');}throw error;}})
  .then(() => process.exit(0))
  .catch(async (error: unknown) => {
    const payload = toErrorPayload(error, accountErrorVersion === 2 || process.argv.includes("--pagination-mode=cursor") || (process.argv.includes("--pagination-mode") && process.argv[process.argv.indexOf("--pagination-mode") + 1] === "cursor") || process.argv.includes("--contract-version=2") || (process.argv.includes("--contract-version") && process.argv[process.argv.indexOf("--contract-version") + 1] === "2") ? 2 : 1);
    logger.error("cli failed", publicOutput(payload) as Record<string, unknown>);
    await print(payload);
    process.exit(payload.code === "internal" ? 1 : 2);
  });
