import {currentOpsTask,opsStage,opsCleanup} from './ops-audit.js';
import "./env.js";
import { lstat, mkdir, open, readFile, readdir, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { createHash, randomBytes } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import path from "node:path";
import { chromium, request, type BrowserContext, type Page } from "playwright";
import { browserProfileDir, config, presets } from "./config.js";
import { AppError } from "./errors.js";
import { logger } from "./logger.js";
import { bilibiliAuthentication, bilibiliAuthenticationInspector, type AuthenticationEvidence } from "../adapters/bilibili/authentication.js";
import { commitVerifiedAuthentication, verifySamePrincipalRefresh, restoreAuthentication, inspectAuthenticationMaterial, authenticationMaterialProof, normalizeAuthenticationMaterial, readAuthenticationMaterial, readActiveAuthenticationMaterial, authenticationStatesEqual, type AuthenticationMaterial, type AuthenticationBindingInspector, type AuthenticationStrategy } from "./authentication.js";
import { resolveAccount } from "./accounts.js";
import { accountScopeKey, currentAccount, withAccountContext } from "./account-context.js";
import { acquireProfileLock } from "./profile-lock.js";
import type { Deadline } from "./deadline.js";
import { prepareGeneration, publishGeneration, readGeneration, readGenerationProtection, type JsonValue } from "./generation.js";
import { extractMaterialPrincipalDigest } from "./principal-digest.js";
import type { SnapshotProtectionMode } from "./snapshot-protection.js";
import { checkLoginControl, loginDeadline,loginSignal,withLoginControl } from './login-control.js';
import {openManagedBrowser,managedBrowser} from './managed-browser.js';
import {hashPrincipal} from './principal-digest.js';

interface Session {
  context: BrowserContext;
  platform: string;
  account: string;
  lastUsed: number;
  released: Promise<void>;
  borrowLock: () => () => Promise<void>;
}

const admittedTask = new AsyncLocalStorage<boolean>();
const idleClosings = new Map<string, Promise<void>>();
const sessions = new Map<string, Session>();
/** Explicit code-only lifecycle fixture. Production always uses the process
 * owning BrowserServer; no environment or public request can select a factory. */
const sessionBrowserFactories=new AsyncLocalStorage<(profile:string,options:Parameters<typeof chromium.launchPersistentContext>[1])=>Promise<BrowserContext>>();
export function withSessionBrowserFactory<T>(factory:(profile:string,options:Parameters<typeof chromium.launchPersistentContext>[1])=>Promise<BrowserContext>,task:()=>Promise<T>):Promise<T>{return sessionBrowserFactories.run(factory,task);}
const launching = new Map<string, Promise<Session>>();
let idleTimer: NodeJS.Timeout | undefined;
let headlessOverride: boolean | undefined;

// A list operation can start entirely offline and later launch a browser. Hold
// one stable-root lock for its complete lifetime, sharing ownership with any
// browser it opens so neither can unlock while the other is still active.
const accountScopes = new Map<string, { borrow(): () => Promise<void> }>();
const pendingUnlocks = new Set<() => Promise<void>>();
/** Each reference decrements once; the final unlock remains retryable after failure. */
function sharedUnlock(unlock: () => Promise<void>) {
  let users = 0;
  let unlocked = false;
  let pending: Promise<void> | undefined;
  const retry = async () => {
    if (unlocked) return;
    if (!pending) pending = unlock().then(() => { unlocked = true; pendingUnlocks.delete(retry); }, error => { pendingUnlocks.add(retry); throw error; }).finally(() => { pending = undefined; });
    await pending;
  };
  const borrow = () => {
    if (unlocked || users === 0 && pendingUnlocks.has(retry)) throw new AppError("internal", "账号锁释放失败，拒绝新借用");
    users++;
    let dropped = false;
    return async () => {
      if (!dropped) { dropped = true; users--; }
      if (users === 0) await retry();
    };
  };
  return { borrow };
}
export async function withAccountScope<T>(platform: string, task: () => Promise<T>, deadline?: Deadline, profiles?: Readonly<Record<string, string>>, account = currentAccount()): Promise<T> {
  // Caller must serialize per platform with withPlatformLock.
  const key = accountScopeKey(platform, account);
  const pending = launching.get(key);
  if (pending) await withinDeadline(pending, deadline);
  const existing = sessions.get(key);
  if (existing) {
    const release = existing.borrowLock();
    const scope = { borrow: existing.borrowLock };
    accountScopes.set(key, scope);
    try { return await task(); } finally { if (accountScopes.get(key) === scope) accountScopes.delete(key); await release(); }
  }
  const unlock = await acquireProfileLock(resolveAccount(platform, account, profiles).profileDir, deadline?.remaining() ?? presets.timeoutMs.balanced);
  const scope = sharedUnlock(unlock);
  const release = scope.borrow();
  accountScopes.set(key, scope);
  try { deadline?.remaining(); return await task(); }
  finally { if (accountScopes.get(key) === scope) accountScopes.delete(key); await release(); }
}

/** An unforgeable, explicitly passed capability valid only during its transaction. */
declare const sessionLeaseBrand: unique symbol;
export interface SessionLease { readonly [sessionLeaseBrand]: true }
type LeaseState = { platform: string; account: string; root: string; active: boolean; closed: boolean; failed: boolean; lockUncertain: boolean; resourceUncertain?: boolean; deadline?: Deadline; committed?: boolean; writing: boolean; finalizing: boolean; writeDone?: Promise<void>; pending: Set<Promise<PromiseSettledResult<unknown>>> };
const liveLeases=new Set<LeaseState>();
export function sessionOperationStatus(options:{dataDir?:string;platform?:string;account?:string}={}){return {leases:[...liveLeases].filter(s=>(!options.dataDir||s.root.toLowerCase().startsWith(path.join(options.dataDir,'browser').toLowerCase()+path.sep))&&(!options.platform||s.platform===options.platform)&&(!options.account||s.account===options.account)).map(s=>({platform:s.platform,account:s.account,active:s.active,closed:s.closed,uncertain:s.lockUncertain,pending:s.pending.size})),activeTasks:[...activeTasks].filter(([p])=>(!options.dataDir||path.resolve(options.dataDir)===path.resolve(config.dataDir))&&!options.account&&(!options.platform||p===options.platform)).map(([platform,count])=>({platform,count})),scope:'current-process; durable profile locks reported separately'};}
const leaseContext = new AsyncLocalStorage<LeaseState>();
const sessionLeases = new WeakMap<object, LeaseState>();

/** Register synchronously before the first await. Nested operations may register
 * independently: only the lease owner drains them, never an individual child. */
export function leaseOperation<T>(lease: SessionLease, platform: string, operation: () => Promise<T>): Promise<T> {
  const state = lease && typeof lease === "object" ? sessionLeases.get(lease) : undefined;
  if (!state || !state.active || state.platform !== platform) {
    const rejected = Promise.reject<T>(new AppError("invalid_argument", "会话租约无效、已失效或平台不匹配"));
    void rejected.catch(() => {});
    return rejected;
  }
  let result: Promise<T>;
  try { result = operation(); } catch (error) { result = Promise.reject(error); }
  result = result.catch(reason => {
    state.failed = true;
    throw reason;
  });
  const observed = result.then<PromiseSettledResult<unknown>, PromiseSettledResult<unknown>>(
    value => ({ status: "fulfilled", value }), reason => ({ status: "rejected", reason }),
  );
  state.pending.add(observed);
  // Keep settled outcomes until lease completion so child failures are reported
  // and prevent subsequent writes. A completed publication is a commit point:
  // later callback failures do not roll that publication back.
  return result;
}
export function assertSessionLease(lease: SessionLease, platform: string): void {
  const state = lease && typeof lease === "object" ? sessionLeases.get(lease) : undefined;
  if (!state || !state.active || state.platform !== platform) throw new AppError("invalid_argument", "会话租约无效、已失效或平台不匹配");
}
/** Internal integration: reuse the ORIGINAL transaction budget after lock waiting, never renew it. */
export function sessionLeaseDeadline(lease: SessionLease, platform: string): Deadline | undefined {
  assertSessionLease(lease, platform);
  return sessionLeases.get(lease)!.deadline;
}
/** Trusted integration only: a possibly live isolated resource makes release unsafe.
 * Works during lease draining as well as the callback, but never after drain completes. */
export function retainSessionLeaseRoot(lease: SessionLease, platform: string): void {
  const state = lease && typeof lease === 'object' ? sessionLeases.get(lease) : undefined;
  if (!state || state.closed || state.platform !== platform) throw new AppError('invalid_argument', '会话租约无效、已失效或平台不匹配');
  if (!state.lockUncertain) {
    const scope = accountScopes.get(accountScopeKey(platform, state.account));
    if (!scope) throw new AppError('internal', '账号锁作用域不可用');
    scope.borrow(); // Deliberately never release: an unconfirmed resource may still be live.
    state.lockUncertain = true;
  }
  opsCleanup('uncertain');state.resourceUncertain = true;
  state.failed = true;
}
/** Serializes the entire transaction and holds the stable profile-root lock without launching a browser. */
export function withSessionLease<T>(platform: string, task: (lease: SessionLease) => Promise<T>, deadline?: Deadline, profiles?: Readonly<Record<string, string>>, account = currentAccount()): Promise<T> {
  deadline ??= loginDeadline();
  checkLoginControl();
  // The injected registry is a trusted internal integration seam, not user input.
  if (profiles && platform === "bilibili") throw new AppError("unsupported", "B站账号不支持注入 profile");
  // Generic platforms must name their code-only root; never fall back to a credential registration.
  if (!profiles && platform !== "bilibili") throw new AppError("unsupported", "通用平台需要显式账号根，不接受隐式默认注册");
  const root = resolveAccount(platform, account, profiles).profileDir;
  return withPlatformLock(platform, () => withAccountScope(platform, async () => {
    const lease = Object.freeze({}) as SessionLease;
    const state: LeaseState = { platform, account, root, active: true, closed: false, failed: false, lockUncertain: false, deadline, writing: false, finalizing: false, pending: new Set() };
    sessionLeases.set(lease, state);liveLeases.add(state);opsStage('lease-acquired');
    let result: T | undefined;
    let callbackError: unknown;
    let callbackFailed = false;
    try { result = await leaseContext.run(state, () => withAccountContext(account, () => task(lease))); }
    catch (error) { state.failed = true; callbackFailed = true; callbackError = error; }
    finally { state.active = false; }
    // Admission is closed before draining. The actual operations, including their
    // cleanup, finish under both locks; never race their completion with a timeout.
    const outcomes = await Promise.all([...state.pending]);
    state.closed = true;if(!state.lockUncertain)liveLeases.delete(state);
    if (state.lockUncertain) throw new AppError("internal", state.resourceUncertain ? "认证资源状态不确定，账号锁已保留" : "认证提交结果不确定，账号锁已保留");
    if (callbackFailed) throw callbackError;
    const failed = outcomes.find(outcome => outcome.status === "rejected");
    if (failed?.status === "rejected") throw failed.reason;
    try { deadline?.remaining(); } catch (error) {
      if (state.committed) throw new AppError("internal", "认证提交结果不确定，请重新读取账户状态");
      throw error;
    }
    return result as T;
  }, deadline, profiles, account), deadline, false);
}

async function launch(platform: string, deadline?: Deadline, account = currentAccount()): Promise<Session> {
  const key = accountScopeKey(platform, account);
  const root = resolveAccount(platform, account).profileDir;
  const scopedRelease = accountScopes.get(key)?.borrow();
  try { await mkdir(root, { recursive: true }); }
  catch (error) { if (scopedRelease) await scopedRelease(); throw error; }
  const underlyingRelease = scopedRelease ?? await acquireProfileLock(root, deadline?.remaining() ?? presets.timeoutMs.balanced);
  const shared = sharedUnlock(underlyingRelease);
  const releaseProfileLock = shared.borrow();
  const borrowLock = shared.borrow;
  const headless = headlessOverride ?? config.headless;
  let context: BrowserContext | undefined;
  let launchAttempted = false;
  let restorationUncertain = false;
  try {
    deadline?.remaining();
    await assertProfileUsable(root);
    const userDataDir = await activeProfile(root, platform === 'bilibili' ? value => bilibiliSnapshotForRead(value, account) : localSnapshotValid);
    deadline?.remaining();
    const timeout = deadline?.remaining();
    launchAttempted = true;
    const launchOptions = {
      headless,
      ...(timeout !== undefined ? { timeout } : {}),
      locale: "zh-CN",
      timezoneId: "Asia/Shanghai",
      viewport: { width: 1280, height: 900 },
      args: [],
    };
    const fixture=sessionBrowserFactories.getStore();
    context = fixture?await fixture(userDataDir,launchOptions):(await openManagedBrowser(userDataDir,launchOptions,{},10000)).context;
    const workOwner=managedBrowser(context);
    if(workOwner)context.close=()=>workOwner.close();
    deadline?.remaining();
    context.setDefaultTimeout(presets.timeoutMs.balanced);
    context.setDefaultNavigationTimeout(presets.timeoutMs.balanced);
    // Chromium 自己的 cookie 持久化不可靠时，用显式保存的登录态兜底。
    await restoreStorageState(platform, context, root, () => { restorationUncertain = true; });
    deadline?.remaining();
    let resolveRelease!: () => void;
    let rejectRelease!: (cause: unknown) => void;
    const released = new Promise<void>((resolve, reject) => { resolveRelease = resolve; rejectRelease = reject; });
    // Also observe spontaneous close failures, while explicit close still awaits the same promise.
    void released.catch(cause => logger.warn("profile lock release failed", { platform, error: String(cause) }));
    const session: Session = { context, platform, account, lastUsed: Date.now(), released, borrowLock };
    context.on("close", () => {
      if (sessions.get(key) === session) sessions.delete(key);
      void (async()=>{if(workOwner)await workOwner.close();await releaseProfileLock();})().then(resolveRelease,rejectRelease);
      logger.info("chromium closed", { platform, account });
    });
    return session;
  } catch (cause) {
    if (restorationUncertain) {
      // The isolated verifier may still own transport resources even after the
      // work context closes. The launch owner must retain its OWN root reference
      // on legacy paths that have no accountScopes entry.
      await cleanupFailedLaunch(context, async () => {});
      throw new AppError('internal', '隔离认证资源关闭未确认，账号锁已保留', { cause });
    }
    // Never release the profile lock if cleanup is uncertain: Chromium may
    // still be writing this profile even though startup failed.
    if (launchAttempted && !context) {
      throw new AppError("internal", "浏览器启动失败且进程状态不确定，账号锁已保留", { cause });
    }
    await cleanupFailedLaunch(context, releaseProfileLock);
    if (cause instanceof AppError) throw cause;
    if (deadline) {
      deadline.remaining();
      if (cause instanceof Error && cause.name === "TimeoutError") throw new AppError("timeout", "启动 Chromium 超时", { cause });
    }
    const detail = cause instanceof Error ? cause.message : String(cause);
    const hint = /Executable doesn't exist/i.test(detail)
      ? "先执行 npx playwright install chromium（受限沙箱见 docs/setup.md 的手动放置方式）"
      : /EPERM|EACCES|拒绝访问|platform_channel|Mojo/i.test(detail)
        ? "浏览器进程或 IPC 被系统/沙箱拦截；请在不受限的环境运行，或检查安全软件"
        : undefined;
    throw new AppError("internal", `无法启动 Chromium（平台 ${platform}）：${detail.split("\n")[0]}`, {
      ...(hint ? { hint } : {}),
      cause,
    });
  }
}

async function assertNoV2PublicationResidue(root: string): Promise<void> {
  if (await markerExists(root, "omni-generation-ever-published")) throw new AppError("internal", "账号代次记录冲突，拒绝回退旧 profile");
  const generationsDir = path.join(root, "omni-generations");
  let info: Awaited<ReturnType<typeof lstat>> | undefined;
  try { info = await lstat(generationsDir); }
  catch (cause) { if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause; }
  if (info && (!info.isDirectory() || info.isSymbolicLink())) throw new AppError("internal", "账号代次目录不安全");
  let names: string[];
  try { names = await readdir(root); }
  catch (cause) { if ((cause as NodeJS.ErrnoException).code === "ENOENT") return; throw cause; }
  // Inspect generations even when their profile directory has disappeared.
  // Publication removes pending before replacing the manifest, so only an
  // intact pending record establishes an unambiguously staged candidate.
  const generations = path.join(root, "omni-generations");
  let entries: string[];
  try { entries = await readdir(generations); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") entries = []; else throw error; }
  const staged = new Set<string>();
  for (const id of entries) {
    try {
      if (!/^[0-9a-f]{32}$/.test(id)) throw new Error("unexpected generation entry");
      const generation = path.join(generations, id);
      const dirInfo = await lstat(generation);
      const pendingInfo = await lstat(path.join(generation, "pending"));
      const snapshotInfo = await lstat(path.join(generation, "snapshot.json"));
      if (!dirInfo.isDirectory() || dirInfo.isSymbolicLink() ||
          !pendingInfo.isFile() || pendingInfo.isSymbolicLink() ||
          !snapshotInfo.isFile() || snapshotInfo.isSymbolicLink() ||
          await readFile(path.join(generation, "pending"), "utf8") !== id) throw new Error("invalid staged generation");
      staged.add(id);
    } catch (cause) {
      throw new AppError("internal", "代次记录缺失或候选状态不确定，拒绝回退旧 profile", { cause });
    }
  }
  for (const name of names.filter(name => /^profile-[0-9a-f]{32}$/.test(name))) {
    const info = await lstat(path.join(root, name));
    if (!info.isDirectory() || info.isSymbolicLink() || !staged.has(name.slice("profile-".length)))
      throw new AppError("internal", "代次记录缺失或候选状态不确定，拒绝回退旧 profile");
  }
}

/** Resolve only a published, locally generated candidate under the stable root. */
export async function activeProfile(root: string, validator: (value: Readonly<JsonValue>) => boolean | Promise<boolean> = localSnapshotValid): Promise<string> {
  await assertNoPendingCommit(root);
  let managed = false;
  const marker = path.join(root, "omni-generation-managed");
  let markerInfo: Awaited<ReturnType<typeof lstat>> | undefined;
  try { markerInfo = await lstat(marker); }
  catch (cause) { if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause; }
  if (markerInfo) {
    if (!markerInfo.isFile() || markerInfo.isSymbolicLink()) throw new AppError("internal", "账号代次标记无效");
    // Once a marker was observed, every read/lookup failure is corruption,
    // never evidence that this is a legacy account.
    const version = await readFile(marker, "utf8");
    if (version === "v2") {
      const generation = await requireManagedGeneration(root, validator);
      const dir = path.join(root, "profile-" + generation.id);
      const profileInfo = await lstat(dir);
      if (!profileInfo.isDirectory() || profileInfo.isSymbolicLink()) throw new AppError("internal", "活动 profile 不安全或不存在");
      return dir;
    }
    if (version !== "v1") throw new AppError("internal", "账号代次标记无效");
    await assertNoV2PublicationResidue(root);
    managed = true;
  } else {
    // A failed, unpublished candidate may leave its directory behind. A
    // manifest, however, proves publication and forbids fallback to legacy.
    if (await markerExists(root, "omni-generation-ever-published")) throw new AppError("internal", "账号代次标记缺失，拒绝回退旧 profile");
    const generations = path.join(root, "omni-generations");
    let generationInfo: Awaited<ReturnType<typeof lstat>> | undefined;
    try { generationInfo = await lstat(generations); }
    catch (cause) { if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause; }
    if (generationInfo) {
      if (!generationInfo.isDirectory() || generationInfo.isSymbolicLink()) throw new AppError("internal", "账号代次目录不安全");
      if (await markerExists(generations, "manifest.json")) throw new AppError("internal", "账号代次标记缺失，拒绝回退旧 profile");
    }
  }
  let id: string;
  try { const pointer = path.join(root, "omni-active-profile"); const info = await lstat(pointer); if (!info.isFile() || info.isSymbolicLink()) throw new AppError("internal", "活动 profile 指针不安全"); id = await readFile(pointer, "utf8"); }
  catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT" && !managed) {
      // Residual generations prove that this is not a pristine legacy root.
      let names: string[];
      try { names = await readdir(root); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return root; throw error; }
      if (names.some(name => /^(candidate-|omni-backup-)/.test(name))) throw new AppError("internal", "代次记录缺失，拒绝回退旧 profile");
      await assertNoV2PublicationResidue(root);
      return root;
    }
    throw new AppError("internal", "活动 profile 指针缺失或不可读", { cause });
  }
  if (!managed) throw new AppError("internal", "账号代次标记缺失");
  if (!/^candidate-[0-9a-f]{32}$/.test(id)) throw new AppError("internal", "活动 profile 指针无效");
  const dir = path.join(root, id);
  const info = await lstat(dir);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new AppError("internal", "活动 profile 不安全或不存在");
  return dir;
}

/** Release only after a failed launch's browser is known to be closed. */
export async function cleanupFailedLaunch(context: Pick<BrowserContext, "close"> | undefined, unlock: () => Promise<void>): Promise<void> {
  if (context) {
    try { await context.close(); }
    catch (cause) {
      throw new AppError("internal", "浏览器启动失败且关闭状态不确定，账号锁已保留", { cause });
    }
  }
  await unlock();
}

export async function getContext(platform: string, deadline?: Deadline, account = currentAccount()): Promise<BrowserContext> {
  const key = accountScopeKey(platform, account);
  deadline?.remaining();
  if (closingAll && !admittedTask.getStore()) await withinDeadline(closingAll, deadline);
  const idleClosing = idleClosings.get(key);
  if (idleClosing) await withinDeadline(idleClosing, deadline);
  deadline?.remaining();
  const existing = sessions.get(key);
  if (existing) {
    const profile = resolveAccount(platform, account).profileDir;
    await assertProfileUsable(profile);
    if (platform === 'bilibili') await activeProfile(profile, value => bilibiliSnapshotForRead(value, account));
    existing.lastUsed = Date.now();
    return existing.context;
  }
  let pending = launching.get(key);
  if (!pending) {
    pending = launch(platform, deadline, account)
      .then((session) => {
        sessions.set(key, session);
        armIdleTimer();
        return session;
      })
      .finally(() => launching.delete(key));
    launching.set(key, pending);
  }
  const session = await withinDeadline(pending, deadline);
  deadline?.remaining();
  session.lastUsed = Date.now();
  armIdleTimer();
  return session.context;
}

/** Stop waiting at the deadline without leaving an unobserved rejection. */
function withinDeadline<T>(promise: Promise<T>, deadline?: Deadline): Promise<T> {
  if (!deadline) return promise;
  const remaining = deadline.remaining();
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new AppError("timeout", "调用超时")), remaining);
    promise.then(value => { clearTimeout(timer); resolve(value); }, error => { clearTimeout(timer); reject(error); });
  });
}

const locks = new Map<string, Promise<void>>();
const activeTasks = new Map<string, number>();
let closingAll: Promise<void> | undefined;

/** 同一平台串行执行：共用一个 page，并发 goto 会互相打断。 */
export function withPlatformLock<T>(platform: string, task: () => Promise<T>, deadline?: Deadline, checkCompletion = true): Promise<T> {
  deadline ??= loginDeadline();
  checkLoginControl();
  const owner = leaseContext.getStore();
  if (owner && !owner.closed && owner.platform === platform) return Promise.reject(new AppError("invalid_argument", "不能在会话租约内重复获取同一平台锁"));
  let budget: number | undefined;
  try { budget = deadline?.remaining(); } catch (error) { return Promise.reject(error); }
  const prior = locks.get(platform) ?? Promise.resolve();
  // A newly admitted operation must not enter during a shutdown that is
  // draining the earlier queue. Already-running operations may finish normally.
  const gate = closingAll;
  const previous = prior;
  let expired = false;
  let timer: NodeJS.Timeout | undefined;
  let rejectWaiting!: (error: unknown) => void;
  const waiting = new Promise<T>((_resolve, reject) => { rejectWaiting = reject; });
  if (budget !== undefined) timer = setTimeout(() => {
    expired = true;
    rejectWaiting(new AppError("timeout", "调用超时"));
  }, budget);
  const run = async () => {
    try { checkLoginControl(); if (gate) await withinDeadline(gate, deadline); }
    finally { if (timer) clearTimeout(timer); }
    if (expired) throw new AppError("timeout", "调用超时");
    deadline?.remaining();
    // Once started, wait for the actual operation and its cleanup. This is not hard cancellation.
    activeTasks.set(platform, (activeTasks.get(platform) ?? 0) + 1);
    try {
      const result = await admittedTask.run(true, task);
      if (checkCompletion) deadline?.remaining();
      return result;
    } finally {
      const remaining = (activeTasks.get(platform) ?? 1) - 1;
      if (remaining) activeTasks.set(platform, remaining);
      else activeTasks.delete(platform);
    }
  };
  const next = previous.then(run, run);
  locks.set(platform, next.then(() => undefined, () => undefined));
  return Promise.race([next, waiting]);
}

/** The platform response, not cookie presence or UI assertion, authorizes publication. */
const candidatePrincipals=new WeakMap<object,string>();
export async function probeCandidate(context: Pick<BrowserContext, "request">): Promise<boolean> {
  checkLoginControl();
  const response = await context.request.get("https://api.bilibili.com/x/web-interface/nav", {
    headers: { referer: "https://www.bilibili.com/" }, timeout: Math.min(15000, loginDeadline()?.remaining() ?? 15000),
  });
  if (response.status() === 429) throw new AppError("rate_limited", "候选登录态探测受限流");
  if (response.status() === 412) throw new AppError("risk_control", "候选登录态探测触发风控");
  if (response.status() !== 200) throw new AppError("network_error", "候选登录态探测失败");
  const body = await response.json() as { code?: unknown; data?: { isLogin?: unknown;mid?:unknown } };
  candidatePrincipals.delete(context.request);
  if(body.code===0&&body.data?.isLogin===true&&['string','number'].includes(typeof body.data.mid)&&/^[1-9][0-9]*$/.test(String(body.data.mid)))candidatePrincipals.set(context.request,hashPrincipal('bilibili','bilibili.dedeuserid.v1',String(body.data.mid)));
  if (body?.code === -101) return false;
  if (body?.code !== 0 || typeof body.data?.isLogin !== "boolean") throw new AppError("internal", "候选登录态探测结果无效");
  return body.data.isLogin;
}

/** Capture immutable JSON bytes before any authoritative verification. */
export async function captureCandidateSnapshot(context: Pick<BrowserContext, "storageState">): Promise<string> {
  checkLoginControl();
  const state = await context.storageState({ indexedDB: true });
  checkLoginControl();
  // Origin storage is captured and restored exactly; never silently drop
  // localStorage or IndexedDB, including empty-looking origin records.
  if (!Array.isArray(state.cookies) || !Array.isArray(state.origins))
    throw new AppError("internal", "候选快照缺少 cookies 或 origins");
  if (!(await inspectAuthenticationMaterial(normalizeAuthenticationMaterial(state), bilibiliAuthenticationInspector)).valid)
    throw new AppError("login_required", "候选登录态缺少有效认证材料");
  return JSON.stringify(state);
}

/** Verify the exact supplied snapshot in a fresh, isolated API cookie jar. */
export async function validateCandidateSnapshot(snapshot: string, onUncertain: () => void = () => {}): Promise<string|undefined> {
  checkLoginControl();
  let state: Awaited<ReturnType<BrowserContext["storageState"]>>;
  try { state = JSON.parse(snapshot); } catch { throw new AppError("internal", "候选快照无效"); }
  if (!state || !Array.isArray(state.cookies) || !Array.isArray(state.origins))
    throw new AppError("internal", "候选快照无效");
  const expected = await inspectAuthenticationMaterial(normalizeAuthenticationMaterial(state), bilibiliAuthenticationInspector);
  if (!expected.valid) throw new AppError("login_required", "候选登录态缺少有效认证材料");
  // Playwright owns asynchronous transport/network resources, not just a cookie jar.
  // A rejected creation or disposal does not prove those resources are gone.
  let isolated: Awaited<ReturnType<typeof request.newContext>>;
  checkLoginControl();
  const verificationTimeout = Math.min(15000, loginDeadline()?.remaining() ?? 15000);
  try { isolated = await request.newContext({ storageState: state, timeout: verificationTimeout }); }
  catch { try { onUncertain(); } finally { throw new AppError("internal", "候选认证资源状态不确定"); } }
  try {
    const binding = async () => inspectAuthenticationMaterial(await readAuthenticationMaterial(() => isolated.storageState()), bilibiliAuthenticationInspector);
    const before = await binding();
    if (!before.valid || before.bindingDigest !== expected.bindingDigest) throw new AppError("internal", "候选认证材料恢复不一致");
    checkLoginControl();
    if (!await probeCandidate({ request: isolated }))
      throw new AppError("login_required", "候选登录态未通过平台验证");
    const after = await binding();
    if (!after.valid || after.bindingDigest !== expected.bindingDigest) throw new AppError("internal", "候选认证材料在探测中改变");
    return candidatePrincipals.get(isolated);
  } catch (error) {
    const code = error instanceof AppError && ["login_required", "unsupported", "network_error", "rate_limited", "risk_control", "timeout"].includes(error.code) ? error.code : "internal";
    throw new AppError(code, "候选登录态验证失败");
  } finally {
    try { await isolated.dispose(); }
    catch { try { onUncertain(); } finally { throw new AppError("internal", "候选认证资源状态不确定"); } }
  }
}

function localSnapshotValid(value: Readonly<JsonValue>): boolean {
  try {
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    const state = value as unknown as Awaited<ReturnType<BrowserContext["storageState"]>>;
    return Array.isArray(state.cookies) && Array.isArray(state.origins) && bilibiliAuthentication(state.cookies).valid;
  } catch { return false; }
}

/** Read-time classification only: generation integrity/DPAPI/JSON checks have
 * already succeeded before this validator is called. Never accept expired state. */
class ExpiredBilibiliSnapshot extends AppError {
  constructor(account: string) {
    super('login_required', 'B站保存的登录态已过期，请重新扫码登录', {
      hint: '请在所选 B 站账号槽位执行 login 或 account_login，正常扫码重新登录；原代次和工作 Profile 保留',
      recovery: { type: 'manual_login', platform: 'bilibili', account, tool: 'account_login', arguments: { platform: 'bilibili', account, action: 'start' }, requiresHuman: true },
    });
  }
}
async function bilibiliSnapshotForRead(value: Readonly<JsonValue>, account: string): Promise<boolean> {
  if (localSnapshotValid(value)) return true;
  let expired = false;
  try {
    const material = normalizeAuthenticationMaterial(value);
    // Self-matching is only a storage-shape check, never identity proof.
    if (!originsMatchRequired(material.state.origins, material.state.origins)) return false;
    for (const origin of material.state.origins as Array<Record<string, unknown>>) {
      if (typeof origin.origin !== 'string') return false;
      const url = new URL(origin.origin);
      if (!['http:', 'https:'].includes(url.protocol) || url.origin !== origin.origin) return false;
      if ((origin.localStorage as unknown[]).some(item => !item || typeof item !== 'object' || Array.isArray(item)
        || typeof (item as Record<string, unknown>).name !== 'string' || typeof (item as Record<string, unknown>).value !== 'string')) return false;
      if (origin.indexedDB !== undefined && !Array.isArray(origin.indexedDB)) return false;
    }
    // The platform inspector checks every cookie's shape, including unrelated
    // cookies; malformed material is not positive evidence of expiration.
    const evidence = await bilibiliAuthenticationInspector.inspect(material);
    if (evidence.valid || !Array.isArray(evidence.bindingMaterial)) return false;
    const selected = evidence.bindingMaterial.find((cookie: { name?: unknown }) => cookie.name === 'SESSDATA');
    if (!selected) return false;
    const cookies = material.state.cookies as Array<Record<string, unknown>>;
    const session = cookies.find(cookie => ['name', 'value', 'domain', 'path'].every(key => cookie[key] === selected[key]));
    expired = typeof session?.value === 'string' && session.value.length > 0 && typeof session.expires === 'number'
      && Number.isFinite(session.expires) && session.expires > 0 && session.expires * 1000 <= Date.now();
  } catch { return false; }
  if (expired) throw new ExpiredBilibiliSnapshot(account);
  return false;
}

async function requireManagedGeneration(root: string, validator: (value: Readonly<JsonValue>) => boolean | Promise<boolean> = localSnapshotValid) {
  const result = await readGeneration(path.join(root, "omni-generations"), validator);
  if (!result) throw new AppError("internal", "托管账号代次缺失，拒绝回退旧 profile");
  return result;
}

async function isV2(root: string): Promise<boolean> {
  const marker = path.join(root, "omni-generation-managed");
  let info: Awaited<ReturnType<typeof lstat>>;
  try { info = await lstat(marker); }
  catch (cause) { if ((cause as NodeJS.ErrnoException).code === "ENOENT") { await activeProfile(root); return false; } throw cause; }
  if (!info.isFile() || info.isSymbolicLink()) throw new AppError("internal", "账号代次标记无效");
  const version = await readFile(marker, "utf8");
  if (version !== "v1" && version !== "v2") throw new AppError("internal", "账号代次标记无效");
  if (version === "v1") await activeProfile(root);
  return version === "v2";
}

/** Trusted adapter-only integration; a lease ties every operation to the locked account root.
 * Bilibili continues using its historical cookie transaction and cursor encoding. */
function genericLeaseRoot(lease: SessionLease, platform: string): string {
  assertSessionLease(lease, platform);
  if (platform === "bilibili") throw new AppError("unsupported", "B站使用既有登录流程");
  return sessionLeases.get(lease)!.root;
}
function safeStrategyError(error: unknown): AppError {
  const code = error instanceof AppError && ["login_required", "unsupported", "invalid_argument"].includes(error.code) ? error.code : "internal";
  return new AppError(code, "无法安全处理账号认证状态");
}
function strategyValidator<S>(strategy: AuthenticationStrategy<S>) {
  return async (value: Readonly<JsonValue>): Promise<boolean> => {
    try { return (await inspectAuthenticationMaterial(normalizeAuthenticationMaterial(value), strategy.inspector)).valid; }
    catch { return false; }
  };
}
function assertLeaseWritable(lease: SessionLease, platform: string): void {
  checkLoginControl();
  checkLoginControl();
  assertSessionLease(lease, platform);
  const state = sessionLeases.get(lease)!;
  if (state.failed) throw new AppError("internal", "会话事务已失败，拒绝写入");
  try { state.deadline?.remaining(); } catch (error) { state.failed = true; throw error; }
}

/** Once publication was admitted, draining may close new lease admission while this
 * operation is still running. Keep checking failure and deadline, not active admission. */
function assertLeasePublicationContinuing(lease: SessionLease, platform: string): void {
  checkLoginControl();
  const state = sessionLeases.get(lease);
  if (!state || state.closed || state.platform !== platform) throw new AppError('invalid_argument', '会话租约无效');
  if (state.failed) throw new AppError('internal', '会话事务已失败，拒绝写入');
  try { state.deadline?.remaining(); } catch (error) { state.failed = true; throw error; }
}

function strategyWrite<S>(lease: SessionLease, platform: string, strategy: AuthenticationStrategy<S>, candidate: S, recovery: boolean | "auto"): Promise<void> {
  return leaseOperation(lease, platform, async () => {
    const state = sessionLeases.get(lease)!;
    assertLeaseWritable(lease, platform);
    if (state.writing) {
      state.failed = true;
      throw new AppError("internal", "会话认证写事务正在执行");
    }
    state.writing = true;
    let done!: () => void;
    state.writeDone = new Promise<void>(resolve => { done = resolve; });
    try { await commitStrategySessionImpl(lease, platform, strategy, candidate, recovery); }
    finally { state.writing = false; state.finalizing = false; done(); }
  });
}

/** Verify in an isolated session before atomically publishing the exact verified snapshot.
 * Interrupted publication retains the pending marker and requires explicit recovery. */
export function commitStrategySession<S>(lease: SessionLease, platform: string, strategy: AuthenticationStrategy<S>, candidate: S): Promise<void> {
  return strategyWrite(lease, platform, strategy, candidate, false);
}
/** Recover only by independently verifying a new candidate; never accept a saved snapshot. */
export function recoverStrategySession<S>(lease: SessionLease, platform: string, strategy: AuthenticationStrategy<S>, candidate: S): Promise<void> {
  return strategyWrite(lease, platform, strategy, candidate, true);
}
/** Trusted interactive login only: recover a strictly validated v2 pending barrier,
 * or publish normally when no barrier exists. Never accepts a saved snapshot. */
export function commitOrRecoverStrategySession<S>(lease: SessionLease, platform: string, strategy: AuthenticationStrategy<S>, candidate: S): Promise<void> {
  return strategyWrite(lease, platform, strategy, candidate, 'auto');
}
async function commitStrategySessionImpl<S>(lease: SessionLease, platform: string, strategy: AuthenticationStrategy<S>, candidate: S, recoveryMode: boolean | 'auto' = false): Promise<void> {
  const state = sessionLeases.get(lease)!;
  const root = genericLeaseRoot(lease, platform);
  const release = accountScopes.get(accountScopeKey(platform, state.account))!.borrow();
  let retainRoot = false;
  let publicationStarted = false;
  try {
  const pending = path.join(root, "omni-commit-pending");
  const validatePending = async () => {
    const info = await lstat(pending);
    if (!info.isFile() || info.isSymbolicLink() || await readFile(pending, "utf8") !== "generation-v2") throw new AppError("internal", "提交标记不安全，无法恢复");
  };
  let recovery = recoveryMode === true;
  try {
    if (recoveryMode === 'auto') {
      try { await lstat(pending); recovery = true; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    }
    if (recovery) await validatePending();
    else await assertNoPendingCommit(root);
  } catch (error) { throw safeStrategyError(error); }
  try { await commitVerifiedAuthentication(strategy, candidate, async (material,positivePrincipal) => {
    assertLeaseWritable(lease, platform);
    const materialPrincipal=strategy.principalDigest?.(material)??extractMaterialPrincipalDigest(platform,material);
    if(positivePrincipal&&materialPrincipal&&positivePrincipal!==materialPrincipal)throw new AppError('login_required','材料主体与隔离正向主体不一致；原代次保留');
    const generations = path.join(root, "omni-generations");
    await mkdir(generations, {recursive:true, mode:0o700});
    const validator = strategyValidator(strategy);
    const exact = JSON.stringify(material.state);
    const verified = async (value: Readonly<JsonValue>) => JSON.stringify(value) === exact && await validator(value);
    assertLeaseWritable(lease, platform);
    const prepared = await prepareGeneration(generations, material.state, verified, { protect: true, bindingDomain: strategy.inspector.bindingDomain });
    assertLeaseWritable(lease, platform);
    await mkdir(path.join(root, "profile-" + prepared.id), {mode:0o700});
    assertLeaseWritable(lease, platform);
    if (recovery) await validatePending();
    else await writeFile(pending, "generation-v2", {flag:"wx", mode:0o600});
    // Fail closed after this point, including if the process exits during publication.
    assertLeaseWritable(lease, platform);
    const history = path.join(root, "omni-generation-ever-published");
    try { await writeFile(history, "v1", {flag:"wx", mode:0o600}); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const info = await lstat(history);
      if (!info.isFile() || info.isSymbolicLink() || await readFile(history, "utf8") !== "v1") throw new Error("invalid history");
    }
    assertLeaseWritable(lease, platform);
    await publishGeneration(generations, prepared, verified, () => { assertLeasePublicationContinuing(lease, platform); publicationStarted = true; });
    assertLeasePublicationContinuing(lease, platform);
    const principalDigest = positivePrincipal??strategy.principalDigest?.(material) ?? extractMaterialPrincipalDigest(platform, material);
    await writePrincipalEpochRecord(root, {
      version: 1,
      principalEpoch: randomBytes(16).toString("hex"),
      materialGeneration: prepared.id,
      principalDigest,
      ...(positivePrincipal?{principalEvidence:'positive-probe-v1' as const}:{}),
      updatedAt: new Date().toISOString(),
    });
    assertLeasePublicationContinuing(lease, platform);
    const marker = path.join(root, "omni-generation-managed");
    if (await markerExists(root, "omni-generation-managed")) {
      const info = await lstat(marker);
      if (!info.isFile() || info.isSymbolicLink()) throw new Error("invalid marker");
    }
    assertLeasePublicationContinuing(lease, platform);
    await writeFile(marker, "v2", {mode:0o600});
    assertLeasePublicationContinuing(lease, platform);
    try { await unlink(path.join(root, "omni-session-revoked")); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    // A concurrent failure during publication must leave the pending barrier in place.
    assertLeasePublicationContinuing(lease, platform);
    state.finalizing = true;
    await unlink(pending);
    let deadlineExpired = false;
    try { state.deadline?.remaining(); } catch { deadlineExpired = true; state.failed = true; }
    if (deadlineExpired) {
      try { await writeFile(pending, "generation-v2", {flag:"wx", mode:0o600}); } catch { /* lock is retained even if barrier repair fails */ }
      retainRoot = true; state.lockUncertain = true;
      throw new AppError("internal", "认证提交结果不确定，账号锁已保留");
    }
    // unlink cannot be canceled once issued. If another operation failed while
    // it was in flight, restore the barrier before releasing the root lock.
    if (state.failed) {
      try { await writeFile(pending, "generation-v2", {flag:"wx", mode:0o600}); }
      catch { retainRoot = true; state.lockUncertain = true; throw new AppError("internal", "认证提交结果不确定，账号锁已保留"); }
      throw new AppError("internal", "会话事务已失败，保留提交标记");
    }
    state.committed = true;
  }, () => retainSessionLeaseRoot(lease, platform)); }
  catch (error) {
    if (publicationStarted && error instanceof AppError && error.code === "timeout") throw new AppError("internal", "认证提交结果不确定，请重新读取账户状态");
    throw error;
  }
  } finally { if (!retainRoot) { try { await release(); } catch (error) { throw safeStrategyError(error); } } }
}
/** Restore into an adapter-provided fresh session. On failure the caller must discard it. */
export function restoreStrategySession<S>(lease: SessionLease, platform: string, strategy: AuthenticationStrategy<S>, target: S): Promise<void> {
  return leaseOperation(lease, platform, async () => { await restoreStrategySessionImpl(lease, platform, strategy, target); });
}
/** Trusted internal proof; never expose the returned value outside the authentication boundary. */
export function restoreStrategySessionWithProof<S>(lease: SessionLease, platform: string, strategy: AuthenticationStrategy<S>, target: S): Promise<string> {
  return leaseOperation(lease, platform, () => restoreStrategySessionImpl(lease, platform, strategy, target));
}
/** Work-profile path is resolved under the selected slot's root lease only. */
export function strategyWorkingProfile<S>(lease:SessionLease,platform:string,strategy:AuthenticationStrategy<S>):Promise<string>{
 return leaseOperation(lease,platform,async()=>{const root=genericLeaseRoot(lease,platform);await assertProfileUsable(root);return activeProfile(root,strategyValidator(strategy));});
}
/** Warm state is inspected through the platform's authentication projection.
 * Missing state is restored only after an independent exact-snapshot verifier
 * has closed. Valid but different material is never overwritten. */
export function restoreStrategyWorkingSession<S>(lease:SessionLease,platform:string,strategy:AuthenticationStrategy<S>,target:S,prepare?:(material:AuthenticationMaterial)=>void):Promise<DualLayerRestoreOutcome>{
 return leaseOperation(lease,platform,async()=>{
  const root=genericLeaseRoot(lease,platform);await assertProfileUsable(root);
  const saved=await requireManagedGeneration(root,strategyValidator(strategy));
  const material=normalizeAuthenticationMaterial(saved.snapshot);
  prepare?.(material);
  const live=await readAuthenticationMaterial(()=>strategy.capture(target));
  if(authenticationStatesEqual(material.state,live.state))return {mode:'warm-reused',generationId:saved.id};
  if((await inspectAuthenticationMaterial(live,strategy.inspector)).valid)throw new AppError('login_required','工作 Profile 的有效认证与受保护代次不同；拒绝覆盖');
  await verifyAuthoritativeMaterial(lease,platform,strategy,material,false);
  await restoreAuthentication(strategy,target,material.state);
  assertSessionLease(lease,platform);
  return {mode:'authoritative-replaced',generationId:saved.id};
 });
}
async function verifyAuthoritativeMaterial<S>(lease:SessionLease,platform:string,strategy:AuthenticationStrategy<S>,material:AuthenticationMaterial,needPrincipal:boolean):Promise<string|null>{
 let isolated:S|undefined,opening=true,opened=false,closing=false;
 try{
  isolated=await strategy.openVerification();opening=false;opened=true;
  await restoreAuthentication(strategy,isolated,material.state);
  if(await strategy.probe(isolated)!==true)throw new AppError('login_required','受保护材料未通过隔离正向验证');
  const principal=needPrincipal?await strategy.probePrincipal?.(isolated)??null:null;
  if(needPrincipal&&!principal)throw new AppError('unsupported','当前入口无法可靠观察授权主体');
  if(!authenticationStatesEqual(material.state,(await readAuthenticationMaterial(()=>strategy.capture(isolated!))).state))throw new AppError('internal','隔离验证修改了受保护材料');
  opened=false;closing=true;await strategy.closeVerification(isolated);closing=false;
  assertSessionLease(lease,platform);return principal;
 }catch(error){if(opening||closing)retainSessionLeaseRoot(lease,platform);if(opened)try{await strategy.closeVerification(isolated!);}catch{retainSessionLeaseRoot(lease,platform);throw new AppError('internal','隔离验证器关闭未确认');}throw error;}
}
async function restoreStrategySessionImpl<S>(lease: SessionLease, platform: string, strategy: AuthenticationStrategy<S>, target: S): Promise<string> {
  const state = sessionLeases.get(lease)!;
  const root = genericLeaseRoot(lease, platform);
  const release = accountScopes.get(accountScopeKey(platform, state.account))!.borrow();
  try {
  await assertProfileUsable(root);
  if (!await isV2(root)) throw new AppError("unsupported", "通用认证需要已验证的托管代次");
  const validator = strategyValidator(strategy);
  const profile = await activeProfile(root, validator);
  const generation = await requireManagedGeneration(root, validator);
  if (profile !== path.join(root, "profile-" + generation.id)) throw new AppError("internal", "活动账号代次不一致");
  const proof = authenticationMaterialProof(normalizeAuthenticationMaterial(generation.snapshot));
  await restoreAuthentication(strategy, target, generation.snapshot);
  assertSessionLease(lease, platform);
  return proof;
  } catch (error) { throw safeStrategyError(error); }
  finally { try { await release(); } catch (error) { throw safeStrategyError(error); } }
}
/** Local binding only; a changed active credential revokes the current generation. */
export function strategySessionBinding<S>(lease: SessionLease, platform: string, strategy: AuthenticationStrategy<S>, active?: S): Promise<string> {
  return leaseOperation(lease, platform, () => strategySessionBindingImpl(lease, platform, strategy, active));
}
async function strategySessionBindingImpl<S>(lease: SessionLease, platform: string, strategy: AuthenticationStrategy<S>, active?: S): Promise<string> {
  const state = sessionLeases.get(lease)!;
  const root = genericLeaseRoot(lease, platform);
  const release = accountScopes.get(accountScopeKey(platform, state.account))!.borrow();
  try {
    const binding = await localManagedSessionFingerprint(platform, state.account, root, strategy.inspector,
      active === undefined ? undefined : {storageState: () => strategy.capture(active)});
    assertSessionLease(lease, platform);
    return binding;
  } catch (error) { throw safeStrategyError(error); }
  finally { try { await release(); } catch (error) { throw safeStrategyError(error); } }
}

/** A new isolated profile receives only the exact independently verified snapshot. */
export async function candidateLogin(platform: string, interact: (context: BrowserContext) => Promise<void>, account = currentAccount()): Promise<void> {
  checkLoginControl();
  if (platform !== "bilibili") throw new AppError("unsupported", "平台不支持安全登录");
  const key = accountScopeKey(platform, account);
  await withPlatformLock(platform, () => withAccountScope(platform, () => withAccountContext(account, async () => {
    const root = resolveAccount(platform, account).profileDir;
    const existing = sessions.get(key);
    if (existing) { await existing.context.close(); await existing.released; }
    const release = accountScopes.get(key)!.borrow();
    let context: BrowserContext | undefined;
    let closed = false;
    let closeAttempted = false;
    let published = false;
    let candidateCreated = false;
    let resourceUncertain = false;
    let launchAttempted = false;
    let loginDir: string | undefined;
    let loginIdentity: {dev:number; ino:number} | undefined;
    const cleanLogin = async () => {
      if (!loginDir || !loginIdentity || !closed) return;
      const current = await lstat(loginDir);
      if (!current.isDirectory() || current.isSymbolicLink() || current.dev !== loginIdentity.dev || current.ino !== loginIdentity.ino)
        throw new AppError("internal", "登录临时目录身份改变，拒绝清理");
      await rm(loginDir, {recursive:true});
      loginDir = undefined;
    };
    try {
      loginDir = path.join(root, "login-" + randomBytes(16).toString("hex"));
      await mkdir(loginDir, { mode: 0o700 });
      candidateCreated = true;
      loginIdentity = await lstat(loginDir);
      launchAttempted = true;
      const options={ headless:false, locale:"zh-CN", timezoneId:"Asia/Shanghai", viewport:{width:1280,height:900}, args:[] };
      const fixture=sessionBrowserFactories.getStore();context=fixture?await fixture(loginDir,options):(await openManagedBrowser(loginDir,options,{},10000)).context;
      const owner=managedBrowser(context);if(owner)context.close=()=>owner.close();
      checkLoginControl();
      await interact(context);
      checkLoginControl();
      const snapshot = await captureCandidateSnapshot(context);
      closeAttempted = true;
      await context.close();
      closed = true;
      const generations = path.join(root, "omni-generations");
      await mkdir(generations, { recursive:true, mode:0o700 });
      let positivePrincipal:string|undefined;
      const validator = async (value: Readonly<JsonValue>) => { positivePrincipal=await validateCandidateSnapshot(JSON.stringify(value), () => { resourceUncertain = true; }); return true; };
      const parsedSnapshot = JSON.parse(snapshot);
      const prepared = await prepareGeneration(generations, parsedSnapshot, validator, { protect: true, bindingDomain: bilibiliAuthenticationInspector.bindingDomain });
      await mkdir(path.join(root, "profile-" + prepared.id), { mode:0o700 });
      const pending = path.join(root, "omni-commit-pending");
      const manifest = path.join(generations, "manifest.json");
      const readManifest = async (): Promise<string | null> => {
        try { return await readFile(manifest, "utf8"); }
        catch (cause) { if ((cause as NodeJS.ErrnoException).code === "ENOENT") return null; throw cause; }
      };
      const before = await readManifest();
      let createdPending = false;
      try { await writeFile(pending, "generation-v2", { flag:"wx", mode:0o600 }); createdPending = true; }
      catch (cause) {
        if ((cause as NodeJS.ErrnoException).code !== "EEXIST") throw cause;
        const info = await lstat(pending);
        if (!info.isFile() || info.isSymbolicLink() || await readFile(pending, "utf8") !== "generation-v2") throw new AppError("internal", "提交标记不安全，无法自动恢复", { cause });
      }
      const history = path.join(root, "omni-generation-ever-published");
      let createdHistory = false;
      try { await writeFile(history, "v1", {flag:"wx",mode:0o600}); createdHistory = true; }
      catch (cause) {
        if ((cause as NodeJS.ErrnoException).code !== "EEXIST") throw cause;
        const info = await lstat(history);
        if (!info.isFile() || info.isSymbolicLink() || await readFile(history, "utf8") !== "v1") throw new AppError("internal", "账号代次历史标记无效", {cause});
      }
      try { checkLoginControl(); await publishGeneration(generations, prepared, validator, checkLoginControl); }
      catch (cause) {
        // Do not erase evidence of an earlier publication or ambiguous commit.
        if (createdPending && await readManifest() === before) {
          if (createdHistory) await unlink(history);
          await unlink(pending);
        }
        throw cause;
      }
      const principalDigest = positivePrincipal??extractMaterialPrincipalDigest("bilibili", normalizeAuthenticationMaterial(parsedSnapshot));
      await writePrincipalEpochRecord(root, {
        version: 1,
        principalEpoch: randomBytes(16).toString("hex"),
        materialGeneration: prepared.id,
        principalDigest,
        ...(positivePrincipal?{principalEvidence:'positive-probe-v1' as const}:{}),
        updatedAt: new Date().toISOString(),
      });
      const marker = path.join(root, "omni-generation-managed");
      if (await markerExists(root, "omni-generation-managed")) {
        const info = await lstat(marker);
        if (!info.isFile() || info.isSymbolicLink()) throw new AppError("internal", "账号代次标记无效");
      }
      await writeFile(marker, "v2", { mode:0o600 });
      try { await unlink(path.join(root, "omni-session-revoked")); }
      catch (cause) { if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause; }
      await unlink(pending);
      published = true;
    } catch (error) {
      if (!candidateCreated) throw error;
      const code = error instanceof AppError && ['login_required','unsupported','network_error','rate_limited','risk_control','timeout'].includes(error.code) ? error.code : 'internal';
      const retryAfterMs = error instanceof AppError && code === 'rate_limited' && typeof error.retryAfterMs === 'number' && Number.isFinite(error.retryAfterMs) && error.retryAfterMs >= 0 ? error.retryAfterMs : undefined;
      throw new AppError(code, '登录未完成，隔离候选已保留，可能包含敏感凭据', {retryAfterMs});
    } finally {
      if (context && !closed && !closeAttempted) {
        closeAttempted = true;
        try { await context.close(); closed = true; }
        catch { throw new AppError("internal", "登录浏览器关闭状态不确定，账号锁已保留；隔离候选也已保留，可能含敏感凭据"); }
      }
      // A failed close or rejected launch has uncertain resource ownership: never retry or unlock.
      if (closeAttempted && !closed) throw new AppError("internal", "登录浏览器关闭状态不确定，账号锁已保留；隔离候选也已保留，可能含敏感凭据");
      if (launchAttempted && !context && !closed) throw new AppError("internal", "登录浏览器启动状态不确定，账号锁已保留；隔离候选也已保留，可能含敏感凭据");
      if (resourceUncertain) throw new AppError("internal", "候选认证资源状态不确定，账号锁已保留；隔离候选也已保留，可能含敏感凭据");
      try {
        if (published) {
          try { await cleanLogin(); }
          catch { throw new AppError('internal', '登录已发布，但可能含敏感凭据的隔离候选未能安全清理'); }
        }
      } finally { await release(); }
    }
  }), undefined, undefined, account));
}

/** 登录命令用：关闭现有会话，以有头模式重开，登录完成后进程退出。 */
export async function getHeadedContext(platform: string, account = currentAccount()): Promise<BrowserContext> {
  await closeAll();
  headlessOverride = false;
  return getContext(platform, undefined, account);
}

export async function getPage(platform: string, deadline?: Deadline, account = currentAccount()): Promise<Page> {
  const context = await getContext(platform, deadline, account);
  deadline?.remaining();
  const pages = context.pages().filter((page) => !page.isClosed());
  if (pages[0]) return pages[0];
  const pending = context.newPage();
  try { return await withinDeadline(pending, deadline); }
  catch (error) {
    if (error instanceof AppError && error.code === "timeout") void pending.then(page => page.close()).catch(() => undefined);
    throw error;
  }
}

function armIdleTimer(): void {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    void closeIdleSessions();
  }, config.idleCloseMs);
  idleTimer.unref?.();
}

async function closeIdleSessions(): Promise<void> {
  const now = Date.now();
  for (const [key, session] of [...sessions]) {
    if (activeTasks.has(session.platform) || now - session.lastUsed < config.idleCloseMs) continue;
    await withPlatformLock(session.platform, async () => {
      if (sessions.get(key) !== session || Date.now() - session.lastUsed < config.idleCloseMs) return;
      const closing = (async () => { await session.context.close(); await session.released; })();
      idleClosings.set(key, closing);
      try { await closing; }
      catch (cause) { logger.warn("idle close failed", { platform: session.platform, account: session.account, error: String(cause) }); }
      finally { if (idleClosings.get(key) === closing) idleClosings.delete(key); }
    });
  }
  if (sessions.size > 0) armIdleTimer();
}

/** 导出 Netscape 格式 cookie，供 yt-dlp 等外部工具复用同一登录态。 */
export async function exportCookies(platform: string, file: string, account = currentAccount()): Promise<string> {
  const context = await getContext(platform, undefined, account);
  const cookies = await context.cookies();
  const lines = ["# Netscape HTTP Cookie File", "# generated by omni-fetch", ""];
  for (const cookie of cookies) {
    const domain = cookie.domain;
    const includeSubdomains = domain.startsWith(".") ? "TRUE" : "FALSE";
    const expires = cookie.expires && cookie.expires > 0 ? Math.floor(cookie.expires) : 0;
    lines.push(
      [domain, includeSubdomains, cookie.path, cookie.secure ? "TRUE" : "FALSE", String(expires), cookie.name, cookie.value].join("\t"),
    );
  }
  // Callers must use a private temporary directory and remove it after use.
  // Never overwrite an existing file or follow a pre-existing symlink.
  const handle = await open(file, "wx", 0o600);
  const identity = await handle.stat();
  try {
    await handle.writeFile(lines.join("\n") + "\n", "utf8");
    await handle.close();
  } catch (cause) {
    try { await handle.close(); } catch { /* Preserve original failure. */ }
    try {
      const current = await lstat(file);
      if (!current.isFile() || current.isSymbolicLink() || current.dev !== identity.dev || current.ino !== identity.ino)
        throw new AppError("internal", "cookie 临时文件身份改变，拒绝清理");
      await unlink(file);
    } catch (cleanup) {
      if ((cleanup as NodeJS.ErrnoException).code !== "ENOENT") throw new AppError("internal", "cookie 临时文件清理失败", {cause:cleanup});
    }
    throw cause;
  }
  logger.info("cookies exported", { platform, count: cookies.length });
  return file;
}

export async function closeAll(): Promise<void> {
  if (closingAll) return closingAll;
  const closing = (async () => {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }
    // Drain operations and launches already admitted before closing. A launch may
    // settle after its caller times out; do not leave that late browser alive.
    await Promise.allSettled([...locks.values()]);
    await Promise.allSettled([...launching.values()]);
    if (idleTimer) { clearTimeout(idleTimer); idleTimer = undefined; }
    const results = await Promise.allSettled([...sessions.values()].map(async session => {
      await session.context.close();
      await session.released;
    }));
    const unlockResults = await Promise.allSettled([...pendingUnlocks].map(retry => retry()));
    const failure = [...results, ...unlockResults].find((result): result is PromiseRejectedResult => result.status === "rejected");
    if (failure) throw failure.reason;
  })();
  closingAll = closing;
  try { await closing; } finally { if (closingAll === closing) closingAll = undefined; }
}

/** Unverified callers cannot clear revocation or publish authentication. */
export async function saveStorageState(_platform: string): Promise<string> {
  throw new AppError("internal", "未验证的登录态不能提交");
}
export async function commitVerifiedStorage(_profile: string, _state: unknown): Promise<string> {
  throw new AppError("internal", "未验证的登录态不能提交");
}

async function markerExists(profile: string, name: string): Promise<boolean> {
  try { await lstat(path.join(profile, name)); return true; }
  catch (cause) { if ((cause as NodeJS.ErrnoException).code === "ENOENT") return false; throw cause; }
}

/** Do not open a revoked or interrupted persistent browser profile. */
export async function assertProfileUsable(profile: string): Promise<void> {
  await assertNoPendingCommit(profile);
  if (await markerExists(profile, "omni-session-revoked")) {
    throw new AppError("login_required", "本地账号会话已撤销，无法安全启动原浏览器 profile", { hint: "需要安全的人工重登录恢复；原数据未被更改" });
  }
}

async function assertNoPendingCommit(profile: string): Promise<void> {
  if (await markerExists(profile, "omni-commit-pending"))
    throw new AppError("login_required", "本地登录态提交未完成，不能使用混合代次", { hint: "检查本地状态后重新登录" });
}

export interface PrincipalEpochRecord {
  version: 1;
  principalEpoch: string;
  materialGeneration: string;
  principalDigest: string | null;
  principalEvidence?:'positive-probe-v1';
  updatedAt: string;
}

const EPOCH_FILE = "omni-principal-epoch.json";
const HEX32 = /^[0-9a-f]{32}$/;
const HEX64 = /^[0-9a-f]{64}$/;

export async function readPrincipalEpochRecord(root: string): Promise<PrincipalEpochRecord | null> {
  const file = path.join(root, EPOCH_FILE);
  let info: Awaited<ReturnType<typeof lstat>>;
  try { info = await lstat(file); }
  catch (cause) { if ((cause as NodeJS.ErrnoException).code === "ENOENT") return null; throw cause; }
  if (!info.isFile() || info.isSymbolicLink()) throw new AppError("internal", "主体纪元记录不安全");
  let parsed: unknown;
  try { parsed = JSON.parse(await readFile(file, "utf8")); }
  catch { throw new AppError("internal", "主体纪元记录损坏"); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new AppError("internal", "主体纪元记录无效");
  const r = parsed as Record<string, unknown>;
  if (r.version !== 1 || typeof r.principalEpoch !== "string" || !HEX32.test(r.principalEpoch)
      || typeof r.materialGeneration !== "string" || !HEX32.test(r.materialGeneration)
      || (r.principalDigest !== null && (typeof r.principalDigest !== "string" || !HEX64.test(r.principalDigest)))
      || (r.principalEvidence!==undefined&&r.principalEvidence!=='positive-probe-v1')
      || typeof r.updatedAt !== "string" || Number.isNaN(Date.parse(r.updatedAt))) {
    throw new AppError("internal", "主体纪元记录结构无效");
  }
  return {
    version: 1,
    principalEpoch: r.principalEpoch,
    materialGeneration: r.materialGeneration,
    principalDigest: r.principalDigest as string | null,
    ...(r.principalEvidence==='positive-probe-v1'?{principalEvidence:'positive-probe-v1' as const}:{}),
    updatedAt: r.updatedAt,
  };
}

export async function writePrincipalEpochRecord(root: string, record: PrincipalEpochRecord): Promise<void> {
  await mkdir(root, { recursive: true });
  const file = path.join(root, EPOCH_FILE);
  const temp = path.join(root, `.omni-principal-epoch-${randomBytes(8).toString("hex")}.tmp`);
  try {
    await writeFile(temp, JSON.stringify(record), { encoding: "utf8", flag: "wx", mode: 0o600 });
    await rename(temp, file);
  } catch (cause) {
    await unlink(temp).catch(() => undefined);
    throw new AppError("internal", "无法写入主体纪元记录", { cause });
  }
}

export interface DualLayerRestoreOutcome {
  mode: "warm-reused" | "authoritative-replaced";
  generationId: string;
}

function originsMatchRequired(savedOrigins: unknown, liveOrigins: unknown): boolean {
  if (!Array.isArray(savedOrigins) || !Array.isArray(liveOrigins)) return false;
  const canonicalOrigin = (origin: unknown): string | null => {
    if (!origin || typeof origin !== "object" || Array.isArray(origin)) return null;
    const { indexedDB, localStorage, ...rest } = origin as Record<string, unknown>;
    if (!Array.isArray(localStorage)) return null;
    return JSON.stringify({
      ...rest,
      localStorage: localStorage.map(item => JSON.stringify(item)).sort(),
      ...(Array.isArray(indexedDB) && indexedDB.length > 0 ? { indexedDB } : {}),
    });
  };
  const liveSet = new Set<string>();
  for (const item of liveOrigins) {
    const key = canonicalOrigin(item);
    if (key) liveSet.add(key);
  }
  for (const required of savedOrigins) {
    const key = canonicalOrigin(required);
    if (!key || !liveSet.has(key)) return false;
  }
  return true;
}

/** Dual-layer startup check (F09 R5 / V4-DualLayer): compares the warm Chromium working
 * profile against the authoritative generation snapshot.
 * - Consistent binding + required origins => reuse warm profile without redundant injection.
 * - Missing/expired warm cookies => replacement restore from authoritative generation.
 * - Different principal in warm profile => fail closed (never mix accounts). */
export async function verifyOrRestoreManagedProfile(
  platform: string,
  context: Pick<BrowserContext, "storageState" | "setStorageState">,
  profile: string,
  inspector: AuthenticationBindingInspector = bilibiliAuthenticationInspector,
  verifySnapshot?: (snapshot: Readonly<JsonValue>) => Promise<void>,
): Promise<DualLayerRestoreOutcome> {
  await assertNoPendingCommit(profile);
  if (await markerExists(profile, "omni-session-revoked")) {
    throw new AppError("login_required", "本地账号会话已撤销，拒绝恢复");
  }
  const validator = async (value: Readonly<JsonValue>) => {
    try { return (await inspectAuthenticationMaterial(normalizeAuthenticationMaterial(value), inspector)).valid; }
    catch { return false; }
  };
  await activeProfile(profile, validator);
  const generation = await requireManagedGeneration(profile, validator);
  const authoritative = normalizeAuthenticationMaterial(generation.snapshot);
  const savedBinding = await inspectAuthenticationMaterial(authoritative, inspector);
  if (!savedBinding.valid || !savedBinding.bindingDigest) {
    throw new AppError("internal", "权威代次认证材料无效");
  }
  const epochRecord = await readPrincipalEpochRecord(profile);
  const expectedPrincipal = epochRecord?.principalDigest ?? extractMaterialPrincipalDigest(platform, authoritative);

  let liveMaterial: ReturnType<typeof normalizeAuthenticationMaterial> | undefined;
  try {
    const liveRaw = await context.storageState({ indexedDB: true });
    if (liveRaw && typeof liveRaw === "object" && !Array.isArray(liveRaw)) {
      liveMaterial = normalizeAuthenticationMaterial(liveRaw);
    }
  } catch {
    liveMaterial = undefined;
  }

  if (liveMaterial) {
    const livePrincipal = extractMaterialPrincipalDigest(platform, liveMaterial);
    if (expectedPrincipal && livePrincipal && livePrincipal !== expectedPrincipal) {
      throw new AppError("login_required", "活动工作 profile 主体与已发布代次不符，拒绝混用，请显式重登");
    }
    const liveBinding = await inspectAuthenticationMaterial(liveMaterial, inspector);
    if (liveBinding.valid && liveBinding.bindingDigest === savedBinding.bindingDigest
        && originsMatchRequired(authoritative.state.origins, liveMaterial.state.origins)) {
      return { mode: "warm-reused", generationId: generation.id };
    }
    if (liveBinding.valid && liveBinding.bindingDigest !== savedBinding.bindingDigest) {
      throw new AppError('login_required', '工作 profile 认证材料发生未验证变化；保留权威代次，请显式重新验证');
    }
  }

  // Confirm isolated positive restoration and verifier close BEFORE touching work state.
  if (!verifySnapshot) throw new AppError('unsupported', '缺少隔离恢复验证器，拒绝自动注入工作 profile');
  await verifySnapshot(generation.snapshot);
  const state = generation.snapshot as unknown as Parameters<BrowserContext["setStorageState"]>[0];
  try { await context.setStorageState(state); }
  catch (cause) { throw new AppError("internal", "无法恢复本地登录态", { cause }); }
  let actual: unknown;
  try { actual = await context.storageState({ indexedDB: true }); }
  catch (cause) { throw new AppError("internal", "无法校验恢复后的登录态", { cause }); }
  if (!authenticationStatesEqual(actual, state)) {
    throw new AppError("internal", "恢复后的登录态与已发布代次不一致，拒绝继续使用原会话");
  }
  return { mode: "authoritative-replaced", generationId: generation.id };
}

/** 启动后把保存的登录态注入 context；文件不存在就跳过。 */
export async function restoreStorageState(platform: string, context: BrowserContext, profile = browserProfileDir(platform), onUncertain?: () => void): Promise<boolean> {
  await assertNoPendingCommit(profile);
  if (await markerExists(profile, "omni-session-revoked")) return false;
  if (await isV2(profile)) {
    await verifyOrRestoreManagedProfile(platform, context, profile, bilibiliAuthenticationInspector,
      async snapshot => {await validateCandidateSnapshot(JSON.stringify(snapshot), () => {
        // Unconfirmed isolated transport disposal must protect the same root.
        if (onUncertain) onUncertain();
        else accountScopes.get(accountScopeKey(platform))?.borrow();
      });});
    return true;
  }
  const file = path.join(profile, "storage-state.json");
  let raw: string;
  try { raw = await readFile(file, "utf8"); }
  catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw new AppError("internal", "无法读取本地登录态", { cause });
  }
  let state: { cookies: Parameters<BrowserContext["addCookies"]>[0] };
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || !Array.isArray((parsed as { cookies?: unknown }).cookies)) throw new Error("invalid cookies");
    state = parsed as typeof state;
  } catch (cause) {
    throw new AppError("internal", "本地登录态格式无效", { cause });
  }
  // An explicitly empty saved cookie set is not permission to reuse cookies
  // already present in the persistent profile. Require a fresh login instead.
  if (state.cookies.length === 0) throw new AppError("login_required", "本地登录态为空，请重新登录");
  if (platform === "bilibili") {
    const material = normalizeAuthenticationMaterial({ cookies: state.cookies, origins: [] });
    const evidence = await inspectAuthenticationMaterial(material, bilibiliAuthenticationInspector);
    if (!evidence.valid) throw new AppError("login_required", "本地登录态缺少有效认证，请重新登录");
  }
  try { await context.addCookies(state.cookies); }
  catch (cause) { throw new AppError("internal", "无法恢复本地登录态", { cause }); }
  logger.info("storage state restored", { platform, cookies: state.cookies.length });
  return true;
}

/** Generic managed-generation binding. Caller holds the stable account-root lock throughout.
 * This is local observation only: adapter recovery and an independent platform probe must have
 * verified the exact published snapshot. It does not provide a non-cookie login/restore path. */
export async function localManagedSessionFingerprint(
  platform: string, account: string, profile: string, inspector: AuthenticationBindingInspector,
  activeContext?: { storageState(options: { indexedDB: boolean }): Promise<unknown> },
): Promise<string> {
  if (!platform || !account || !inspector) throw new AppError("invalid_argument", "账号认证检查器缺失");
  await assertNoPendingCommit(profile);
  if (await markerExists(profile, "omni-session-revoked")) throw new AppError("login_required", "本地会话已撤销");
  let managed: boolean;
  try { managed = await isV2(profile); }
  catch {
    if (activeContext) await invalidateListSession(platform, profile);
    throw new AppError("internal", "无法验证已发布账号代次，已拒绝继续使用原会话");
  }
  if (!managed) {
    if (activeContext) {
      await invalidateListSession(platform, profile);
    } else {
      const entries = await readdir(profile, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return [];
        throw error;
      });
      // A lease creates its lock before the first read. Named slots have separate generations.
      if (entries.every(entry => entry.isDirectory() && (entry.name === ".omni-profile-lock" || entry.name === "slots"))) {
        throw new AppError("login_required", "账号尚未发布托管代次，请先登录");
      }
    }
    throw new AppError("unsupported", "通用认证需要已验证的托管代次");
  }
  const validator = async (value: Readonly<JsonValue>) => {
    try { return (await inspectAuthenticationMaterial(normalizeAuthenticationMaterial(value), inspector)).valid; }
    catch { return false; }
  };
  let generation: Awaited<ReturnType<typeof requireManagedGeneration>>;
  let saved: Awaited<ReturnType<typeof inspectAuthenticationMaterial>>;
  try {
    const activeProfilePath = await activeProfile(profile, validator);
    generation = await requireManagedGeneration(profile, validator);
    if (activeProfilePath !== path.join(profile, "profile-" + generation.id)) throw new Error("generation mismatch");
    saved = await inspectAuthenticationMaterial(normalizeAuthenticationMaterial(generation.snapshot), inspector);
    if (!saved.valid || !saved.bindingDigest) throw new Error("invalid saved authentication");
  } catch {
    if (activeContext) await invalidateListSession(platform, profile);
    throw new AppError("internal", "无法验证已发布账号代次，已拒绝继续使用原会话");
  }
  if (activeContext) {
    let live: Awaited<ReturnType<typeof inspectAuthenticationMaterial>>;
    try { live = await inspectAuthenticationMaterial(await readActiveAuthenticationMaterial(activeContext), inspector); }
    catch {
      // A failed local read/inspection is not evidence of logout; nevertheless the
      // old snapshot cannot safely authorize future offline continuation.
      await invalidateListSession(platform, profile);
      throw new AppError("internal", "无法检查活动认证，已拒绝继续使用原会话");
    }
    if (!live.valid || live.bindingDigest !== saved.bindingDigest) {
      await invalidateListSession(platform, profile);
      throw new AppError("login_required", "活动认证与已发布代次不一致");
    }
  }
  return createHash("sha256").update(JSON.stringify({ version: "authentication-binding-v1", platform, account, profile: path.resolve(profile), generation: generation.id, auth: saved.bindingDigest })).digest("hex");
}

/** Local-only cursor binding. Never starts a browser or checks the remote account. */
export async function localSessionFingerprint(platform: string, profile=browserProfileDir(platform), activeContext: (Pick<BrowserContext, "cookies"> & Partial<Pick<BrowserContext, "storageState">>) | undefined = sessions.get(accountScopeKey(platform))?.context, inspectAuthentication?: (cookies: Array<{name:string;value:string;domain:string;path:string;expires?:number}>) => AuthenticationEvidence, bindingInspector?: AuthenticationBindingInspector, account = currentAccount()): Promise<string> {
  if (bindingInspector) {
    if (inspectAuthentication) throw new AppError("invalid_argument", "不能同时指定两种认证检查器");
    if (activeContext && !activeContext.storageState) throw new AppError("internal", "活动会话不支持完整认证材料");
    return localManagedSessionFingerprint(platform, account, profile, bindingInspector, activeContext?.storageState ? { storageState: options => activeContext.storageState!(options) } : undefined);
  }
  await assertNoPendingCommit(profile);
  if (await markerExists(profile, "omni-session-revoked")) throw new AppError("login_required", "本地会话已撤销", { hint: "请人工重新登录" });
  let generation: string;
  let managedV2: boolean;
  try {
    generation = await activeProfile(profile, platform === 'bilibili' ? value => bilibiliSnapshotForRead(value, account) : localSnapshotValid);
    managedV2 = await isV2(profile);
  } catch (error) {
    if (error instanceof ExpiredBilibiliSnapshot) throw error;
    if (activeContext) await invalidateListSession(platform, profile);
    throw new AppError("internal", "无法验证已发布账号代次，已拒绝继续使用原会话");
  }
  if (managedV2) {
    let managed: Awaited<ReturnType<typeof requireManagedGeneration>>;
    try { managed = await requireManagedGeneration(profile, platform === 'bilibili' ? value => bilibiliSnapshotForRead(value, account) : localSnapshotValid); }
    catch (error) {
      if (error instanceof ExpiredBilibiliSnapshot) throw error;
      if (activeContext) await invalidateListSession(platform, profile);
      throw new AppError("internal", "无法验证已发布账号代次，已拒绝继续使用原会话");
    }
    const saved = managed.snapshot as unknown as Awaited<ReturnType<BrowserContext["storageState"]>>;
    const inspect = inspectAuthentication ?? (platform === "bilibili" ? bilibiliAuthentication : undefined);
    if (!inspect) throw new AppError("unsupported", "平台未提供认证材料检查器");
    let cookies: Array<{name:string;value:string;domain:string;path:string;expires?:number}>;
    try { cookies = activeContext ? await activeContext.cookies() : saved.cookies; }
    catch {
      if (activeContext) await invalidateListSession(platform, profile);
      throw new AppError("internal", "无法检查活动认证，已拒绝继续使用原会话");
    }
    const inspector: AuthenticationBindingInspector = inspectAuthentication ? {
      bindingDomain: "legacy.cookie-adapter.v1",
      inspect: material => inspect(material.state.cookies as unknown as Parameters<typeof inspect>[0]),
    } : bilibiliAuthenticationInspector;
    let savedBinding: Awaited<ReturnType<typeof inspectAuthenticationMaterial>>;
    try { savedBinding = await inspectAuthenticationMaterial(normalizeAuthenticationMaterial(saved), inspector); }
    catch {
      if (activeContext) await invalidateListSession(platform, profile);
      throw new AppError("internal", "无法验证已发布账号代次，已拒绝继续使用原会话");
    }
    let liveBinding: Awaited<ReturnType<typeof inspectAuthenticationMaterial>>;
    try {
      liveBinding = activeContext
        ? await inspectAuthenticationMaterial(normalizeAuthenticationMaterial({ cookies, origins: [] }), inspector)
        : savedBinding;
    } catch {
      if (activeContext) await invalidateListSession(platform, profile);
      throw new AppError("internal", "无法检查活动认证，已拒绝继续使用原会话");
    }
    if (!savedBinding.valid || !liveBinding.valid || savedBinding.bindingDigest !== liveBinding.bindingDigest) {
      await invalidateListSession(platform, profile);
      throw new AppError("login_required", "活动认证与已发布代次不一致，请重新登录");
    }
    // Preserve the original V2 fingerprint encoding for already issued cursors.
    const evidence = inspect(cookies);
    return createHash("sha256").update(JSON.stringify({profile:path.resolve(profile),generation:managed.id,auth:evidence.bindingMaterial})).digest("hex");
  }
  return localUnrevokedFingerprint(platform, profile, activeContext, inspectAuthentication, generation === profile ? undefined : path.basename(generation));
}

async function localUnrevokedFingerprint(platform: string, profile: string, activeContext: Pick<BrowserContext, "cookies"> | undefined, inspectAuthentication: ((cookies: Array<{name:string;value:string;domain:string;path:string;expires?:number}>) => AuthenticationEvidence) | undefined, generation: string | undefined): Promise<string> {
  const file=path.join(profile,"storage-state.json");
  let saved:{cookies?:Array<{name:string;value:string;domain:string;path:string;expires?:number}>}, stamp:number;
  try {
    const parsed: unknown = JSON.parse(await readFile(file,"utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || !Array.isArray((parsed as {cookies?:unknown}).cookies)) throw new Error("invalid saved state");
    saved = parsed as typeof saved;
    stamp=(await stat(file)).mtimeMs;
  }
  catch (cause) {
    // A previously observed active browser must not later fall back to an old
    // saved credential after this evidence becomes unreadable.
    if (activeContext && platform === "bilibili" && !inspectAuthentication) await invalidateListSession(platform, profile);
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") throw new AppError("login_required", "本地登录态不存在", {hint:"先使用专用账号执行 login"});
    throw new AppError("internal", "无法验证本地登录态");
  }
  let cookies: Array<{name:string;value:string;domain:string;path:string;expires?:number}>;
  try { cookies=activeContext?await activeContext.cookies():saved.cookies??[]; }
  catch {
    if (platform === "bilibili" && !inspectAuthentication) await invalidateListSession(platform, profile);
    throw new AppError("internal", "无法检查活动认证，已拒绝继续使用原会话");
  }
  if (activeContext && platform === "bilibili" && !inspectAuthentication) {
    let matches = false;
    try {
      const persisted = await inspectAuthenticationMaterial(normalizeAuthenticationMaterial({cookies: saved?.cookies ?? [], origins: []}), bilibiliAuthenticationInspector);
      const live = await inspectAuthenticationMaterial(normalizeAuthenticationMaterial({cookies, origins: []}), bilibiliAuthenticationInspector);
      matches = persisted.valid && live.valid && persisted.bindingDigest === live.bindingDigest;
    } catch {
      await invalidateListSession(platform, profile);
      throw new AppError("internal", "无法检查活动认证，已拒绝继续使用原会话");
    }
    if (!matches) {
      await invalidateListSession(platform, profile);
      throw new AppError("login_required", "活动认证与本地账号会话不一致，请重新登录");
    }
  }
  const inspect = inspectAuthentication ?? (platform === "bilibili" ? bilibiliAuthentication : undefined);
  if (!inspect) throw new AppError("unsupported", "平台未提供认证材料检查器");
  if (!inspectAuthentication && platform === "bilibili") await inspectAuthenticationMaterial(normalizeAuthenticationMaterial({ cookies, origins: [] }), bilibiliAuthenticationInspector);
  const evidence = inspect(cookies);
  if(!evidence.valid) {
    await invalidateListSession(platform,profile);
    throw new AppError("login_required","本地账号会话缺失或已过期",{hint:"请人工重新登录；旧列表游标已撤销"});
  }
  let epoch: string;
  try { epoch = await readFile(path.join(profile, "list-session-epoch"), "utf8"); }
  catch (cause) {
    // A missing epoch is a legacy state; any other failure is not evidence
    // of absence and must not reproduce an older, empty-epoch binding.
    if ((cause as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new AppError("internal", "无法读取本地会话代次", { cause });
    }
    if (generation) throw new AppError("internal", "托管会话代次缺失", { cause });
    epoch = "";
  }
  if (generation && !/^[0-9a-f]{32}$/.test(epoch)) throw new AppError("internal", "托管会话代次无效");
  // Expiry metadata can refresh without changing authentication; bind credential identity, file generation and revocations.
  return createHash("sha256").update(JSON.stringify({profile:path.resolve(profile),stamp,epoch,auth:evidence.bindingMaterial,...(generation ? {generation} : {})})).digest("hex");
}

/** Call only while holding the platform and account lease. A successful live
 * probe must not leave a previously issued cursor bound to another account. */
export async function verifyManagedActiveAuthentication(platform: string, context: BrowserContext, account = currentAccount(),positivePrincipal?:string): Promise<void> {
  const root = resolveAccount(platform, account).profileDir;
  if(platform==='bilibili'&&positivePrincipal&&await isV2(root)){
    await assertProfileUsable(root);const current=await requireManagedGeneration(root,localSnapshotValid),expected=extractMaterialPrincipalDigest(platform,normalizeAuthenticationMaterial(current.snapshot));
    if(expected){const live=extractMaterialPrincipalDigest(platform,await readActiveAuthenticationMaterial(context));if(expected!==positivePrincipal||live!==positivePrincipal)throw new AppError('login_required','原生主体与受保护授权主体不一致；原代次保留');return;}
  }
  await localSessionFingerprint(platform, root, context);
}

/** Trusted adapter-only revocation. The lease already holds both platform and account locks.
 * Serialize with publication in the same lease; never accept a caller-supplied path. */
export function revokeStrategyAccount<S>(lease: SessionLease, platform: string, _strategy: AuthenticationStrategy<S>): Promise<void> {
  return leaseOperation(lease, platform, async () => {
    const root = genericLeaseRoot(lease, platform);
    const state = sessionLeases.get(lease)!;
    // Revocation is a safety action: a failed or expired transaction must not
    // prevent it while the caller still owns a valid account lease.
    assertSessionLease(lease, platform);
    if (state.writing) throw new AppError("internal", "会话认证写事务正在执行");
    state.writing = true;
    let done!: () => void;
    state.writeDone = new Promise<void>(resolve => { done = resolve; });
    try { await invalidateListSession(platform, root); }
    catch (error) { throw safeStrategyError(error); }
    finally { state.writing = false; state.finalizing = false; done(); }
  });
}

export interface SamePrincipalRefreshResult {
  refreshed: boolean;
  generationId: string;
  principalEpoch: string;
  protection?: SnapshotProtectionMode | "legacy-plaintext";
}
export async function discardBilibiliWorkingSession(lease:SessionLease):Promise<void>{
 // Closing an already-admitted resource remains valid during lease draining.
 // This never admits another operation or permits a new authentication write.
 const state=lease&&typeof lease==='object'?sessionLeases.get(lease):undefined;
 if(!state||state.closed||state.platform!=='bilibili')throw new AppError('invalid_argument','会话租约无效、已失效或平台不匹配');
 const session=sessions.get(accountScopeKey('bilibili',state.account));if(!session)return;
 try{await session.context.close();await session.released;}catch{retainSessionLeaseRoot(lease,'bilibili');throw new AppError('internal','B站工作上下文或真实进程退出未确认，根锁保留');}
}

/** Only called after a complete, mapped Bilibili business result. No context is
 * opened for an offline remainder or an operation that never used a browser. */
export async function commitBilibiliSuccessfulRead(lease:SessionLease):Promise<void>{
 const state=sessionLeases.get(lease);assertSessionLease(lease,'bilibili');
 const context=sessions.get(accountScopeKey('bilibili',state!.account))?.context;if(!context||!await isV2(state!.root))return;
 const budget=sessionLeaseDeadline(lease,'bilibili');
 const strategy:AuthenticationStrategy<BrowserContext>={
  inspector:bilibiliAuthenticationInspector,
  refreshNeeded:(saved,live)=>{
   const selected=(m:AuthenticationMaterial)=>({cookies:(m.state.cookies as Array<Record<string,unknown>>).filter(c=>['SESSDATA','DedeUserID'].includes(String(c.name))&&/(^|\.)bilibili\.com$/.test(String(c.domain))),origins:[]});
   return !authenticationStatesEqual(selected(saved),selected(live));
  },
  capture:async c=>(await readActiveAuthenticationMaterial(c)).state,
  restore:(c,m)=>c.setStorageState(m.state as unknown as Parameters<BrowserContext['setStorageState']>[0]),
  openVerification:async()=>(await openManagedBrowser(undefined,{headless:true,timeout:budget?.remaining()??15000},{serviceWorkers:'block'})).context,
  closeVerification:async c=>{const owner=managedBrowser(c);if(!owner)throw Error('missing owner');await owner.close();},
  probe:c=>probeCandidate(c),
  probePrincipal:async c=>{
   const r=await c.request.get('https://api.bilibili.com/x/web-interface/nav',{headers:{referer:'https://www.bilibili.com/'},timeout:Math.min(15000,budget?.remaining()??15000)});
   if(r.status()!==200)throw new AppError(r.status()===429?'rate_limited':'network_error','B站正向主体观察失败');
   const body=await r.json() as {code?:unknown;data?:{isLogin?:unknown;mid?:unknown}};
   if(body.code!==0||body.data?.isLogin!==true||!['string','number'].includes(typeof body.data.mid)||!/^[1-9][0-9]*$/.test(String(body.data.mid)))return null;
   return hashPrincipal('bilibili','bilibili.dedeuserid.v1',String(body.data.mid));
  },
 };
 if(budget)await withLoginControl({timeoutMs:budget.remaining(),deadline:budget,signal:loginSignal()??new AbortController().signal},()=>commitSamePrincipalRefresh(lease,'bilibili',strategy,context));
 else await commitSamePrincipalRefresh(lease,'bilibili',strategy,context);
}

/** On-demand same-principal natural refresh commit (F09 R5 / F03 R9 / V4-Refresh).
 * Call ONLY during an explicit read while holding the account lease, never in the background.
 * Preserves principalEpoch while advancing materialGeneration after passing all four hard gates. */
export function commitSamePrincipalRefresh<S>(
  lease: SessionLease,
  platform: string,
  strategy: AuthenticationStrategy<S>,
  activeSession: S,
  options: { observedPrincipalDigest?: string } = {},
): Promise<SamePrincipalRefreshResult> {
  return leaseOperation(lease, platform, async () => {
    const state = sessionLeases.get(lease)!;
    assertLeaseWritable(lease, platform);
    const root = platform === "bilibili" ? state.root : genericLeaseRoot(lease, platform);
    if (state.writing) {
      state.failed = true;
      throw new AppError("internal", "会话认证写事务正在执行");
    }
    state.writing = true;
    let done!: () => void;
    state.writeDone = new Promise<void>(resolve => { done = resolve; });
    const release = accountScopes.get(accountScopeKey(platform, state.account))!.borrow();
    let retainRoot = false;
    let publicationStarted = false;
    try {
      await assertProfileUsable(root);
      if (!await isV2(root)) throw new AppError("unsupported", "同主体自然续期仅支持托管代次");
      const validator = strategyValidator(strategy);
      const current = await requireManagedGeneration(root, validator);
      const currentMaterial = normalizeAuthenticationMaterial(current.snapshot);
      const existingEpoch = await readPrincipalEpochRecord(root);
      const principalEpoch = existingEpoch?.principalEpoch ?? current.id;

      const captured = await readAuthenticationMaterial(() => strategy.capture(activeSession));
      if (!(strategy.refreshNeeded?.(currentMaterial,captured)??!authenticationStatesEqual(currentMaterial.state, captured.state))) {
        return { refreshed: false, generationId: current.id, principalEpoch, protection: current.protection };
      }
      // Legacy material-derived digests (notably device identifiers) are not
      // positive subject evidence. Establish the original identity independently
      // from the exact protected snapshot, without changing the old generation.
      const expectedPrincipal = existingEpoch?.principalEvidence==='positive-probe-v1'&&existingEpoch.principalDigest?existingEpoch.principalDigest:await verifyAuthoritativeMaterial(lease,platform,strategy,currentMaterial,true);
      if (!expectedPrincipal) {
        throw new AppError("login_required", "缺少既有主体摘要，无法确认同主体自然续期");
      }

      const pending = path.join(root, "omni-commit-pending");
      let newGenId = current.id;
      let newProtection: SnapshotProtectionMode | "legacy-plaintext" = current.protection;
      await verifySamePrincipalRefresh(
        strategy,
        activeSession,
        { platform, expectedPrincipalDigest: expectedPrincipal, observedPrincipalDigest: options.observedPrincipalDigest },
        async (material, verifiedPrincipal) => {
          assertLeaseWritable(lease, platform);
          const generations = path.join(root, "omni-generations");
          await mkdir(generations, { recursive: true, mode: 0o700 });
          const exact = JSON.stringify(material.state);
          const verified = async (value: Readonly<JsonValue>) => JSON.stringify(value) === exact && await validator(value);
          assertLeaseWritable(lease, platform);
          const prepared = await prepareGeneration(generations, material.state, verified, { protect: true, bindingDomain: strategy.inspector.bindingDomain });
          assertLeaseWritable(lease, platform);
          await mkdir(path.join(root, "profile-" + prepared.id), { mode: 0o700 });
          assertLeaseWritable(lease, platform);
          await writeFile(pending, "generation-v2", { flag: "wx", mode: 0o600 });
          assertLeaseWritable(lease, platform);
          await publishGeneration(generations, prepared, verified, () => {
            assertLeasePublicationContinuing(lease, platform);
            publicationStarted = true;
          });
          assertLeasePublicationContinuing(lease, platform);
          // Same-principal refresh keeps principalEpoch unchanged and advances materialGeneration.
          await writePrincipalEpochRecord(root, {
            version: 1,
            principalEpoch,
            materialGeneration: prepared.id,
            principalDigest: verifiedPrincipal,
            principalEvidence:'positive-probe-v1',
            updatedAt: new Date().toISOString(),
          });
          assertLeasePublicationContinuing(lease, platform);
          state.finalizing = true;
          await unlink(pending);
          let deadlineExpired = false;
          try { state.deadline?.remaining(); } catch { deadlineExpired = true; state.failed = true; }
          if (deadlineExpired) {
            try { await writeFile(pending, "generation-v2", { flag: "wx", mode: 0o600 }); } catch { /* retain lock */ }
            retainRoot = true;
            state.lockUncertain = true;
            throw new AppError("internal", "自然续期提交结果不确定，账号锁已保留");
          }
          if (state.failed) {
            try { await writeFile(pending, "generation-v2", { flag: "wx", mode: 0o600 }); }
            catch { retainRoot = true; state.lockUncertain = true; throw new AppError("internal", "自然续期提交结果不确定，账号锁已保留"); }
            throw new AppError("internal", "会话事务已失败，保留提交标记");
          }
          state.committed = true;
          newGenId = prepared.id;
          newProtection = prepared.protection ?? "legacy-plaintext";
        },
        () => retainSessionLeaseRoot(lease, platform),
      );
      return { refreshed: true, generationId: newGenId, principalEpoch, protection: newProtection };
    } catch (error) {
      if (publicationStarted && error instanceof AppError && error.code === "timeout") {
        throw new AppError("internal", "自然续期提交结果不确定，请重新读取账户状态");
      }
      throw error;
    } finally {
      state.writing = false;
      state.finalizing = false;
      done();
      if (!retainRoot) {
        try { await release(); } catch (error) { throw safeStrategyError(error); }
      }
    }
  });
}

/** Principal-epoch binding for F03 R6 Option B cursors: stable across verified
 * same-principal natural refreshes; changes on switch, explicit re-login, or revocation. */
export async function localPrincipalSessionFingerprint(platform: string, account: string, profile: string): Promise<string | undefined> {
  await assertNoPendingCommit(profile);
  if (await markerExists(profile, "omni-session-revoked")) throw new AppError("login_required", "本地会话已撤销");
  if (!await isV2(profile)) return undefined;
  const epoch = await readPrincipalEpochRecord(profile);
  let principalEpoch = epoch?.principalEpoch;
  if (!principalEpoch) {
    const meta = await readGenerationProtection(path.join(profile, "omni-generations"));
    if (!meta) return undefined;
    principalEpoch = meta.id;
  }
  return createHash("sha256")
    .update(JSON.stringify({ version: "principal-epoch-v1", platform, account, profile: path.resolve(profile), principalEpoch }))
    .digest("hex");
}

export function strategyPrincipalSession<S>(lease: SessionLease, platform: string, _strategy: AuthenticationStrategy<S>): Promise<string | undefined> {
  return leaseOperation(lease, platform, async () => {
    const state = sessionLeases.get(lease)!;
    const root = platform === "bilibili" ? state.root : genericLeaseRoot(lease, platform);
    const release = accountScopes.get(accountScopeKey(platform, state.account))!.borrow();
    try {
      const result = await localPrincipalSessionFingerprint(platform, state.account, root);
      assertSessionLease(lease, platform);
      return result;
    } catch (error) { throw safeStrategyError(error); }
    finally { try { await release(); } catch (error) { throw safeStrategyError(error); } }
  });
}

export interface AccountBindingDetail {
  status: "valid" | "missing" | "revoked";
  protection: SnapshotProtectionMode | "legacy-plaintext" | "none";
  protectionNote?: string;
  bindingDomain?: string;
  updatedAt?: string;
  generationId?: string;
  principalEpoch?: string;
  materialGeneration?: string;
}

/** Detailed non-credential binding metadata (includes DPAPI protection & epoch info). */
export function strategyAccountBindingDetail<S>(lease: SessionLease, platform: string, strategy: AuthenticationStrategy<S>): Promise<AccountBindingDetail> {
  return leaseOperation(lease, platform, async () => {
    const root = genericLeaseRoot(lease, platform);
    const state = sessionLeases.get(lease)!;
    if (state.writing) throw new AppError("internal", "会话认证写事务正在执行");
    state.writing = true;
    let done!: () => void;
    state.writeDone = new Promise<void>(resolve => { done = resolve; });
    try {
      await assertNoPendingCommit(root);
      if (await markerExists(root, "omni-session-revoked")) return { status: "revoked" as const, protection: "none" as const };
      if (!await isV2(root)) return { status: "missing" as const, protection: "none" as const };
      const structural = (value: Readonly<JsonValue>) => {
        try { normalizeAuthenticationMaterial(value); return true; } catch { return false; }
      };
      const generation = await requireManagedGeneration(root, structural);
      const info = await lstat(path.join(root, "profile-" + generation.id));
      if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("invalid profile");
      const binding = await inspectAuthenticationMaterial(normalizeAuthenticationMaterial(generation.snapshot), strategy.inspector);
      const epoch = await readPrincipalEpochRecord(root);
      return {
        status: binding.valid ? "valid" as const : "missing" as const,
        protection: generation.protection,
        ...(generation.metadata?.protectionNote ? { protectionNote: generation.metadata.protectionNote } : {}),
        ...(generation.metadata?.bindingDomain ? { bindingDomain: generation.metadata.bindingDomain } : {}),
        ...(generation.metadata?.updatedAt ? { updatedAt: generation.metadata.updatedAt } : {}),
        generationId: generation.id,
        principalEpoch: epoch?.principalEpoch ?? generation.id,
        materialGeneration: epoch?.materialGeneration ?? generation.id,
      };
    } catch (error) { throw safeStrategyError(error); }
    finally { state.writing = false; done(); }
  });
}

/** Historical persisted snapshot only, never a live session or a remote probe. */
export function strategyAccountBindingStatus<S>(lease: SessionLease, platform: string, strategy: AuthenticationStrategy<S>): Promise<{status:"valid"|"missing"|"revoked"}> {
  return leaseOperation(lease, platform, async () => {
    const root = genericLeaseRoot(lease, platform);
    const state = sessionLeases.get(lease)!;
    if (state.writing) throw new AppError("internal", "会话认证写事务正在执行");
    // Reserve the lease until the read completes so publication or revocation
    // cannot overtake a partially observed persisted generation.
    state.writing = true;
    let done!: () => void;
    state.writeDone = new Promise<void>(resolve => { done = resolve; });
    try {
      await assertNoPendingCommit(root);
      if (await markerExists(root, "omni-session-revoked")) return {status:"revoked" as const};
      if (!await isV2(root)) return {status:"missing" as const};
      // Check structural integrity independently of adapter validity: an invalid
      // credential is missing, whereas corrupt generation data is an error.
      const structural = (value: Readonly<JsonValue>) => {
        try { normalizeAuthenticationMaterial(value); return true; } catch { return false; }
      };
      const generation = await requireManagedGeneration(root, structural);
      const info = await lstat(path.join(root, "profile-" + generation.id));
      if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("invalid profile");
      const binding = await inspectAuthenticationMaterial(normalizeAuthenticationMaterial(generation.snapshot), strategy.inspector);
      return {status: binding.valid ? "valid" as const : "missing" as const};
    } catch (error) { throw safeStrategyError(error); }
    finally { state.writing = false; done(); }
  });
}

/** Public local revocation is serialized across processes and does not delete data. */
export async function revokeAccount(platform: string, account = currentAccount()): Promise<void> {
  const root = resolveAccount(platform, account).profileDir;
  const key = accountScopeKey(platform, account);
  await withPlatformLock(platform, () => withAccountScope(platform, async () => {
    const existing = sessions.get(key);
    if (existing) { await existing.context.close(); await existing.released; }
    await invalidateListSession(platform, root);
  }, undefined, undefined, account));
}

/** Historical saved-snapshot status only; never observes the active context or remote account. */
export async function accountBindingStatus(platform: string, account = currentAccount()): Promise<{status:"valid"|"missing"|"revoked"}> {
  if (platform !== "bilibili") throw new AppError("unsupported", "平台未提供认证材料检查器");
  return withPlatformLock(platform, () => withAccountScope(platform, async () => {
    const root = resolveAccount(platform, account).profileDir;
    await assertNoPendingCommit(root);
    if (await markerExists(root, "omni-session-revoked")) return {status:"revoked" as const};
    let cookies: Parameters<typeof bilibiliAuthentication>[0];
    try {
      if (await isV2(root)) {
        const record = await readGeneration(path.join(root, "omni-generations"), value => {
          if (!value || typeof value !== "object" || Array.isArray(value)) return false;
          const state = value as {cookies?:unknown; origins?:unknown};
          return Array.isArray(state.cookies) && Array.isArray(state.origins);
        });
        if (!record) throw new AppError("internal", "托管账号代次缺失");
        const dir = await lstat(path.join(root, "profile-" + record.id));
        if (!dir.isDirectory() || dir.isSymbolicLink()) throw new AppError("internal", "活动 profile 不安全");
        cookies = (record.snapshot as unknown as {cookies: typeof cookies}).cookies;
      } else {
        await activeProfile(root);
        let raw: string;
        try { raw = await readFile(path.join(root, "storage-state.json"), "utf8"); }
        catch (cause) { if ((cause as NodeJS.ErrnoException).code === "ENOENT") return {status:"missing" as const}; throw cause; }
        const parsed: unknown = JSON.parse(raw);
        if (!parsed || typeof parsed !== "object" || !Array.isArray((parsed as {cookies?:unknown}).cookies)) throw new AppError("internal", "本地登录态损坏");
        cookies = (parsed as {cookies:typeof cookies}).cookies;
      }
      return {status:bilibiliAuthentication(cookies).valid ? "valid" as const : "missing" as const};
    } catch (cause) {
      if (cause instanceof AppError) throw cause;
      throw new AppError("internal", "无法读取本地账号状态", {cause});
    }
  }, undefined, undefined, account));
}

/** Detailed non-credential binding metadata for Bilibili without breaking accountBindingStatus shape. */
export async function accountBindingDetail(platform: string, account = currentAccount()): Promise<AccountBindingDetail> {
  if (platform !== "bilibili") throw new AppError("unsupported", "平台未提供认证材料检查器");
  return withPlatformLock(platform, () => withAccountScope(platform, async () => {
    const root = resolveAccount(platform, account).profileDir;
    await assertNoPendingCommit(root);
    if (await markerExists(root, "omni-session-revoked")) return { status: "revoked" as const, protection: "none" as const };
    try {
      if (await isV2(root)) {
        const record = await readGeneration(path.join(root, "omni-generations"), value => {
          if (!value || typeof value !== "object" || Array.isArray(value)) return false;
          const state = value as { cookies?: unknown; origins?: unknown };
          return Array.isArray(state.cookies) && Array.isArray(state.origins);
        });
        if (!record) throw new AppError("internal", "托管账号代次缺失");
        const dir = await lstat(path.join(root, "profile-" + record.id));
        if (!dir.isDirectory() || dir.isSymbolicLink()) throw new AppError("internal", "活动 profile 不安全");
        const cookies = (record.snapshot as unknown as { cookies: Parameters<typeof bilibiliAuthentication>[0] }).cookies;
        const epoch = await readPrincipalEpochRecord(root);
        return {
          status: bilibiliAuthentication(cookies).valid ? "valid" as const : "missing" as const,
          protection: record.protection,
          ...(record.metadata?.protectionNote ? { protectionNote: record.metadata.protectionNote } : {}),
          ...(record.metadata?.bindingDomain ? { bindingDomain: record.metadata.bindingDomain } : {}),
          ...(record.metadata?.updatedAt ? { updatedAt: record.metadata.updatedAt } : {}),
          generationId: record.id,
          principalEpoch: epoch?.principalEpoch ?? record.id,
          materialGeneration: epoch?.materialGeneration ?? record.id,
        };
      }
      await activeProfile(root);
      let raw: string;
      try { raw = await readFile(path.join(root, "storage-state.json"), "utf8"); }
      catch (cause) { if ((cause as NodeJS.ErrnoException).code === "ENOENT") return { status: "missing" as const, protection: "none" as const }; throw cause; }
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || !Array.isArray((parsed as { cookies?: unknown }).cookies)) throw new AppError("internal", "本地登录态损坏");
      const cookies = (parsed as { cookies: Parameters<typeof bilibiliAuthentication>[0] }).cookies;
      return { status: bilibiliAuthentication(cookies).valid ? "valid" as const : "missing" as const, protection: "legacy-plaintext" as const };
    } catch (cause) {
      if (cause instanceof AppError) throw cause;
      throw new AppError("internal", "无法读取本地账号状态", { cause });
    }
  }, undefined, undefined, account));
}

/** Local-only binding, held under the same root lock as revocation/publication. */
export async function accountSessionBinding(platform: string, account = currentAccount()): Promise<string> {
  const root = resolveAccount(platform, account).profileDir;
  return withPlatformLock(platform, () => withAccountScope(platform, () => localSessionFingerprint(platform, root), undefined, undefined, account));
}

/** A locally observed logout/re-login invalidates old cursors without a network read during continuation. */
export async function invalidateListSession(platform:string, dir=browserProfileDir(platform)):Promise<void>{
  await mkdir(dir,{recursive:true});
  // Write revocation first: interruption must never re-enable a saved credential.
  await writeFile(path.join(dir,"omni-session-revoked"), "revoked", { mode: 0o600 });
  await writeFile(path.join(dir,"list-session-epoch"),randomBytes(16).toString("hex"),"utf8");
  // Advance principalEpoch on revocation so Option B cursors also fail closed.
  const existingEpoch = await readPrincipalEpochRecord(dir).catch(() => null);
  if (existingEpoch) {
    await writePrincipalEpochRecord(dir, {
      ...existingEpoch,
      principalEpoch: randomBytes(16).toString("hex"),
      updatedAt: new Date().toISOString(),
    });
  }
}
