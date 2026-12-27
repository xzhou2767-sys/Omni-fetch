import { AppError } from '../core/errors.js';
import { authenticationMaterialProof, normalizeAuthenticationMaterial, type AuthenticationBindingInspector, type AuthenticationMaterial, type AuthenticationStrategy } from '../core/authentication.js';
import { boundedZhihuJson } from '../adapters/zhihu/caller-input.js';

/** Caller-local, code-only seam. Never register this as a semantic-service runtime or deserialize it from callerPage. */
export type ZhihuPrincipalObservation = { state: 'authenticated'; subject: string } | { state: 'unauthenticated' | 'challenge' | 'unknown' };
export interface ZhihuTrustedAuthenticationExecutor<S extends object> {
  captureState(session: S): Promise<unknown>;
  replaceState(session: S, state: AuthenticationMaterial['state']): Promise<void>;
  openFresh(): Promise<S>;
  observePrincipal(session: S): Promise<ZhihuPrincipalObservation>;
  close(session: S): Promise<void>;
  /** Evidence from original SDK objects/tasks; a context close event alone is insufficient. */
  closure(session: S): Promise<{ pageClosed: boolean; contextClosed: boolean; browserClosed: boolean; originalTasksSettled: boolean }>;
}
export const ZHIHU_CALLER_AUTHENTICATION_DOMAIN = 'zhihu.caller.fixed-login-group.v1';
const names = ['q_c1', 'z_c0'] as const;
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const domain = (value: unknown): boolean => {
  if (typeof value !== 'string') return false;
  const host = (value.startsWith('.') ? value.slice(1) : value).toLowerCase();
  return /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/.test(host) && (host === 'zhihu.com' || host.endsWith('.zhihu.com'));
};
/** Preserve every selected record, field, order and duplicate; other state is deliberately not AuthenticationMaterial v1. */
export function selectZhihuCallerAuthenticationState(input: unknown): AuthenticationMaterial['state'] {
  const raw = boundedZhihuJson(input);
  if (!object(raw) || !Array.isArray(raw.cookies) || !Array.isArray(raw.origins)) throw new AppError('internal', '调用方认证来源结构无效');
  const selected = raw.cookies.filter(cookie => object(cookie) && names.includes(cookie.name as typeof names[number]) && domain(cookie.domain));
  for (const name of names) if (!selected.some(cookie => object(cookie) && cookie.name === name && typeof cookie.value === 'string' && cookie.value.length > 0)) throw new AppError('internal', '固定认证组缺失，不能据本地材料推平台注销或补组');
  for (const cookie of selected) {
    if (!object(cookie) || typeof cookie.value !== 'string' || !cookie.value || typeof cookie.path !== 'string' || !cookie.path.startsWith('/') || typeof cookie.expires !== 'number' || !Number.isFinite(cookie.expires) || typeof cookie.httpOnly !== 'boolean' || typeof cookie.secure !== 'boolean' || !['Strict', 'Lax', 'None'].includes(cookie.sameSite as string)) throw new AppError('internal', '固定认证组格式无效');
  }
  return normalizeAuthenticationMaterial({ cookies: selected, origins: [] }).state;
}
const inspector: AuthenticationBindingInspector = {
  bindingDomain: ZHIHU_CALLER_AUTHENTICATION_DOMAIN,
  inspect(material) {
    try {
      const selected = selectZhihuCallerAuthenticationState(material.state);
      const same = authenticationMaterialProof({ state: selected }) === authenticationMaterialProof(normalizeAuthenticationMaterial(material.state));
      return { valid: same, bindingMaterial: same ? selected : null };
    } catch { return { valid: false, bindingMaterial: null }; }
  },
};
function safeError(error: unknown): AppError {
  if (error instanceof AppError && ['network_error', 'rate_limited', 'risk_control', 'timeout'].includes(error.code)) {
    return new AppError(error.code, '调用方认证执行未完成', typeof error.retryAfterMs === 'number' && Number.isFinite(error.retryAfterMs) && error.retryAfterMs >= 0 ? { retryAfterMs: error.retryAfterMs } : undefined);
  }
  return new AppError('internal', '调用方认证执行失败');
}
/** Trusted native observation only; no expected UID/subject option, DTO or credential-derived subject decoding. */
export async function createZhihuCallerAuthenticationStrategy<S extends object>(source: S, executor: ZhihuTrustedAuthenticationExecutor<S>, check: () => void = () => {}, cleanupGraceMs = 1000): Promise<AuthenticationStrategy<S>> {
  if (!Number.isSafeInteger(cleanupGraceMs) || cleanupGraceMs < 1 || cleanupGraceMs > 5000) throw new AppError('invalid_argument', '调用方清理grace必须有界');
  const safe = async <T>(operation: () => Promise<T>): Promise<T> => { try { return await operation(); } catch (error) { throw safeError(error); } };
  const pending = new Map<S, Set<Promise<void>>>();
  const originalTask = <T>(session: S, operation: () => Promise<T>): Promise<T> => {
    const active = pending.get(session) ?? new Set<Promise<void>>();
    pending.set(session, active);
    let original: Promise<T>;
    try { original = Promise.resolve(operation()); } catch (error) { original = Promise.reject(error); }
    const settled = original.then(() => { active.delete(settled); }, () => { active.delete(settled); });
    active.add(settled);
    return original;
  };
  const observe = async (session: S): Promise<string | null> => {
    check();
    const actual = await safe(() => originalTask(session, () => executor.observePrincipal(session)));
    check();
    if (!actual || !object(actual)) throw new AppError('internal', '平台主体观察无效');
    if (actual.state === 'challenge') throw new AppError('risk_control', '当前平台身份需要额外确认');
    if (actual.state === 'unknown') throw new AppError('network_error', '当前平台身份未知，不能称注销');
    if (actual.state === 'unauthenticated') return null;
    if (actual.state !== 'authenticated' || typeof actual.subject !== 'string' || !actual.subject || actual.subject.length > 8192) throw new AppError('internal', '平台主体观察无效');
    return actual.subject;
  };
  const sourceSubject = await safe(() => observe(source));
  if (sourceSubject === null) throw new AppError('login_required', '源平台未观察到授权身份');
  const owned = new Map<S, { restoreAttempted: boolean; restored: boolean; closeStarted: boolean; cleanup?: Promise<void> }>();
  const owner = (session: S) => { const state = owned.get(session); if (!state || session === source || state.closeStarted) throw new AppError('invalid_argument', '验证会话不属于本次调用方隔离执行'); return state; };
  return {
    inspector,
    capture: session => safe(async () => {
      if (session !== source) owner(session);
      check();
      const actual = await originalTask(session, () => executor.captureState(session));
      check();
      if (session !== source) owner(session);
      const selected = selectZhihuCallerAuthenticationState(actual);
      if (session === source && await observe(source) !== sourceSubject) throw new AppError('internal', '源平台主体在捕获间变化');
      return selected;
    }),
    openVerification: () => safe(async () => {
      // Transfer successful ownership to F03 before the next cooperative check: cleanup can then close the actual object.
      const target = await executor.openFresh();
      if (!object(target) || target === source || owned.has(target)) throw new AppError('internal', '执行层没有新建独立验证会话');
      owned.set(target, { restoreAttempted: false, restored: false, closeStarted: false });
      return target;
    }),
    restore: (session, material) => safe(async () => {
      const state = owner(session); check();
      if (state.restoreAttempted) throw new AppError('internal', '验证会话不可再次填充或作为回退');
      state.restoreAttempted = true;
      const before = normalizeAuthenticationMaterial(await originalTask(session, () => executor.captureState(session))); check();
      if ((before.state.cookies as unknown[]).length || (before.state.origins as unknown[]).length || Object.keys(before.state).some(key => !['cookies', 'origins'].includes(key))) throw new AppError('internal', '验证目标不是空状态');
      const expected = normalizeAuthenticationMaterial(material.state);
      if (!(await inspector.inspect(expected)).valid) throw new AppError('internal', '认证材料不属于完整固定组表示');
      const expectedProof = authenticationMaterialProof(expected);
      const detached = normalizeAuthenticationMaterial(JSON.parse(JSON.stringify(expected.state)));
      await originalTask(session, () => executor.replaceState(session, detached.state)); check();
      const actual = normalizeAuthenticationMaterial(await originalTask(session, () => executor.captureState(session))); check();
      if (authenticationMaterialProof(actual) !== expectedProof) throw new AppError('internal', '执行层未完整替换实际目标状态');
      owner(session); state.restored = true;
    }),
    probe: session => safe(async () => {
      if (!owner(session).restored) throw new AppError('internal', '验证目标未完成替换');
      const actualSubject = await observe(session); owner(session);
      return actualSubject === sourceSubject;
    }),
    closeVerification: session => {
      const state = owned.get(session);
      if (!state || session === source) return Promise.reject(new AppError('invalid_argument', '会话不属于本次隔离执行'));
      if (state.cleanup) return state.cleanup;
      state.closeStarted = true;
      // Install the memo before executor callbacks can synchronously reenter closeVerification.
      state.cleanup = Promise.resolve().then(() => safe(async () => {
        // One resource-only grace, shared by all callers; never skipped by a cooperation check.
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const cleanup = (async () => {
            await executor.close(session);
            while (pending.get(session)?.size) await Promise.all([...pending.get(session)!]);
            const evidence = await executor.closure(session);
            if (!evidence || evidence.pageClosed !== true || evidence.contextClosed !== true || evidence.browserClosed !== true || evidence.originalTasksSettled !== true) throw new AppError('internal', '原验证资源或任务未结束');
          })();
          await Promise.race([cleanup, new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new AppError('internal', '原验证资源清理超出有限grace')), cleanupGraceMs); })]);
        } finally { if (timer) clearTimeout(timer); }
      }));
      return state.cleanup;
    },
  };
}
