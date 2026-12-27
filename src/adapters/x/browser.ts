import {openManagedBrowser,managedBrowser} from '../../core/managed-browser.js';
import { chromium, errors, type Browser, type BrowserContext } from 'playwright';
import { spawn } from 'node:child_process';
import { access, mkdir } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { browserProfileDir, config } from '../../core/config.js';
import { Deadline } from '../../core/deadline.js';
import { AppError } from '../../core/errors.js';
import { assertSessionLease, retainSessionLeaseRoot, type SessionLease } from '../../core/session.js';
import { checkLoginControl, loginDeadline, loginSignal } from '../../core/login-control.js';

export interface XBrowserSession {
  context: BrowserContext;
  browser?: Browser;
  /** Registration must reject capture with login_required when set. */
  candidateCancelled?: boolean;
}
/** The existing F03 runtime is the sole owner of account storage and binding. */
export interface XBrowserRuntime {
  workingProfile?(lease:SessionLease):Promise<string>;
  restoreWorking?(lease:SessionLease,session:XBrowserSession):Promise<unknown>;
  restore(lease: SessionLease, session: XBrowserSession): Promise<unknown>;
  adoptActiveSession(lease: SessionLease, session: XBrowserSession): Promise<unknown>;
  releaseActiveSession(lease: SessionLease, session: XBrowserSession): Promise<unknown>;
}
interface Dependencies {
  launchChromium: typeof chromium.launch;
  launchPersistentContext: typeof chromium.launchPersistentContext;
  nativeChrome(candidate: string, timeoutMs: number): Promise<'closed' | 'cancelled'>;
  spawnNative: typeof spawn;
  accessChrome: typeof access;
  scheduleNativeTimeout: typeof setTimeout;
  cancelNativeTimeout: typeof clearTimeout;
  mkdir: typeof mkdir;
  notify(text: string): void;
  assertLease: typeof assertSessionLease;
  retainRoot: typeof retainSessionLeaseRoot;
  closeTimeoutMs: number;
}

/** Ordinary Windows Chrome: no automation, debugging, stealth or imported profile.
 * 'closed' means only that the observed launcher exited with code 0, NOT that every
 * descendant process exited. Reopening the candidate adds profile availability
 * evidence, not a proof of complete process-tree cleanup. */
async function nativeChrome(candidate: string, timeoutMs: number, native: Pick<Dependencies, 'spawnNative' | 'accessChrome' | 'scheduleNativeTimeout' | 'cancelNativeTimeout'>): Promise<'closed' | 'cancelled'> {
  checkLoginControl();
  timeoutMs = Math.min(timeoutMs, loginDeadline()?.remaining() ?? timeoutMs);
  if (process.platform !== 'win32') throw new AppError('unsupported', 'X 人工登录仅支持 Windows 正式 Chrome');
  const candidates = [process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA]
    .filter((p): p is string => !!p).map(p => path.join(p, 'Google', 'Chrome', 'Application', 'chrome.exe'));
  let executable: string | undefined;
  for (const p of candidates) { try { await native.accessChrome(p); executable = p; break; } catch { /* next official install location */ } }
  if (!executable) throw new AppError('unsupported', '未找到 Windows 正式 Chrome；不会自动安装或切换浏览器');
  return new Promise((resolve, reject) => {
    const abortSignal = loginSignal();
    const child = native.spawnNative(executable, [
      '--user-data-dir=' + candidate, '--new-window', 'https://x.com/i/flow/login',
    ], { stdio: 'ignore', windowsHide: false });
    const cancelled = () => {
      native.cancelNativeTimeout(timer); abortSignal?.removeEventListener('abort', cancelled); child.unref();
      reject(new AppError('internal', '人工登录已取消，但正式 Chrome 退出未确认；账号锁保留，请本人关闭专用窗口'));
    };
    const timer = native.scheduleNativeTimeout(() => {
      abortSignal?.removeEventListener('abort', cancelled);
      // Do not claim killing the launcher proves that every Chrome process closed.
      child.unref();
      reject(new AppError('timeout', '等待人工关闭 Chrome 超时，关闭状态不确定；账号锁将保留'));
    }, timeoutMs);
    abortSignal?.addEventListener('abort', cancelled, { once: true });
    if (abortSignal?.aborted) cancelled();
    child.once('error', () => { abortSignal?.removeEventListener('abort', cancelled); native.cancelNativeTimeout(timer); reject(new AppError('unsupported', '无法启动 Windows 正式 Chrome')); });
    child.once('exit', (code, signal) => {
      abortSignal?.removeEventListener('abort', cancelled);
      native.cancelNativeTimeout(timer);
      if (signal || code === null) reject(new AppError('internal', 'Chrome 退出状态不确定'));
      else if (code === 0) resolve('closed');
      else reject(new AppError('internal', 'Chrome 异常退出，关闭状态不确定'));
    });
  });
}

/** Private nominal evidence that our race won while the callback may still run.
 * An operation's own settled AppError('timeout') is deliberately not this class. */
class PendingBrowserOperation extends AppError {
  constructor() { super('timeout', 'X 浏览器操作超时，底层操作仍未确认结束'); }
}

/** Code-only trusted injection seam; never expose these dependencies as user parameters. */
export function createXBrowserDriver(runtimeGetter: () => XBrowserRuntime, dependencies: Partial<Dependencies> = {}) {
  const deps: Dependencies = {
    launchChromium: options => chromium.launch(options),
    launchPersistentContext: (directory, options) => chromium.launchPersistentContext(directory, options),
    nativeChrome: (candidate, timeoutMs) => nativeChrome(candidate, timeoutMs, deps),
    spawnNative: spawn, accessChrome: access, scheduleNativeTimeout: setTimeout, cancelNativeTimeout: clearTimeout, mkdir, notify: text => { process.stderr.write(text); },
    assertLease: assertSessionLease, retainRoot: retainSessionLeaseRoot, closeTimeoutMs: 10_000,
    ...dependencies,
  };
  let active: XBrowserSession | undefined;
  let operating = false;
  const closings = new WeakMap<XBrowserSession, Promise<void>>();
  const bounded = async <T>(operation: Promise<T>, ms: number): Promise<T> => {
    let timer: NodeJS.Timeout | undefined;
    try { return await Promise.race([operation, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new PendingBrowserOperation()), ms);
    })]); } finally { if (timer) clearTimeout(timer); }
  };
  const browserClosings = new WeakMap<Browser, Promise<void>>();
  const closeBrowser = (browser: Browser): Promise<void> => {
    const previous = browserClosings.get(browser);
    if (previous) return previous;
    const closing = bounded(Promise.resolve().then(() => browser.close()), deps.closeTimeoutMs);
    browserClosings.set(browser, closing);
    return closing;
  };
  const close = (session: XBrowserSession): Promise<void> => {
    const previous = closings.get(session);
    if (previous) return previous;
    const closing = (async () => {
      // Browser closure owns all fresh contexts. A persistent candidate has no Browser.
      try { await (managedBrowser(session.context) ? managedBrowser(session.context)!.close() : session.browser ? closeBrowser(session.browser) : bounded(session.context.close(), deps.closeTimeoutMs)); }
      catch { throw new AppError('internal', 'X 浏览器关闭状态不确定'); }
      if (active === session) active = undefined;
    })();
    closings.set(session, closing);
    return closing;
  };
  const fresh = async (deadline?: Deadline): Promise<XBrowserSession> => {
    if(!dependencies.launchChromium)return openManagedBrowser(undefined,{channel:'chrome',headless:true,timeout:deadline?.remaining()??30000},{serviceWorkers:'block'},deps.closeTimeoutMs);
    let browser: Browser;
    const launchMs = deadline?.remaining() ?? 30_000;
    const opening = Promise.resolve().then(() => {
      deadline?.remaining();
      return deps.launchChromium({ channel: 'chrome', headless: true, timeout: launchMs });
    });
    try { browser = await bounded(opening, launchMs); }
    catch (error) {
      // A delayed launcher may hand ownership back after the budget. Close it once
      // when it settles; the enclosing lease has already conservatively retained
      // its root. This is bounded best effort, not a promise of hard cancellation.
      void opening.then(lateBrowser => closeBrowser(lateBrowser)).catch(() => {});
      if (error instanceof PendingBrowserOperation) throw error;
      if (error instanceof errors.TimeoutError || error instanceof AppError && error.code === 'timeout') throw new AppError('timeout', '正式 Chrome 启动超时，关闭状态需确认');
      throw new AppError('unsupported', '无法启动正式 Chrome channel chrome；不会自动安装或回退其他浏览器');
    }
    let context: BrowserContext;
    try {
      const contextMs = deadline?.remaining() ?? 30_000;
      context = await bounded(browser.newContext({ serviceWorkers: 'block' }), contextMs);
    }
    catch (error) {
      try { await closeBrowser(browser); }
      catch { throw new AppError('internal', 'X 浏览器关闭状态不确定'); }
      if (error instanceof PendingBrowserOperation) throw error;
      throw new AppError(error instanceof AppError ? error.code : 'internal', '无法创建 X 隔离浏览器上下文');
    }
    const session = { browser, context };
    try { deadline?.remaining(); } catch (error) { await close(session); throw error; }
    return session;
  };
  return {
    openVerification: () => fresh(loginDeadline()),
    closeVerification: close,
    activeSession: () => active,
    closeActiveSession: close,
    closeCandidate: close,
    async interactiveLogin(): Promise<XBrowserSession> {
      try {
        const candidate = path.join(browserProfileDir('x'), 'candidate-' + randomUUID());
        await deps.mkdir(candidate, { recursive: false });
        deps.notify('请在独立 Chrome 窗口使用专用账号手动登录，完成或取消后关闭该窗口。不会使用主账号。\n');
        const result = await bounded(deps.nativeChrome(candidate, config.loginWaitMs), config.loginWaitMs);
        if (result === 'cancelled') return { ...await fresh(), candidateCancelled: true };
        // Launcher exit 0 alone does not establish descendant-process closure.
        // Reopen the same isolated candidate; never silently switch profiles.
        try {
          if(!dependencies.launchPersistentContext)return openManagedBrowser(candidate,{channel:'chrome',headless:true,timeout:30000},{serviceWorkers:'block'},deps.closeTimeoutMs);
          const context = await deps.launchPersistentContext(candidate, { channel: 'chrome', headless: true, timeout: 30_000 });
          return { context };
        } catch { throw new AppError('unsupported', '无法重新打开候选正式 Chrome，关闭状态需确认；不会切换 profile'); }
      } catch (error) {
        throw new AppError(error instanceof AppError ? error.code : 'internal', 'X 人工登录未完成；关闭状态不确定时保留账号锁');
      }
    },
    async withLease<T>(lease: SessionLease, deadline: Deadline | undefined, task: (session: XBrowserSession) => Promise<T>): Promise<T> {
      deps.assertLease(lease, 'x');
      deadline?.remaining();
      if (active || operating) throw new AppError('internal', 'X 已有未释放活动会话或正在启动');
      const runtime = runtimeGetter();
      operating = true;
      let session: XBrowserSession | undefined;
      let adopted = false;
      let taskSettlement: Promise<void> | undefined;
      let cleanupHandled = false;
      try {
        session = runtime.workingProfile&&!dependencies.launchChromium ? await openManagedBrowser(await runtime.workingProfile(lease),{channel:'chrome',headless:true,timeout:deadline?.remaining()??30000},{serviceWorkers:'block'},deps.closeTimeoutMs) : await fresh(deadline);
        const stage = async <V>(operation: () => Promise<V>): Promise<V> => {
          deadline?.remaining();
          const result = deadline ? await bounded(operation(), deadline.remaining()) : await operation();
          deadline?.remaining();
          return result;
        };
        await stage(() => runtime.restoreWorking&&!dependencies.launchChromium ? runtime.restoreWorking(lease, session!) : runtime.restore(lease, session!));
        active = session;
        await stage(async () => {
          await runtime.adoptActiveSession(lease, session!);
          // Record settled adoption before the post-stage deadline check: it must
          // still be released even when that check discovers an exhausted budget.
          adopted = true;
        });
        return await stage(() => {
          const operation = Promise.resolve().then(() => task(session!));
          // Observe actual completion, including rejection and asynchronous finally.
          // Resource closure alone must never stand in for this evidence.
          taskSettlement = operation.then(() => {}, () => {});
          return operation;
        });
      } catch (error) {
        if (error instanceof PendingBrowserOperation && adopted && session && taskSettlement) {
          // Only TASK may finish its cancellation/finally after the read budget.
          // One bounded cleanup allowance covers release, confirmed resource close,
          // and the ORIGINAL task's actual settlement; it grants no new read work.
          // Do not retain first and later attempt to undo retention.
          cleanupHandled = true;
          const cleanup = new Deadline(deps.closeTimeoutMs);
          try {
            const releaseMs = cleanup.remaining();
            await bounded(runtime.releaseActiveSession(lease, session), releaseMs);
            const closeMs = cleanup.remaining();
            await bounded(close(session), closeMs);
            const settlementMs = cleanup.remaining();
            await bounded(taskSettlement, settlementMs);
            cleanup.remaining();
          } catch {
            // Initiate idempotent closure even if release consumed the allowance.
            // If no budget remains, the unresolved close remains explicit uncertainty;
            // observe it without claiming cancellation or waiting a second allowance.
            const closing = close(session);
            void closing.catch(() => {});
            try { await bounded(closing, cleanup.remaining()); } catch { /* retain below */ }
            deps.retainRoot(lease, 'x');
            throw new AppError('internal', 'X 会话关闭或任务结束未确认，账号锁已保留');
          }
          throw new AppError('timeout', 'X 调用超时，任务已结束且浏览器已确认关闭');
        }
        // Only our nominal race marker proves a callback may still be pending.
        // A settled task's own timeout (or post-settlement deadline check) can
        // drain normally once release and resource closure are confirmed below.
        if (!session || error instanceof PendingBrowserOperation) deps.retainRoot(lease, 'x');
        if (error instanceof PendingBrowserOperation) throw new AppError('internal', 'X 浏览器底层操作结束状态不确定，账号锁已保留');
        if (error instanceof AppError) {
          const wait = error.code === 'rate_limited' ? { retryAfterMs: error.retryAfterMs, retryAt: error.retryAt } : {};
          throw new AppError(error.code, 'X 浏览器会话操作失败', wait);
        }
        throw new AppError('internal', 'X 浏览器会话操作失败');
      } finally {
        try {
          if (session && !cleanupHandled) {
            let authenticationLost = false;
            try {
              if (adopted) {
                try { await bounded(runtime.releaseActiveSession(lease, session), deps.closeTimeoutMs); }
                catch (error) {
                  await close(session);
                  // A settled authentication-loss rejection is distinct from resource
                  // uncertainty: F03 already revoked the binding. Only after confirmed
                  // close may it drain normally. Timeout/pending/unknown errors remain
                  // conservative, even if they later settle as login_required.
                  if (error instanceof AppError && error.code === 'login_required') authenticationLost = true;
                  else throw error;
                }
              } else await close(session);
            } catch {
              deps.retainRoot(lease, 'x');
              throw new AppError('internal', 'X 会话释放未确认，账号锁已保留');
            }
            if (authenticationLost) throw new AppError('login_required', 'X 认证已失效，请人工重新登录');
          }
        } finally { operating = false; }
      }
    },
  };
}
export type XBrowserDriver = ReturnType<typeof createXBrowserDriver>;
