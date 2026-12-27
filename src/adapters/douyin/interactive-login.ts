import {browserProfileDir, config} from '../../core/config.js';
import {Deadline} from '../../core/deadline.js';
import {AppError} from '../../core/errors.js';
import {authenticationMaterialProof, readAuthenticationMaterial} from '../../core/authentication.js';
import {withSessionLease, type SessionLease} from '../../core/session.js';
import {createDouyinManagedSessions, type DouyinManagedSession} from './managed-session.js';
import {commitDouyinPortableCandidate, DOUYIN_LOGIN_HINT} from './managed-account.js';
import {douyinPortableAuthenticationInspector, probeDouyinPortableContext} from './portable-auth.js';
import {currentAccount} from '../../core/account-context.js';

export interface DouyinInteractiveLoginOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  onState?: (state: 'opening' | 'waiting_for_user' | 'verifying') => void;
}
export interface DouyinInteractiveLoginResult {
  platform: 'douyin';
  account: string;
  state: 'completed';
  verifiedAt: string;
}

/** Code-only seams. The public runner accepts neither paths nor credentials. */
export interface DouyinInteractiveLoginDependencies {
  withLease<T>(deadline: Deadline, task: (lease: SessionLease) => Promise<T>): Promise<T>;
  sessions: typeof createDouyinManagedSessions;
  probe: typeof probeDouyinPortableContext;
  commit: typeof commitDouyinPortableCandidate;
  pollMs: number;
  now(): Date;
}

class LoginDeadline extends Deadline {
  private published = false;
  constructor(timeoutMs: number, private readonly signal?: AbortSignal) { super(timeoutMs); }
  publicationConfirmed(): void { this.published = true; }
  override remaining(): number {
    if (!this.published && this.signal?.aborted) throw new AppError('timeout', '抖音人工登录已取消');
    return super.remaining();
  }
}

/** Human interaction happens only in the isolated visible candidate. A normal
 * credential-ready observation triggers one candidate probe, never a polling
 * loop of platform identity requests. The closed candidate's detached material
 * is independently restored, checked against that principal and then published. */
export function createDouyinInteractiveLoginRunner(injected: Partial<DouyinInteractiveLoginDependencies> = {}) {
  const deps: DouyinInteractiveLoginDependencies = {
    withLease: (deadline, task) => withSessionLease('douyin', task, deadline, {douyin: browserProfileDir('douyin', 'default')}),
    sessions: createDouyinManagedSessions,
    probe: probeDouyinPortableContext,
    commit: commitDouyinPortableCandidate,
    pollMs: Math.max(100, Math.min(config.loginPollMs, 1000)),
    now: () => new Date(),
    ...injected,
  };

  return async (options: DouyinInteractiveLoginOptions = {}): Promise<DouyinInteractiveLoginResult> => {
    const timeoutMs = options.timeoutMs ?? config.loginWaitMs;
    const deadline = new LoginDeadline(timeoutMs, options.signal);
    const active = () => { deadline.remaining(); };
    const announce = (state: Parameters<NonNullable<DouyinInteractiveLoginOptions['onState']>>[0]) => {
      active();
      // Notifications do not own resources and cannot bypass cleanup/publication.
      options.onState?.(state);
      active();
    };
    active();
    try {
      announce('opening');
      return await deps.withLease(deadline, async lease => {
        active();
        const lifecycle = deps.sessions(lease, deadline, options.signal);
        let candidate: DouyinManagedSession | undefined;
        let closeStarted = false;
        try {
          candidate = await lifecycle.open({interactiveCandidate: true});
          active();
          const page = await candidate.owner.work(() => candidate!.context.newPage());
          await candidate.owner.work(() => page.goto('https://www.douyin.com/', {
            waitUntil: 'domcontentloaded', timeout: deadline.remaining(),
          }));
          const capture = async () => {
            try { return await readAuthenticationMaterial(() => lifecycle.strategy.capture(candidate!)); }
            catch (error) {
              // The generic material reader sanitizes errors. Preserve this
              // operation's independent cancellation/deadline observation.
              active();
              if (page.isClosed()) throw new AppError('login_required', '抖音登录窗口已关闭，尚未完成验证');
              throw error;
            }
          };
          announce('waiting_for_user');
          let stableProof: string | undefined;
          for (;;) {
            active();
            if (page.isClosed()) throw new AppError('login_required', '抖音登录窗口已关闭，尚未完成验证');
            const material = await capture();
            active();
            const valid = (await douyinPortableAuthenticationInspector.inspect(material)).valid;
            const proof = valid ? authenticationMaterialProof(material) : undefined;
            if (proof && proof === stableProof) break;
            stableProof = proof;
            await candidate.owner.work(() => page.waitForTimeout(Math.min(deps.pollMs, deadline.remaining())));
          }
          announce('verifying');
          const before = await capture();
          const beforeProof = authenticationMaterialProof(before);
          const identity = await deps.probe({
            context: candidate.context, owner: candidate.owner, deadline, signal: options.signal,
          });
          active();
          if (!identity.positive || !identity.principalDigest || !/^[a-f0-9]{64}$/.test(identity.principalDigest)) {
            throw new AppError('login_required', '抖音尚未确认本次人工登录的账号主体');
          }
          const material = await capture();
          active();
          if (authenticationMaterialProof(material) !== beforeProof) {
            throw new AppError('login_required', '抖音登录材料仍在变化，请待登录完成后重新验证');
          }
          closeStarted = true;
          await lifecycle.close(candidate);
          active();
          await deps.commit(material, lease, deadline, {}, {
            signal: options.signal, expectedPrincipal: identity.principalDigest, recoverPending: true,
          });
          // Publication has returned successfully. A late cancel cannot undo it
          // or turn the lease's final cancellation check into a false failure.
          deadline.publicationConfirmed();
          return {platform: 'douyin', account: currentAccount(), state: 'completed', verifiedAt: deps.now().toISOString()};
        } finally {
          if (candidate && !closeStarted) {
            closeStarted = true;
            await lifecycle.close(candidate);
          }
        }
      });
    } catch (error) {
      if (error instanceof AppError) {
        if (error.code === 'login_required') throw new AppError(error.code, error.message, {hint: DOUYIN_LOGIN_HINT});
        throw error;
      }
      // Browser or callback exceptions can contain platform URLs/parameters.
      throw new AppError('network_error', '抖音人工登录未完成；请检查登录窗口后重新发起', {hint: DOUYIN_LOGIN_HINT});
    }
  };
}

export const runDouyinInteractiveLogin = createDouyinInteractiveLoginRunner();
