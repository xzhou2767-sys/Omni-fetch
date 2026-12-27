import {loginDeadline} from '../../core/login-control.js';
import {openManagedBrowser,managedBrowser} from '../../core/managed-browser.js';
/** F07A headless F03-owned driver. Lifecycle derived from the delivered F04 driver; platform-private registration and profile only. */
import { chromium, errors, type Browser, type BrowserContext } from 'playwright';
import { browserProfileDir } from '../../core/config.js';
import { Deadline } from '../../core/deadline.js';
import { AppError } from '../../core/errors.js';
import { assertSessionLease, retainSessionLeaseRoot, type SessionLease } from '../../core/session.js';

export interface XhsBrowserSession {
  context: BrowserContext;
  browser?: Browser;
  /** Registration must reject capture with login_required when set. */
  candidateCancelled?: boolean;
  /** Actual authentication operations, not timeout races; drained before release. */
  pendingAuthentication?: Set<Promise<unknown>>;
  pendingReads?: Set<Promise<unknown>>;
  authenticationUncertain?: boolean;
}
/** The existing F03 runtime is the sole owner of account storage and binding. */
export interface XhsBrowserRuntime {
  workingProfile?(lease:SessionLease):Promise<string>;
  restoreWorking?(lease:SessionLease,session:XhsBrowserSession):Promise<unknown>;
  restore(lease: SessionLease, session: XhsBrowserSession): Promise<unknown>;
  adoptActiveSession(lease: SessionLease, session: XhsBrowserSession): Promise<unknown>;
  releaseActiveSession(lease: SessionLease, session: XhsBrowserSession): Promise<unknown>;
}
interface Dependencies {
  launchChromium: typeof chromium.launch;
  launchPersistentContext: typeof chromium.launchPersistentContext;
  assertLease: typeof assertSessionLease;
  retainRoot: typeof retainSessionLeaseRoot;
  closeTimeoutMs: number;
}

/** Private nominal evidence that our race won while the callback may still run.
 * An operation's own settled AppError('timeout') is deliberately not this class. */
class PendingBrowserOperation extends AppError {
  constructor() { super('timeout', '小红书 浏览器操作超时，底层操作仍未确认结束'); }
}

/** Code-only trusted injection seam; never expose these dependencies as user parameters. */
export function createXhsBrowserDriver(runtimeGetter: () => XhsBrowserRuntime, dependencies: Partial<Dependencies> = {}) {
  const deps: Dependencies = {
    launchChromium: options => chromium.launch(options),
    launchPersistentContext: (directory, options) => chromium.launchPersistentContext(directory, options),
      assertLease: assertSessionLease, retainRoot: retainSessionLeaseRoot, closeTimeoutMs: 10_000,
    ...dependencies,
  };
  let active: XhsBrowserSession | undefined;
  let operating = false;
  const closings = new WeakMap<XhsBrowserSession, Promise<void>>();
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
  const close = (session: XhsBrowserSession): Promise<void> => {
    const previous = closings.get(session);
    if (previous) return previous;
    const closing = (async () => {
      // Browser closure owns all fresh contexts. A persistent candidate has no Browser.
      try {
        const cleanup=new Deadline(deps.closeTimeoutMs);
        const resourceMs=cleanup.remaining();
        await bounded(Promise.resolve().then(()=>managedBrowser(session.context)?.close()??(session.browser?closeBrowser(session.browser):session.context.close())),resourceMs);
        const pending=()=>[...(session.pendingAuthentication??[]),...(session.pendingReads??[])];
        while(pending().length)await bounded(Promise.allSettled(pending()),cleanup.remaining());
        session.authenticationUncertain=false;
      }catch { throw new AppError('internal', '小红书 浏览器或认证操作关闭状态不确定'); }
      if (active === session) active = undefined;
    })();
    closings.set(session, closing);
    return closing;
  };
  const fresh = async (deadline?: Deadline): Promise<XhsBrowserSession> => {
    if(!dependencies.launchChromium)return openManagedBrowser(undefined,{headless:true,timeout:deadline?.remaining()??30000},{serviceWorkers:'block',locale:'zh-CN',viewport:{width:1280,height:900}},deps.closeTimeoutMs);
    let browser: Browser;
    const launchMs = deadline?.remaining() ?? 30_000;
    const opening = Promise.resolve().then(() => {
      deadline?.remaining();
      return deps.launchChromium({ headless: true, timeout: launchMs });
    });
    try { browser = await bounded(opening, launchMs); }
    catch (error) {
      // A delayed launcher may hand ownership back after the budget. Close it once
      // when it settles; the enclosing lease has already conservatively retained
      // its root. This is bounded best effort, not a promise of hard cancellation.
      void opening.then(lateBrowser => closeBrowser(lateBrowser)).catch(() => {});
      if (error instanceof PendingBrowserOperation) throw error;
      if (error instanceof errors.TimeoutError || error instanceof AppError && error.code === 'timeout') throw new AppError('timeout', 'Chromium 启动超时，关闭状态需确认');
      throw new AppError('unsupported', '无法启动Chromium；不会自动安装或回退其他浏览器');
    }
    let context: BrowserContext;
    try {
      const contextMs = deadline?.remaining() ?? 30_000;
      context = await bounded(browser.newContext({ locale: 'zh-CN', viewport: { width: 1280, height: 900 }, serviceWorkers: 'block' }), contextMs);
    }
    catch (error) {
      try { await closeBrowser(browser); }
      catch { throw new AppError('internal', '小红书 浏览器关闭状态不确定'); }
      if (error instanceof PendingBrowserOperation) throw error;
      throw new AppError(error instanceof AppError ? error.code : 'internal', '无法创建 小红书 隔离浏览器上下文');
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
    /** Explicit login command only: reuse the already human-authorized dedicated root.
     * Never opens a headed window, imports an arbitrary path, or trusts login records. */
    async interactiveLogin(): Promise<XhsBrowserSession> {
      try {
        if(!dependencies.launchPersistentContext)return openManagedBrowser(browserProfileDir('xiaohongshu'),{headless:true,timeout:30000},{locale:'zh-CN',serviceWorkers:'block'},deps.closeTimeoutMs);
        const context = await deps.launchPersistentContext(browserProfileDir('xiaohongshu'), {
          headless: true, timeout: 30_000, locale: 'zh-CN', serviceWorkers: 'block',
        });
        return { context };
      } catch { throw new AppError('unsupported', '无法 headless 打开已授权专用 profile；不会自动弹窗或改用其他账号'); }
    },
    async withLease<T>(lease: SessionLease, deadline: Deadline | undefined, task: (session: XhsBrowserSession) => Promise<T>): Promise<T> {
      deps.assertLease(lease, 'xiaohongshu');
      deadline?.remaining();
      if (active || operating) throw new AppError('internal', '小红书 已有未释放活动会话或正在启动');
      const runtime = runtimeGetter();
      operating = true;
      let session: XhsBrowserSession | undefined;
      let adopted = false;
      let taskSettlement: Promise<void> | undefined;
      let cleanupHandled = false;
      try {
        session = runtime.workingProfile&&!dependencies.launchChromium ? await openManagedBrowser(await runtime.workingProfile(lease),{headless:true,timeout:deadline?.remaining()??30000},{serviceWorkers:'block',locale:'zh-CN',viewport:{width:1280,height:900}},deps.closeTimeoutMs) : await fresh(deadline);
        const stage = async <V>(operation: () => Promise<V>): Promise<V> => {
          const ms=deadline?.remaining();
          const actual=Promise.resolve().then(()=>{deadline?.remaining();return operation();});
          const result = ms!==undefined ? await bounded(actual,ms) : await actual;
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
            deps.retainRoot(lease, 'xiaohongshu');
            throw new AppError('internal', '小红书 会话关闭或任务结束未确认，账号锁已保留');
          }
          throw new AppError('timeout', '小红书 调用超时，任务已结束且浏览器已确认关闭');
        }
        // Only our nominal race marker proves a callback may still be pending.
        // A settled task's own timeout (or post-settlement deadline check) can
        // drain normally once release and resource closure are confirmed below.
        if (!session || error instanceof PendingBrowserOperation) deps.retainRoot(lease, 'xiaohongshu');
        if (error instanceof PendingBrowserOperation) throw new AppError('internal', '小红书 浏览器底层操作结束状态不确定，账号锁已保留');
        if (error instanceof AppError) throw new AppError(error.code, '小红书 浏览器会话操作失败');
        throw new AppError('internal', '小红书 浏览器会话操作失败');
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
              deps.retainRoot(lease, 'xiaohongshu');
              throw new AppError('internal', '小红书 会话释放未确认，账号锁已保留');
            }
            if (authenticationLost) throw new AppError('login_required', '小红书 认证已失效，请人工重新登录');
          }
        } finally { operating = false; }
      }
    },
  };
}
export type XhsBrowserDriver = ReturnType<typeof createXhsBrowserDriver>;
