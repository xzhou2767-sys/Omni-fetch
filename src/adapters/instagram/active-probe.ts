import type { Deadline } from '../../core/deadline.js';
import { AppError } from '../../core/errors.js';
import {
  authenticationMaterialProof,
  readAuthenticationMaterial,
  type AuthenticationStrategy,
} from '../../core/authentication.js';
import {
  assertSessionLease,
  leaseOperation,
  restoreStrategySessionWithProof,
  retainSessionLeaseRoot,
  revokeStrategyAccount,
  sessionLeaseDeadline,
  strategyAccountBindingStatus,
  type SessionLease,
} from '../../core/session.js';
import { validateKeywordInput } from './keyword.js';
import type { InstagramAuthSession, InstagramReadIntent } from './verified-auth.js';
import { isObservedInstagramLoginRequired } from './login-observation.js';

/** Fixed internal categories only. Never forward SDK text, hint, query, cursor,
 * response body, subject or material into diagnostics. */
export type InstagramProbeStage = 'status' | 'fresh-open' | 'restore' | 'pre-capture' | 'native-read' | 'post-capture' | 'close';

export interface InstagramActiveProbeDependencies {
  strategy: AuthenticationStrategy<InstagramAuthSession>;
  /** Trusted F03 caller supplies a genuinely fresh owned SDK, never profile fallback. */
  open(lease: SessionLease, deadline: Deadline, intent: InstagramReadIntent, onUncertain: () => void): Promise<InstagramAuthSession>;
  /** Explicit identity-only intent chosen by the assembly. This module has no default keyword. */
  intent: InstagramReadIntent;
  status?: typeof strategyAccountBindingStatus;
  restore?: typeof restoreStrategySessionWithProof;
  invalidate?: typeof revokeStrategyAccount;
  cleanupMs?: number;
}

export interface InstagramActiveProbeResult { loggedIn: boolean; checkedAt: string }

function invalid(): never { throw new AppError('invalid_argument', 'Instagram 主动探测依赖或身份意图无效'); }

/** One bounded first observation only: no continuation, no business keyword inferred here. */
function identityIntent(value: InstagramReadIntent): Readonly<InstagramReadIntent> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid();
  const record: Record<string, unknown> = {};
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string' || !['purpose', 'keyword'].includes(key)) return invalid();
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !('value' in descriptor) || !descriptor.enumerable) return invalid();
    record[key] = descriptor.value;
  }
  if (record.purpose !== 'identity-only') return invalid();
  validateKeywordInput(record.keyword);
  return Object.freeze({ purpose: 'identity-only', keyword: record.keyword as string });
}

function probeFailure(error: unknown, stage: InstagramProbeStage): AppError {
  // Only classifications that carry a real platform meaning survive. A template
  // shape mismatch is a method/parse fact, and anything else is unknown, not a
  // second "unsupported" that could be confused with "probe not wired".
  const raw = error instanceof AppError ? error.code : 'internal';
  const code = raw === 'unsupported' ? 'parse_failed' : ['login_required', 'network_error', 'rate_limited', 'risk_control', 'timeout', 'parse_failed'].includes(raw) ? raw : 'internal';
  const retryAfterMs = error instanceof AppError && code === 'rate_limited' && typeof error.retryAfterMs === 'number' && Number.isFinite(error.retryAfterMs) && error.retryAfterMs >= 0 ? error.retryAfterMs : undefined;
  return new AppError(code, 'Instagram 主动登录探测未安全完成', {
    hint: 'instagram.probe.stage=' + stage + '；仅为失败阶段，不证明登录、登出或无内容；未自动重试。',
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
  });
}

/** Read-only active probe over an EXISTING F03 default generation.
 *
 * It reuses the original lease, restores the saved snapshot with a complete proof,
 * performs one identity-only native observation in a fresh owned session and closes
 * that session before returning. It never captures/publishes a generation, never
 * logs in, never imports a profile and never changes anonymous behavior.
 *
 * A missing viewer is UNKNOWN, not a proven logout: absence of a field is not a
 * negative platform signal, so it cannot revoke the saved generation. A trustworthy
 * subject or material mismatch (a positive contradiction) does invalidate it. */
export function createInstagramActiveProbe(deps: InstagramActiveProbeDependencies) {
  if (!deps || typeof deps !== 'object' || Array.isArray(deps) || Object.keys(deps).some(key => !['strategy', 'open', 'intent', 'status', 'restore', 'invalidate', 'cleanupMs'].includes(key))) return invalid();
  if (!deps.strategy || typeof deps.open !== 'function') return invalid();
  const intent = identityIntent(deps.intent);
  const cleanupMs = deps.cleanupMs ?? 5000;
  if (!Number.isFinite(cleanupMs) || cleanupMs < 1 || cleanupMs > 10000) return invalid();
  const status = deps.status ?? strategyAccountBindingStatus;
  const restore = deps.restore ?? restoreStrategySessionWithProof;
  const invalidate = deps.invalidate ?? revokeStrategyAccount;

  return async function probe(lease: SessionLease, signal?: AbortSignal): Promise<InstagramActiveProbeResult> {
    assertSessionLease(lease, 'instagram');
    if (signal?.aborted) throw new AppError('timeout', 'Instagram 主动探测已取消');
    const deadline = sessionLeaseDeadline(lease, 'instagram');
    if (!deadline) throw new AppError('internal', 'Instagram 主动探测缺少原始租约预算');
    // One read-only observation never needs a longer allowance. Refuse an
    // oversized embedder budget instead of silently running a bigger probe.
    if (deadline.remaining() > 60000) throw new AppError('invalid_argument', 'Instagram 主动探测预算不得超过60秒');
    return leaseOperation(lease, 'instagram', async () => {
      let stage: InstagramProbeStage = 'status';
      let session: InstagramAuthSession | undefined;
      let operation: Promise<InstagramActiveProbeResult> | undefined;
      let expected: string | undefined;
      let interrupted = false;
      let timer: NodeJS.Timeout | undefined;
      let closing: Promise<void> | undefined;
      let completed: InstagramActiveProbeResult | undefined;
      let observedRateLimit: AppError | undefined;
      let cancel!: (error: AppError) => void;
      const cancelled = new Promise<never>((_, reject) => { cancel = error => { interrupted = true; void close().catch(() => {}); reject(error); }; });
      const uncertain = () => retainSessionLeaseRoot(lease, 'instagram');
      const close = () => session ? (closing ??= session.close()) : Promise.resolve();
      const proof = async () => authenticationMaterialProof(await readAuthenticationMaterial(() => deps.strategy.capture(session!)));
      const check = () => { if (interrupted || signal?.aborted) throw new AppError('timeout', 'Instagram 主动探测已取消'); return deadline.remaining(); };
      const abort = () => cancel(new AppError('timeout', 'Instagram 主动探测已取消'));
      let invalidated = false;
      // A failed safety revocation is itself uncertain: retain the root instead of
      // leaving an old snapshot apparently trustworthy.
      const distrust = async () => {
        if (invalidated) return;
        invalidated = true;
        try { await invalidate(lease, 'instagram', deps.strategy); }
        catch { uncertain(); throw new AppError('internal', 'Instagram 本地绑定失效持久化未确认'); }
      };
      try {
        timer = setTimeout(() => cancel(new AppError('timeout', 'Instagram 主动探测预算已耗尽')), check());
        signal?.addEventListener('abort', abort, { once: true });
        operation = (async (): Promise<InstagramActiveProbeResult> => {
          const persisted = await status(lease, 'instagram', deps.strategy);
          check();
          if (persisted.status !== 'valid') throw new AppError('login_required', 'Instagram 尚无可用受管代次，未发起主动探测');
          stage = 'fresh-open';
          const value = await deps.open(lease, deadline, intent, uncertain);
          session = value;
          // A late open is still owned even when the caller already gave up.
          if (interrupted) { try { await close(); } catch { uncertain(); } throw new AppError('timeout', 'Instagram 主动探测已取消'); }
          stage = 'restore';
          expected = await restore(lease, 'instagram', deps.strategy, value);
          check();
          stage = 'pre-capture';
          if (await proof() !== expected) { await distrust(); throw new AppError('login_required', 'Instagram 探测会话材料与受管代次不一致'); }
          check(); // A cancelled probe must not start a new native read.
          stage = 'native-read';
          let valid: boolean;
          try { valid = await deps.strategy.probe(value); }
          catch (error) {
            if (!isObservedInstagramLoginRequired(error)) throw error;
            // An observed owned-document login redirect is a positive negative
            // signal. Missing viewer/generic error codes never take this path.
            await distrust(); check(); stage = 'close'; await close();
            return { loggedIn: false, checkedAt: new Date().toISOString() };
          }
          if (value.expectedSubject && value.observedSubject && value.expectedSubject !== value.observedSubject) {
            await distrust();
            throw new AppError('login_required', 'Instagram 探测主体与受管代次不一致');
          }
          stage = 'post-capture';
          if (await proof() !== expected) { await distrust(); throw new AppError('login_required', 'Instagram 探测期间材料发生变化'); }
          check();
          if (valid !== true || !value.observedSubject) { stage = 'native-read'; throw new AppError('parse_failed', 'Instagram 探测未取得可核对的当前主体，登录状态未知'); }
          stage = 'close';
          await close();
          return { loggedIn: true, checkedAt: new Date().toISOString() };
        })();
        completed = await Promise.race([operation, cancelled]);
      } catch (error) {
        // A capture failure is unknown, but a still-readable material change is a
        // positive contradiction and must not leave the old snapshot trusted.
        if (!invalidated && !interrupted && session && expected !== undefined) {
          try { if (await proof() !== expected) await distrust(); } catch { /* unknown stays unknown */ }
        }
        throw probeFailure(error, stage);
      } finally {
        if (timer) clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        if (operation) {
          const settled = operation.then(() => {}, error => {
            // Cancellation can win the caller's race just before the original
            // read reports a real 429. Retain that fact while draining the task.
            if (error instanceof AppError && error.code === 'rate_limited') observedRateLimit = error;
          });
          let cleanupTimer: NodeJS.Timeout | undefined;
          try {
            const drain = (async () => {
              let failed = false;
              const observeClose = async () => { try { await close(); } catch { failed = true; } };
              // A late open is still owned: wait for the original operation before
              // deciding that no session will ever appear, then close it once.
              await Promise.all([observeClose(), settled]);
              await observeClose();
              if (failed) throw Error('sdk-close-unconfirmed');
            })();
            await Promise.race([drain, new Promise<never>((_, reject) => { cleanupTimer = setTimeout(() => reject(Error('probe-owner-unconfirmed')), cleanupMs); })]);
          } catch {
            uncertain();
            throw probeFailure(new AppError('internal', 'Instagram 探测原任务或SDK关闭未确认'), 'close');
          } finally {
            if (cleanupTimer) clearTimeout(cleanupTimer);
          }
          // An unconfirmed cleanup still wins above. Otherwise a positively
          // observed rate limit is more informative than earlier cancellation.
          if (interrupted && observedRateLimit) throw probeFailure(observedRateLimit, stage);
        }
      }
      // The successful result cannot escape until the original task and its
      // cleanup have drained under the same deadline. In particular, a
      // synchronously slow close can prevent the timer from firing on time.
      try { check(); }
      catch (error) { throw probeFailure(error, 'close'); }
      return completed!;
    });
  };
}
