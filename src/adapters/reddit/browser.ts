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

export interface RedditBrowserSession {
  context: BrowserContext;
  browser?: Browser;
  /** Registration must reject capture with login_required when set. */
  candidateCancelled?: boolean;
}

/** The existing F03 runtime is the sole owner of account storage and binding. */
export interface RedditBrowserRuntime {
  workingProfile?(lease:SessionLease):Promise<string>;
  restoreWorking?(lease:SessionLease,session:RedditBrowserSession):Promise<unknown>;
  restore(lease: SessionLease, session: RedditBrowserSession): Promise<unknown>;
  adoptActiveSession(lease: SessionLease, session: RedditBrowserSession): Promise<unknown>;
  releaseActiveSession(lease: SessionLease, session: RedditBrowserSession): Promise<unknown>;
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
  headless(): boolean;
  proxy(): { server: string } | undefined;
}

export function redditProxyOption(env: NodeJS.ProcessEnv = process.env): { server: string } | undefined {
  const raw = env.HTTPS_PROXY ?? env.https_proxy ?? env.HTTP_PROXY ?? env.http_proxy;
  if (!raw) return undefined;
  let url: URL;
  try { url = new URL(raw); } catch { throw new AppError('invalid_argument', 'HTTPS_PROXY/HTTP_PROXY 不是合法 URL'); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new AppError('invalid_argument', 'Reddit 浏览器只接受 http/https 代理');
  return { server: raw };
}

/** Ordinary Windows Chrome: no automation, debugging, stealth or imported profile. */
async function nativeChrome(
  candidate: string,
  timeoutMs: number,
  native: Pick<Dependencies, 'spawnNative' | 'accessChrome' | 'scheduleNativeTimeout' | 'cancelNativeTimeout'>,
): Promise<'closed' | 'cancelled'> {
  checkLoginControl();
  timeoutMs = Math.min(timeoutMs, loginDeadline()?.remaining() ?? timeoutMs);
  if (process.platform !== 'win32') throw new AppError('unsupported', 'Reddit 人工登录仅支持 Windows 正式 Chrome');
  const candidates = [process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA]
    .filter((p): p is string => !!p)
    .map(p => path.join(p, 'Google', 'Chrome', 'Application', 'chrome.exe'));
  let executable: string | undefined;
  for (const p of candidates) {
    try { await native.accessChrome(p); executable = p; break; } catch { /* next official install location */ }
  }
  if (!executable) throw new AppError('unsupported', '未找到 Windows 正式 Chrome；不会自动安装或切换浏览器');
  return new Promise((resolve, reject) => {
    const abortSignal = loginSignal();
    const child = native.spawnNative(executable, [
      '--user-data-dir=' + candidate,
      '--new-window',
      'https://www.reddit.com/login/',
    ], { stdio: 'ignore', windowsHide: false });
    const cancelled = () => {
      native.cancelNativeTimeout(timer); abortSignal?.removeEventListener('abort', cancelled); child.unref();
      reject(new AppError('internal', '人工登录已取消，但正式 Chrome 退出未确认；账号锁保留，请本人关闭专用窗口'));
    };
    const timer = native.scheduleNativeTimeout(() => {
      abortSignal?.removeEventListener('abort', cancelled);
      child.unref();
      reject(new AppError('timeout', '等待人工关闭 Chrome 超时，关闭状态不确定；账号锁将保留'));
    }, timeoutMs);
    abortSignal?.addEventListener('abort', cancelled, { once: true });
    if (abortSignal?.aborted) cancelled();
    child.once('error', () => {
      abortSignal?.removeEventListener('abort', cancelled);
      native.cancelNativeTimeout(timer);
      reject(new AppError('unsupported', '无法启动 Windows 正式 Chrome'));
    });
    child.once('exit', (code, signal) => {
      abortSignal?.removeEventListener('abort', cancelled);
      native.cancelNativeTimeout(timer);
      if (signal || code === null) reject(new AppError('internal', 'Chrome 退出状态不确定'));
      else if (code === 0) resolve('closed');
      else reject(new AppError('internal', 'Chrome 异常退出，关闭状态不确定'));
    });
  });
}

class PendingBrowserOperation extends AppError {
  constructor() { super('timeout', 'Reddit 浏览器操作超时，底层操作仍未确认结束'); }
}

/** Code-only trusted injection seam; never expose these dependencies as user parameters. */
export function createRedditBrowserDriver(
  runtimeGetter: () => RedditBrowserRuntime,
  dependencies: Partial<Dependencies> = {},
) {
  const deps: Dependencies = {
    launchChromium: options => chromium.launch(options),
    launchPersistentContext: (directory, options) => chromium.launchPersistentContext(directory, options),
    nativeChrome: (candidate, timeoutMs) => nativeChrome(candidate, timeoutMs, deps),
    spawnNative: spawn,
    accessChrome: access,
    scheduleNativeTimeout: setTimeout,
    cancelNativeTimeout: clearTimeout,
    mkdir,
    notify: text => { process.stderr.write(text); },
    assertLease: assertSessionLease,
    retainRoot: retainSessionLeaseRoot,
    closeTimeoutMs: 10_000,
    // Verified 2026-11-22: headless Chrome receives Reddit's network-security
    // block page even with valid cookies; headed formal Chrome passes cleanly.
    headless: () => process.env.OMNI_REDDIT_HEADLESS === '1',
    proxy: () => redditProxyOption(),
    ...dependencies,
  };
  let active: RedditBrowserSession | undefined;
  let operating = false;
  const closings = new WeakMap<RedditBrowserSession, Promise<void>>();
  const bounded = async <T>(operation: Promise<T>, ms: number): Promise<T> => {
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        operation,
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new PendingBrowserOperation()), ms); }),
      ]);
    } finally { if (timer) clearTimeout(timer); }
  };
  const browserClosings = new WeakMap<Browser, Promise<void>>();
  const closeBrowser = (browser: Browser): Promise<void> => {
    const previous = browserClosings.get(browser);
    if (previous) return previous;
    const closing = bounded(Promise.resolve().then(() => browser.close()), deps.closeTimeoutMs);
    browserClosings.set(browser, closing);
    return closing;
  };
  const close = (session: RedditBrowserSession): Promise<void> => {
    const previous = closings.get(session);
    if (previous) return previous;
    const closing = (async () => {
      try {
        await (managedBrowser(session.context) ? managedBrowser(session.context)!.close() : session.browser ? closeBrowser(session.browser) : bounded(session.context.close(), deps.closeTimeoutMs));
      } catch {
        throw new AppError('internal', 'Reddit 浏览器关闭状态不确定');
      }
      if (active === session) active = undefined;
    })();
    closings.set(session, closing);
    return closing;
  };
  const fresh = async (deadline?: Deadline): Promise<RedditBrowserSession> => {
    if(!dependencies.launchChromium)return openManagedBrowser(undefined,{channel:'chrome',headless:deps.headless(),timeout:deadline?.remaining()??30000,...(deps.proxy()?{proxy:deps.proxy()}:{}),args:['--disable-quic']},{serviceWorkers:'block',locale:'en-US',viewport:{width:1280,height:900}},deps.closeTimeoutMs);
    let browser: Browser;
    const launchMs = deadline?.remaining() ?? 30_000;
    const proxy = deps.proxy();
    const opening = Promise.resolve().then(() => {
      deadline?.remaining();
      return deps.launchChromium({
        channel: 'chrome',
        headless: deps.headless(),
        timeout: launchMs,
        ...(proxy ? { proxy } : {}),
        args: ['--disable-quic'],
      });
    });
    try { browser = await bounded(opening, launchMs); }
    catch (error) {
      void opening.then(lateBrowser => closeBrowser(lateBrowser)).catch(() => {});
      if (error instanceof PendingBrowserOperation) throw error;
      if (error instanceof errors.TimeoutError || (error instanceof AppError && error.code === 'timeout')) {
        throw new AppError('timeout', '正式 Chrome 启动超时，关闭状态需确认');
      }
      throw new AppError('unsupported', '无法启动正式 Chrome channel chrome；不会自动安装或回退其他浏览器');
    }
    let context: BrowserContext;
    try {
      const contextMs = deadline?.remaining() ?? 30_000;
      context = await bounded(browser.newContext({
        serviceWorkers: 'block',
        viewport: { width: 1280, height: 900 },
        locale: 'en-US',
      }), contextMs);
    } catch (error) {
      try { await closeBrowser(browser); }
      catch { throw new AppError('internal', 'Reddit 浏览器关闭状态不确定'); }
      if (error instanceof PendingBrowserOperation) throw error;
      throw new AppError(error instanceof AppError ? error.code : 'internal', '无法创建 Reddit 隔离浏览器上下文');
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
    async interactiveLogin(): Promise<RedditBrowserSession> {
      try {
        const root = browserProfileDir('reddit');
        await deps.mkdir(root, { recursive: true });
        const candidate = path.join(root, 'candidate-' + randomUUID());
        await deps.mkdir(candidate, { recursive: false });
        deps.notify('请在独立 Chrome 窗口使用专用 Reddit 账号手动登录，完成或取消后关闭该窗口。不会使用日常浏览器 profile。\n');
        const result = await bounded(deps.nativeChrome(candidate, config.loginWaitMs), config.loginWaitMs);
        if (result === 'cancelled') return { ...await fresh(), candidateCancelled: true };
        const proxy = deps.proxy();
        try {
          if(!dependencies.launchPersistentContext)return openManagedBrowser(candidate,{channel:'chrome',headless:true,timeout:30000,...(proxy?{proxy}:{}),args:['--disable-quic']},{serviceWorkers:'block',locale:'en-US',viewport:{width:1280,height:900}},deps.closeTimeoutMs);
          const context = await deps.launchPersistentContext(candidate, {
            channel: 'chrome',
            headless: true,
            timeout: 30_000,
            ...(proxy ? { proxy } : {}),
            args: ['--disable-quic'],
          });
          return { context };
        } catch {
          throw new AppError('unsupported', '无法重新打开候选正式 Chrome，关闭状态需确认；不会切换 profile');
        }
      } catch (error) {
        throw new AppError(error instanceof AppError ? error.code : 'internal', 'Reddit 人工登录未完成；关闭状态不确定时保留账号锁');
      }
    },
    async withLease<T>(
      lease: SessionLease,
      deadline: Deadline | undefined,
      task: (session: RedditBrowserSession) => Promise<T>,
    ): Promise<T> {
      deps.assertLease(lease, 'reddit');
      deadline?.remaining();
      if (active || operating) throw new AppError('internal', 'Reddit 已有未释放活动会话或正在启动');
      const runtime = runtimeGetter();
      operating = true;
      let session: RedditBrowserSession | undefined;
      let adopted = false;
      let taskSettlement: Promise<void> | undefined;
      let cleanupHandled = false;
      try {
        session = runtime.workingProfile&&!dependencies.launchChromium ? await openManagedBrowser(await runtime.workingProfile(lease),{channel:'chrome',headless:deps.headless(),timeout:deadline?.remaining()??30000,...(deps.proxy()?{proxy:deps.proxy()}:{}),args:['--disable-quic']},{serviceWorkers:'block',locale:'en-US',viewport:{width:1280,height:900}},deps.closeTimeoutMs) : await fresh(deadline);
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
          adopted = true;
        });
        return await stage(() => {
          const operation = Promise.resolve().then(() => task(session!));
          taskSettlement = operation.then(() => {}, () => {});
          return operation;
        });
      } catch (error) {
        if (error instanceof PendingBrowserOperation && adopted && session && taskSettlement) {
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
            const closing = close(session);
            void closing.catch(() => {});
            try { await bounded(closing, cleanup.remaining()); } catch { /* retain below */ }
            deps.retainRoot(lease, 'reddit');
            throw new AppError('internal', 'Reddit 会话关闭或任务结束未确认，账号锁已保留');
          }
          throw new AppError('timeout', 'Reddit 调用超时，任务已结束且浏览器已确认关闭');
        }
        if (!session || error instanceof PendingBrowserOperation) deps.retainRoot(lease, 'reddit');
        if (error instanceof PendingBrowserOperation) throw new AppError('internal', 'Reddit 浏览器底层操作结束状态不确定，账号锁已保留');
        if (error instanceof AppError) throw error;
        throw new AppError('internal', 'Reddit 浏览器会话操作失败');
      } finally {
        try {
          if (session && !cleanupHandled) {
            let authenticationLost = false;
            try {
              if (adopted) {
                try { await bounded(runtime.releaseActiveSession(lease, session), deps.closeTimeoutMs); }
                catch (error) {
                  await close(session);
                  if (error instanceof AppError && error.code === 'login_required') authenticationLost = true;
                  else throw error;
                }
              } else {
                await close(session);
              }
            } catch {
              deps.retainRoot(lease, 'reddit');
              throw new AppError('internal', 'Reddit 会话释放未确认，账号锁已保留');
            }
            if (authenticationLost) throw new AppError('login_required', 'Reddit 认证已失效，请人工重新登录');
          }
        } finally { operating = false; }
      }
    },
  };
}

export type RedditBrowserDriver = ReturnType<typeof createRedditBrowserDriver>;
