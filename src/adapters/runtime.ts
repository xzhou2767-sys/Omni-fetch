import {opsIdentity} from '../core/ops-audit.js';
import {opsBusinessSuccess} from '../core/ops-audit.js';
import {dispatchOperation} from '../core/admission.js';
import {loginSignal} from '../core/login-control.js';
import { randomBytes } from 'node:crypto';
import { browserProfileDir } from '../core/config.js';
import { localAccountStatus, recordAccountObservation } from '../core/accounts.js';
import { AppError, type RecoveryAction } from '../core/errors.js';
import { withSessionLease, leaseOperation, retainSessionLeaseRoot, assertSessionLease, strategySessionBinding, strategyPrincipalSession, revokeStrategyAccount, strategyAccountBindingStatus, strategyAccountBindingDetail, commitStrategySession, commitOrRecoverStrategySession, restoreStrategySession, restoreStrategySessionWithProof, recoverStrategySession, localSessionFingerprint, type AccountBindingDetail, type SessionLease } from '../core/session.js';
import { attachRuntimeRiskAndHandoff } from '../core/runtime-risk.js';
import { readAuthenticationMaterial, authenticationMaterialProof, type AuthenticationStrategy } from '../core/authentication.js';
import { Deadline } from '../core/deadline.js';
import type { CallOptions } from '../core/types.js';
import { assertCommentBindingContext, assertRequestBindingContext, assertSearchBindingContext, type RequestBindingContext, type SearchBindingContext } from './request-context.js';
import type { ContentAdapter, AdapterSearchOptions, AdapterListOptions, AdapterCommentOptions, AdapterPage } from './contract.js';
import type { SearchV2, ListV2, CommentsV2, ContentRef } from '../core/contract-v2.js';
import type {ContentIdentity} from '../core/content-identity.js';
import { currentAccount } from '../core/account-context.js';
import { checkLoginControl,withLoginControl } from '../core/login-control.js';
import {strategyWorkingProfile,restoreStrategyWorkingSession,commitSamePrincipalRefresh} from '../core/session.js';
import {sessionLeaseDeadline} from '../core/session.js';

/** An absent flag preserves the platform's existing cursor behavior. */
export function nativeContinuationAvailable(capabilities: unknown, operation: 'search' | 'list' | 'comments'): boolean {
  if (!capabilities || typeof capabilities !== 'object') return true;
  const operations = (capabilities as { operations?: Record<string, unknown> }).operations;
  if (!operations || typeof operations !== 'object') return true;
  const item = operations[operation];
  return !item || typeof item !== 'object' || (item as { nativeContinuationAvailable?: unknown }).nativeContinuationAvailable !== false;
}

/** Trusted, code-only registration. Never construct registrations from external input.
 * The strategy and session objects are internal and must never be returned to clients. */
export interface PlatformRegistration<S> {
  adapter: ContentAdapter;
  authentication: AuthenticationStrategy<S>;
  /** Public anonymous registration: no managed account generation is read, created or
   * probed. Only public operations are reachable; login/revoke stay explicitly unsupported.
   * Absent or false preserves the existing authenticated registration behavior. */
  anonymous?: boolean;
  /** Batch operations that read anonymously unless the request explicitly selects managed. */
  anonymousBatchOperations?: readonly BatchOperation[];
  /** Static public facts, supplied by trusted platform code; never derived from credentials. */
  capabilities: Readonly<Record<string, unknown>>;
  /** Trusted handler creates/interacts with one candidate and returns ownership to the framework.
   * Rejection has uncertain effects: the account lock is retained. */
  interactiveLogin?: () => Promise<S>;
  /** Must close the candidate completely; rejection retains the account lock. */
  closeCandidate?: (candidate: S) => Promise<void>;
  activeSession?: () => S | undefined;
  /** Trusted explicit closure for an observed active session. */
  closeActiveSession?: (session: S) => Promise<void>;
  searchBatch(options: AdapterSearchOptions, lease: SessionLease, deadline?: Deadline): Promise<AdapterPage<SearchV2>>;
  listBatch(options: AdapterListOptions, lease: SessionLease, deadline?: Deadline): Promise<AdapterPage<ListV2>>;
  commentsBatch(ref: ContentRef, options: AdapterCommentOptions, lease: SessionLease, deadline?: Deadline): Promise<AdapterPage<CommentsV2>>;
}
/** Optional platform-qualified account probe input. Old no-argument calls stay compatible. */
export interface AccountProbeOptions extends CallOptions { probeKeyword?: string }
/** Human-only callbacks never appear in an MCP schema or persisted material. */
export interface AccountLoginOptions extends AccountProbeOptions {
  fromProfile?: boolean;
  ready?: true;
  onWaiting?: (complete: () => void) => void;
}
export interface PlatformRuntime {
  readonly adapter: ContentAdapter;
  /** Trusted synchronous same-platform/default-slot variant selection. It does
   * no authentication work; only an already-gated explicit selector may use it. */
  readonly forIdentity?: (identity:ContentIdentity)=>PlatformRuntime;
  transaction<T>(task: (lease: SessionLease) => Promise<T>, deadline?: Deadline): Promise<T>;
  binding(lease: SessionLease, context?: RequestBindingContext): Promise<string>;
  batchIdentity?(operation: BatchOperation, context?: RequestBindingContext): 'anonymous' | 'managed';
  /** Optional principal-epoch binding (F03 R6 Option B) for same-principal natural refresh compatibility. */
  principalBinding?(lease: SessionLease, context?: RequestBindingContext): Promise<string | undefined>;
  read<T>(kind: GuardedOperation, operation: (adapter: ContentAdapter, lease: SessionLease) => Promise<T>, deadline?: Deadline): Promise<T>;
  accountStatus(): ReturnType<typeof localAccountStatus>;
  /** Local revocation only; it neither closes adapter-owned active sessions nor logs out remotely. */
  revoke(): Promise<void>;
  bindingStatus(): Promise<{status: "valid" | "missing" | "revoked"}>;
  /** Detailed non-credential binding metadata including DPAPI protection & principalEpoch/materialGeneration. */
  bindingDetail?(): Promise<AccountBindingDetail>;
  capabilities(): unknown;
  loginStatus(options?: AccountProbeOptions): Promise<{platform: string; loggedIn: boolean; checkedAt: string; accountHint?: string; hint?: string; recovery?: RecoveryAction}>;
  login(options?: AccountLoginOptions): Promise<void>;
  searchBatch: PlatformRegistration<never>['searchBatch'];
  listBatch: PlatformRegistration<never>['listBatch'];
  commentsBatch: PlatformRegistration<never>['commentsBatch'];
}
export type GuardedOperation = 'search' | 'list' | 'detail' | 'resolveMedia' | 'comments';
type BatchOperation = 'search' | 'list' | 'comments';
/** Only an explicit false changes the compatibility behavior of a registration. */
export function assertOperationSupported(capabilities: unknown, operation: GuardedOperation): void {
  const declaration = capabilities as {operations?: Partial<Record<GuardedOperation, {implemented?: unknown}>>} | null;
  if (declaration?.operations?.[operation]?.implemented === false) throw new AppError('unsupported', '平台未实现此操作');
}
function assertIdentitySupport(capabilities: unknown, operation: 'search' | 'comments', context: RequestBindingContext | undefined): void {
  assertOperationSupported(capabilities, operation);
  const declaration = capabilities as { platform?: unknown; operations?: Record<string, { identitySupport?: unknown }> } | null;
  if (declaration?.platform !== 'instagram') return;
  const selected = declaration.operations?.[operation];
  if (!selected || typeof selected !== 'object') return;
  const property = Object.getOwnPropertyDescriptor(selected, 'identitySupport');
  if (!property) return;
  const denied = () => new AppError('unsupported', operation === 'search' ? '平台未实现当前搜索身份方式' : '平台未实现当前评论身份方式');
  if (!property.enumerable || !('value' in property)) throw denied();
  const support = property.value;
  if (!support || typeof support !== 'object') return;
  const version = Object.getOwnPropertyDescriptor(support, 'version');
  if (!version) return; // Unknown legacy metadata is not a new permission source.
  if (!version.enumerable || !('value' in version)) throw denied();
  if (version.value !== 1) return;
  const proto = Object.getPrototypeOf(support);
  if (Array.isArray(support) || proto !== Object.prototype && proto !== null || Reflect.ownKeys(support).length !== 3 || Object.keys(support).some(k => !['version','anonymous','managedDefault'].includes(k))) throw denied();
  const anonymous = Object.getOwnPropertyDescriptor(support, 'anonymous'), managed = Object.getOwnPropertyDescriptor(support, 'managedDefault');
  if (!anonymous?.enumerable || !managed?.enumerable || !('value' in anonymous) || !('value' in managed) || typeof anonymous.value !== 'boolean' || typeof managed.value !== 'boolean') throw denied();
  if ((context === undefined ? anonymous.value : managed.value) !== true) throw denied();
}
/** Optional static identity conditions do not authenticate a caller. Unknown
 * metadata preserves existing scalar behavior; recognized policy requires an explicit boolean grant. */
export function assertSearchIdentitySupported(capabilities: unknown, context?: RequestBindingContext): void {
  if (context !== undefined) assertSearchBindingContext(context);
  assertIdentitySupport(capabilities, 'search', context);
}
export function assertCommentIdentitySupported(capabilities: unknown, context?: RequestBindingContext): void {
  if (context !== undefined) assertCommentBindingContext(context);
  assertIdentitySupport(capabilities, 'comments', context);
}

/** A registered platform gets a fixed path under the configured browser root, never a user path. */
export function createPlatformRuntime<S>(registration: PlatformRegistration<S>) {
  const { adapter, authentication } = registration;
  const platform = adapter.platform;
  /** Anonymous registrations never read, create or probe a managed account generation. */
  const anonymous = registration.anonymous === true;
  const batchIdentity = (kind: BatchOperation, explicitManaged = false): 'anonymous' | 'managed' =>
    anonymous || (!explicitManaged && registration.anonymousBatchOperations?.includes(kind)) ? 'anonymous' : 'managed';
  if (!/^[a-z][a-z0-9_-]{0,63}$/.test(platform) || platform === 'bilibili' || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/.test(platform)) throw new AppError('invalid_argument', '无效的通用平台注册');
  let capabilities: string;
  try {
    if (!registration.capabilities || registration.capabilities.platform !== platform) throw new Error('invalid capabilities');
    capabilities = JSON.stringify(registration.capabilities);
    if (!capabilities) throw new Error('invalid capabilities');
  } catch { throw new AppError('invalid_argument', '平台能力声明无效'); }
  const declaredCapabilities: unknown = JSON.parse(capabilities);
  const guard = (operation: GuardedOperation) => assertOperationSupported(declaredCapabilities, operation);
  // Batch APIs return their tracked lease promise directly; a preflight rejection
  // remains a Promise and is observed even if a caller detaches it.
  const guardedBatch = <T>(kind: BatchOperation, lease: SessionLease, task: () => Promise<T>, explicitManaged?: boolean): Promise<T> => {
    try { guard(kind); } catch (error) {
      // Register the failure for valid leases; invalid leases still report unsupported.
      const tracked = leaseOperation<T>(lease, platform, async () => { throw error; });
      const rejected = tracked.catch(() => { throw error; });
      void rejected.catch(() => {});
      return rejected;
    }
    return leaseOperation(lease, platform, async () => {
      const identity = batchIdentity(kind, explicitManaged);
      opsIdentity(identity);
      try { return await dispatchOperation(platform,kind,sessionLeaseDeadline(lease,platform),loginSignal(),task); }
      catch (error) {
        throw await attachRuntimeRiskAndHandoff(platform, error, {
          operation: kind,
          identity,
          account: currentAccount(),
          stoppedStage: kind,
          recordTicket: false,
        });
      }
    });
  };
  const guardedAdapter: ContentAdapter = {
    ...adapter,
    platform,
    search: (...args) => { guard('search'); return adapter.search(...args); },
    list: (...args) => { guard('list'); return adapter.list(...args); },
    detail: (...args) => { guard('detail'); return adapter.detail(...args); },
    resolveMedia: (...args) => { guard('resolveMedia'); return adapter.resolveMedia(...args); },
    comments: (...args) => { guard('comments'); return adapter.comments(...args); },
  };
  // Lease profiles name the default base; the selected slot is appended inside the session layer.
  const baseRoots = () => ({ [platform]: browserProfileDir(platform, 'default') });
  // Observation/status roots resolve the currently selected account slot.
  const accountRoots = () => ({ [platform]: browserProfileDir(platform) });
  const transaction = <T>(task: (lease: SessionLease) => Promise<T>, deadline?: Deadline) => withSessionLease(platform, task, deadline, baseRoots());
  const objectIdentities = new WeakMap<object, string>();
  const primitiveIdentities = new Map<unknown, string>();
  let lastObserved: {binding: string; identity: string} | undefined;
  const leaseObserved = new WeakMap<SessionLease, {binding: string; identity: string}>();
  const preservedReads = new WeakSet<SessionLease>();
  const activeIdentity = (active: S | undefined): string => {
    if (active === undefined) return 'none';
    const object = (typeof active === 'object' && active !== null) || typeof active === 'function';
    const map = object ? objectIdentities : primitiveIdentities;
    const key = active as object;
    let id = map.get(key);
    if (!id) { id = randomBytes(16).toString('hex'); map.set(key, id); }
    return id;
  };
  const activeSession = () => {
    try { return registration.activeSession?.(); } catch { throw new AppError('internal', '无法安全检查活动会话'); }
  };
  const binding = async (lease: SessionLease) => {
    if (anonymous) { assertSessionLease(lease, platform); return 'anonymous:' + platform; }
    let active: S | undefined;
    try { active = activeSession(); } catch (error) { await revokeStrategyAccount(lease, platform, authentication); throw error; }
    const identity = activeIdentity(active);
    const current = await strategySessionBinding(lease, platform, authentication, active);
    let afterIdentity: string;
    try { afterIdentity = activeIdentity(activeSession()); } catch (error) { await revokeStrategyAccount(lease, platform, authentication); throw error; }
    if (identity !== afterIdentity || lastObserved && lastObserved.binding === current && lastObserved.identity !== identity) {
      await revokeStrategyAccount(lease, platform, authentication);
      throw new AppError('login_required', '活动会话已改变，需要重新登录');
    }
    lastObserved = {binding: current, identity};
    leaseObserved.set(lease, lastObserved);
    // The binding is portable; observed identity transitions are checked inside this runtime.
    return current;
  };
  return Object.freeze({
    adapter: guardedAdapter,
    capabilities: () => JSON.parse(capabilities) as unknown,
    loginStatus: (options:AccountProbeOptions={}) => {
      const ms=options.timeoutMs??30000;if(!Number.isFinite(ms)||ms<=0)throw new AppError('invalid_argument','主动核验预算必须为有限正数');const deadline=new Deadline(ms);
      return anonymous ? Promise.resolve({platform, loggedIn: false, checkedAt: new Date().toISOString(), hint: '匿名公开入口；本平台当前未启用授权账号'}) : dispatchOperation(platform,'login_status',deadline,options.signal,()=>withLoginControl({timeoutMs:ms,deadline,signal:options.signal??new AbortController().signal},()=>transaction(async lease => {
      const persisted = await strategyAccountBindingStatus(lease, platform, authentication);
      if (persisted.status !== 'valid') throw new AppError('login_required', '平台尚无可探测的认证代次');
      const activeBinding = await binding(lease);
      let verification: S | undefined;
      let opened = false;
      let opening = false;
      let closing = false;
      let loggedIn: boolean;
      let credentialChanged = false;
      const abortProbe=()=>{if(verification!==undefined)void authentication.closeVerification(verification).catch(()=>retainSessionLeaseRoot(lease,platform));};
      options.signal?.addEventListener('abort',abortProbe,{once:true});
      try {
        checkLoginControl();
        opening = true;
        verification = await authentication.openVerification();
        if(options.signal?.aborted)abortProbe();
        opening = false;
        opened = true;
        checkLoginControl();
        const expectedProof = await restoreStrategySessionWithProof(lease, platform, authentication, verification);
        let before: string;
        try { before = authenticationMaterialProof(await readAuthenticationMaterial(() => authentication.capture(verification!))); }
        catch { credentialChanged = true; throw new AppError('login_required', '认证材料无法确认'); }
        if (before !== expectedProof) { credentialChanged = true; throw new AppError('login_required', '认证材料发生变化'); }
        checkLoginControl();
        const result = await authentication.probe(verification);
        checkLoginControl();
        if (typeof result !== 'boolean') throw new Error('invalid probe');
        let after: string;
        try { after = authenticationMaterialProof(await readAuthenticationMaterial(() => authentication.capture(verification!))); }
        catch { credentialChanged = true; throw new AppError('login_required', '认证材料无法确认'); }
        if (after !== expectedProof) { credentialChanged = true; throw new AppError('login_required', '认证材料发生变化'); }
        loggedIn = result;
        opened = false; // Never retry a failed close with uncertain effects.
        closing = true;
        await authentication.closeVerification(verification);
        closing = false;
      } catch (error) {
        let closeFailed = false;
        if (opening || closing) retainSessionLeaseRoot(lease, platform);
        if (opened) { try { await authentication.closeVerification(verification!); } catch { closeFailed = true; retainSessionLeaseRoot(lease, platform); } }
        if (!closeFailed && !opening && !closing) {
          if (credentialChanged) await revokeStrategyAccount(lease, platform, authentication);
          else {
            // Recheck even on probe failure, without exposing binding details or
            // replacing the original classified probe error.
            let identityChanged = true;
            try { identityChanged = activeIdentity(activeSession()) !== leaseObserved.get(lease)?.identity; } catch { /* fail closed */ }
            if (identityChanged) await revokeStrategyAccount(lease, platform, authentication);
            else {
              try {
                if (await binding(lease) !== activeBinding) await revokeStrategyAccount(lease, platform, authentication);
              } catch { /* binding performs its own fail-closed revocation */ }
            }
          }
        }
        if (!closeFailed && !opening && !closing && error instanceof AppError && ['login_required', 'network_error', 'rate_limited', 'risk_control', 'timeout'].includes(error.code)) {
          const retryAfterMs = error.code === 'rate_limited' && typeof error.retryAfterMs === 'number' && Number.isFinite(error.retryAfterMs) && error.retryAfterMs >= 0 ? error.retryAfterMs : undefined;
          throw new AppError(error.code, '平台登录状态探测失败', {retryAfterMs});
        }
        throw new AppError('internal', '无法安全探测平台登录状态');
      }finally{options.signal?.removeEventListener('abort',abortProbe);}
      const finalBinding = await binding(lease);
      if (finalBinding !== activeBinding) {
        await revokeStrategyAccount(lease, platform, authentication);
        throw new AppError('login_required', '活动会话已改变，需要重新登录');
      }
      // An explicit negative platform probe invalidates all previously issued cursors.
      if (!loggedIn) await revokeStrategyAccount(lease, platform, authentication);
      const checkedAt = new Date().toISOString();
      await recordAccountObservation(accountRoots()[platform]!, {loggedIn, checkedAt});
      checkLoginControl();return {platform, loggedIn, checkedAt};
    },deadline)));
    },
    login: async () => {
      checkLoginControl();
      if (anonymous) throw new AppError('unsupported', '匿名平台未提供人工登录生命周期');
      if (!registration.interactiveLogin || !registration.closeCandidate) throw new AppError('unsupported', '平台未提供完整人工登录生命周期');
      try {
        await transaction(async lease => {
          let candidate: S | undefined;
          let opening = false, opened = false, closing = false;
          let snapshot: Awaited<ReturnType<typeof readAuthenticationMaterial>>;
          try {
            checkLoginControl();
            opening = true;
            candidate = await registration.interactiveLogin!();
            opening = false; opened = true;
            checkLoginControl();
            snapshot = await readAuthenticationMaterial(() => authentication.capture(candidate!));
            opened = false; closing = true;
            await registration.closeCandidate!(candidate);
            closing = false;
          } catch (error) {
            if (opening || closing) retainSessionLeaseRoot(lease, platform);
            if (opened) { try { await registration.closeCandidate!(candidate!); } catch { retainSessionLeaseRoot(lease, platform); } }
            throw error;
          }
          // Only detached immutable-by-ownership material crosses the close boundary.
          // The adapter cannot mutate this material by retaining the candidate.
          const fixed = JSON.stringify(snapshot.state);
          type Wrapped = {kind:'candidate'} | {kind:'verification'; value:S};
          const wrapped: AuthenticationStrategy<Wrapped> = {
            inspector: authentication.inspector,
            capture: session => session.kind === 'candidate' ? Promise.resolve(JSON.parse(fixed) as unknown) : authentication.capture(session.value),
            restore: (session, material) => { if (session.kind !== 'verification') throw new Error('invalid verification'); return authentication.restore(session.value, material); },
            openVerification: async () => ({kind:'verification', value:await authentication.openVerification()}),
            probe: session => { if (session.kind !== 'verification') throw new Error('invalid verification'); return authentication.probe(session.value); },
            ...(authentication.probePrincipal?{probePrincipal:(session:Wrapped)=>{if(session.kind!=='verification')throw new Error('invalid verification');return authentication.probePrincipal!(session.value);}}:{}),
            closeVerification: session => { if (session.kind !== 'verification') throw new Error('invalid verification'); return authentication.closeVerification(session.value); },
          };
          await commitOrRecoverStrategySession(lease, platform, wrapped, {kind:'candidate'});
        });
      } catch (error) {
        if (error instanceof AppError && ['login_required', 'network_error', 'rate_limited', 'risk_control', 'unsupported', 'timeout'].includes(error.code)) {
          const retryAfterMs = error.code === 'rate_limited' && typeof error.retryAfterMs === 'number' && Number.isFinite(error.retryAfterMs) && error.retryAfterMs >= 0 ? error.retryAfterMs : undefined;
          throw new AppError(error.code, '平台人工登录失败', {retryAfterMs});
        }
        throw new AppError('internal', '平台人工登录失败');
      }
    },
    transaction,
    revoke: () => {
      if (anonymous) return Promise.reject(new AppError('unsupported', '匿名平台没有可撤销的本地会话'));
      return transaction(lease => revokeStrategyAccount(lease, platform, authentication));
    },
    bindingStatus: () => anonymous ? Promise.resolve({status: 'missing' as const}) : transaction(lease => strategyAccountBindingStatus(lease, platform, authentication)),
    bindingDetail: () => anonymous
      ? Promise.resolve({ status: 'missing' as const, protection: 'none' as const })
      : transaction(lease => strategyAccountBindingDetail(lease, platform, authentication)),
    binding,
    batchIdentity: (kind: BatchOperation, context?: RequestBindingContext) => batchIdentity(kind, context !== undefined),
    principalBinding: (lease: SessionLease) => anonymous
      ? Promise.resolve('anonymous:' + platform)
      : strategyPrincipalSession(lease, platform, authentication),
    /** Trusted lazy startup only: after a saved-only binding, the adapter must call
     * this with its newly opened stable session before returning from the batch.
     * A matching authenticated snapshot is mandatory; replacement/disappearance is
     * never admitted. Non-lease-aware legacy adapter methods cannot use this. */
    adoptActiveSession: (lease: SessionLease, session: S) => leaseOperation(lease, platform, async () => {
      if (anonymous) throw new AppError('unsupported', '匿名注册不接入授权会话');
      const previous = leaseObserved.get(lease);
      const identity = activeIdentity(session);
      let observedIdentity: string;
      try { observedIdentity = activeIdentity(activeSession()); }
      catch (error) { await revokeStrategyAccount(lease, platform, authentication); throw error; }
      if (!previous || previous.identity !== 'none' || identity === 'none' || observedIdentity !== identity) {
        await revokeStrategyAccount(lease, platform, authentication);
        throw new AppError('login_required', '无法安全接纳活动会话');
      }
      const current = await strategySessionBinding(lease, platform, authentication, session);
      let afterIdentity: string;
      try { afterIdentity = activeIdentity(activeSession()); }
      catch (error) { await revokeStrategyAccount(lease, platform, authentication); throw error; }
      if (current !== previous.binding || afterIdentity !== identity) {
        await revokeStrategyAccount(lease, platform, authentication);
        throw new AppError('login_required', '活动会话与保存代次不一致');
      }
      lastObserved = {binding:current, identity};
      leaseObserved.set(lease, lastObserved);
    }),
    /** A verified, explicitly closed session may become saved-only without
     * changing cursor identity. Unexplained disappearance is still revoked. */
    releaseActiveSession: (lease: SessionLease, session: S) => leaseOperation(lease, platform, async () => {
      if (anonymous) throw new AppError('unsupported', '匿名注册不接入授权会话');
      const previous = leaseObserved.get(lease);
      const identity = activeIdentity(session);
      if (!registration.closeActiveSession) throw new AppError('unsupported', '平台未提供活动会话关闭流程');
      let observedIdentity: string;
      try { observedIdentity = activeIdentity(activeSession()); }
      catch (error) { await revokeStrategyAccount(lease, platform, authentication); throw error; }
      if (!previous || identity === 'none' || previous.identity !== identity || observedIdentity !== identity) {
        await revokeStrategyAccount(lease, platform, authentication);
        throw new AppError('login_required', '无法安全关闭活动会话');
      }
      const current = await strategySessionBinding(lease, platform, authentication, preservedReads.has(lease)?undefined:session);
      let afterIdentity: string;
      try { afterIdentity = activeIdentity(activeSession()); }
      catch (error) { await revokeStrategyAccount(lease, platform, authentication); throw error; }
      if ((!preservedReads.has(lease)&&current !== previous.binding) || afterIdentity !== identity) {
        await revokeStrategyAccount(lease, platform, authentication);
        throw new AppError('login_required', '活动会话与保存代次不一致');
      }
      try { await registration.closeActiveSession(session); }
      catch { retainSessionLeaseRoot(lease, platform); throw new AppError('internal', '活动会话关闭状态不确定'); }
      try {
        if (activeSession() !== undefined) throw new Error('active session remains');
      } catch {
        try { await revokeStrategyAccount(lease, platform, authentication); }
        finally { retainSessionLeaseRoot(lease, platform); }
        throw new AppError('internal', '活动会话关闭状态不确定');
      }
      lastObserved = {binding:current, identity:'none'};
      leaseObserved.set(lease, lastObserved);
    }),
    read: <T>(kind: GuardedOperation, operation: (adapter: ContentAdapter, lease: SessionLease) => Promise<T>, deadline?: Deadline) => {
      guard(kind);
      if (anonymous) return transaction(lease => leaseOperation(lease, platform, async () => {
        opsIdentity('anonymous');
        try { return await dispatchOperation(platform,kind,deadline,loginSignal(),()=>operation(guardedAdapter, lease)); }
        catch (error) {
          throw await attachRuntimeRiskAndHandoff(platform, error, {
            operation: kind,
            identity: 'anonymous',
            account: currentAccount(),
            stoppedStage: kind,
            recordTicket: false,
          });
        }
      }), deadline);
      return transaction(async lease => {
      const before = await binding(lease);
      const beforePrincipal=await strategyPrincipalSession(lease,platform,authentication);
      // Keep the lease writable until the post-operation identity check completes,
      // including when the adapter rejects. Then propagate the original failure.
      const outcome = await leaseOperation(lease, platform, async () => {
        opsIdentity('managed');
        try { return {ok:true as const, value:await dispatchOperation(platform,kind,deadline,loginSignal(),()=>operation(guardedAdapter, lease))}; }
        catch (error) {
          const classified = await attachRuntimeRiskAndHandoff(platform, error, {
            operation: kind,
            identity: 'managed',
            account: currentAccount(),
            stoppedStage: kind,
            recordTicket: false,
          });
          return {ok:false as const, error: classified};
        }
      });
      if (before !== await binding(lease) && (!beforePrincipal||beforePrincipal!==await strategyPrincipalSession(lease,platform,authentication))) {
        await revokeStrategyAccount(lease, platform, authentication);
        throw new AppError('login_required', '取数过程中登录会话已改变');
      }
      if (!outcome.ok) throw outcome.error;
      return outcome.value;
    }, deadline);
    },
    accountStatus: () => anonymous ? Promise.resolve({accountRef: {platform, account: currentAccount()}, observation: null, observationKind: 'last_observed' as const}) : localAccountStatus(platform, accountRoots()),
    commit: (lease: SessionLease, candidate: S) => anonymous ? Promise.reject(new AppError('unsupported', '匿名注册不接入授权会话')) : commitStrategySession(lease, platform, authentication, candidate),
    recover: (lease: SessionLease, candidate: S) => anonymous ? Promise.reject(new AppError('unsupported', '匿名注册不接入授权会话')) : recoverStrategySession(lease, platform, authentication, candidate),
    restore: (lease: SessionLease, target: S) => anonymous ? Promise.reject(new AppError('unsupported', '匿名注册不接入授权会话')) : restoreStrategySession(lease, platform, authentication, target),
    workingProfile: (lease:SessionLease)=>strategyWorkingProfile(lease,platform,authentication),
    restoreWorking: (lease:SessionLease,target:S)=>restoreStrategyWorkingSession(lease,platform,authentication,target),
    /** The callback includes native extraction, business mapping and target
     * validation. Publication cannot run merely because a response arrived. */
    completeRead: async<T>(lease:SessionLease,session:S,task:()=>Promise<T>,signal?:AbortSignal):Promise<T>=>{
      const deadline=sessionLeaseDeadline(lease,platform)??new Deadline(30000);
      return withLoginControl({timeoutMs:deadline.remaining(),deadline,signal:signal??new AbortController().signal},async()=>{try{
        checkLoginControl();
        const result=await task();
        checkLoginControl();
        await commitSamePrincipalRefresh(lease,platform,authentication,session);
        const current=await strategySessionBinding(lease,platform,authentication,session);
        lastObserved={binding:current,identity:activeIdentity(session)};leaseObserved.set(lease,lastObserved);opsBusinessSuccess();
        return result;
      }catch(error){preservedReads.add(lease);throw error;}});
    },
    searchBatch: (options: AdapterSearchOptions, lease: SessionLease, deadline?: Deadline) => guardedBatch('search', lease, () => registration.searchBatch(options, lease, deadline), options?.identity !== undefined),
    listBatch: (options: AdapterListOptions, lease: SessionLease, deadline?: Deadline) => guardedBatch('list', lease, () => registration.listBatch(options, lease, deadline)),
    commentsBatch: (ref: ContentRef, options: AdapterCommentOptions, lease: SessionLease, deadline?: Deadline) => guardedBatch('comments', lease, () => registration.commentsBatch(ref, options, lease, deadline), options?.identity !== undefined),
  });
}
/** Compatibility binding keeps legacy B站 cursors valid. */
export function legacyBilibiliBinding(): Promise<string> { return localSessionFingerprint('bilibili'); }
