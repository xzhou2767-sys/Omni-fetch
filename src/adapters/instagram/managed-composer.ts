import { AppError } from '../../core/errors.js';
import { Deadline } from '../../core/deadline.js';
import { authenticationMaterialProof, normalizeAuthenticationMaterial, type AuthenticationMaterial, type AuthenticationStrategy } from '../../core/authentication.js';
import { assertSessionLease, sessionLeaseDeadline, retainSessionLeaseRoot, leaseOperation, commitStrategySession, commitOrRecoverStrategySession, type SessionLease } from '../../core/session.js';
import { selectInstagramCandidateCookies } from './auth-candidate.js';
import { createVerifiedInstagramStrategy, type InstagramReadIntent, type InstagramAuthSession } from './verified-auth.js';
import { keywordSubject, validateKeywordLocator } from './keyword-reader.js';
import { validateKeywordInput } from './keyword.js';
import { InstagramLeasedSession, InstagramControlledLoginSession } from './leased-opener.js';
import { isPersistentSourceDriver, isPersistentSourceSession, assertPersistentSource, persistentSourceClosed, type InstagramPersistentSourceDriver, type InstagramPersistentSourceSession } from './persistent-source.js';
import { isControlledLoginDriver, isControlledLoginSource, assertControlledLoginSource, type InstagramControlledLoginSourceDriver } from './controlled-login-source.js';
import { isAuthorizedMaterialDriver, isAuthorizedMaterialSource, assertAuthorizedMaterialSource, type InstagramAuthorizedMaterialSourceDriver } from './authorized-material-source.js';
type SourceSession = InstagramLeasedSession | InstagramPersistentSourceSession;
type SourceDriver = InstagramPersistentSourceDriver | InstagramControlledLoginSourceDriver | InstagramAuthorizedMaterialSourceDriver;

declare const sourceBrand: unique symbol;
export type ClosedInstagramSource = Readonly<{ [sourceBrand]: true }>;
export type InstagramOwnedOpener = (lease: SessionLease, deadline: Deadline, intent: InstagramReadIntent, uncertain: () => void) => Promise<InstagramLeasedSession>;
interface SourceRecord { owner: InstagramPublication; material: AuthenticationMaterial; subject: string; consumed: boolean; captures: number }
type CommitSession = ClosedInstagramSource | InstagramLeasedSession;
function invalid(): never { throw new AppError('invalid_argument', 'Instagram 私有事务句柄、租约或完整意图不匹配'); }
function intentData(value: InstagramReadIntent): Readonly<InstagramReadIntent> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid();
  const copy: Record<string, unknown> = {};
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string' || !['purpose', 'keyword', 'continuation'].includes(key)) return invalid();
    const d = Object.getOwnPropertyDescriptor(value, key); if (!d || !('value' in d) || !d.enumerable) return invalid(); copy[key] = d.value;
  }
  if (copy.purpose !== 'identity-only') return invalid(); validateKeywordInput(copy.keyword as string);
  if (copy.continuation !== undefined) {
    const input = copy.continuation; if (!input || typeof input !== 'object' || Array.isArray(input)) return invalid();
    const c: Record<string, unknown> = {}; for (const key of Reflect.ownKeys(input)) { if (typeof key !== 'string') return invalid(); const d = Object.getOwnPropertyDescriptor(input, key); if (!d || !('value' in d) || !d.enumerable) return invalid(); c[key] = d.value; }
    validateKeywordLocator(c, copy.keyword as string); copy.continuation = Object.freeze({ v: c.v, kind: c.kind, keyword: c.keyword, after: c.after, searchSession: c.searchSession, serpSession: c.serpSession });
  }
  return Object.freeze({ purpose: 'identity-only', keyword: copy.keyword, ...(copy.continuation !== undefined ? { continuation: copy.continuation } : {}) }) as Readonly<InstagramReadIntent>;
}
function freeze<T>(value: T): T { if (value && typeof value === 'object') { for (const item of Object.values(value)) freeze(item); Object.freeze(value); } return value; }
function claim<T>(own: (p: Promise<T>) => void, run: () => T | PromiseLike<T>): Promise<T> {
  let yes!: (value: T | PromiseLike<T>) => void, no!: (error: unknown) => void;
  const p = new Promise<T>((resolve, reject) => { yes = resolve; no = reject; }); own(p);
  try { yes(run()); } catch (error) { no(error); } return p;
}
function closed(session: InstagramLeasedSession): boolean { const f = session.resourceFacts; return f.childExit && f.childClose && f.contextClose && f.browserDisconnected; }

/** Code-only assembly. No default registration, material/UID arguments, account API or public selector. */
export function createInstagramManagedComposer(deps: { open: InstagramOwnedOpener; cleanupMs?: number; source?: SourceDriver }) {
  if (!deps || typeof deps !== 'object' || Object.keys(deps).some(k => !['open', 'cleanupMs', 'source'].includes(k)) || typeof deps.open !== 'function') return invalid();
  if (deps.source !== undefined && !isPersistentSourceDriver(deps.source) && !isControlledLoginDriver(deps.source) && !isAuthorizedMaterialDriver(deps.source)) return invalid();
  const cleanupMs = deps.cleanupMs ?? 5000; if (!Number.isFinite(cleanupMs) || cleanupMs < 1 || cleanupMs > 10000) return invalid();
  const readStrategy = createVerifiedInstagramStrategy(async () => { throw new AppError('unsupported', 'Instagram 内容读不隐式发起认证发布'); });
  const records = new WeakMap<object, SourceRecord>(), leases = new WeakSet<object>();
  const begin = (lease: SessionLease, provided: Deadline, intent: InstagramReadIntent, signal: AbortSignal | undefined, reauthorization: boolean) => {
    assertSessionLease(lease, 'instagram'); const normalized = intentData(intent), deadline = sessionLeaseDeadline(lease, 'instagram') ?? provided;
    deadline.remaining(); if (deadline.remaining() > 180000 || leases.has(lease)) return invalid(); leases.add(lease);
    return new InstagramPublication(lease, deadline, normalized, signal, deps.open, readStrategy, records, cleanupMs, deps.source, reauthorization);
  };
  return Object.freeze({
    managedSearch: Object.freeze({ strategy: readStrategy, open: deps.open, cleanupMs }),
    begin(lease: SessionLease, provided: Deadline, intent: InstagramReadIntent, signal?: AbortSignal) {
      return begin(lease, provided, intent, signal, false);
    },
    /** Explicit human reauthorization only. A new source and independent fresh
     * target are still mandatory; a pending barrier is never removed by hand. */
    beginReauthorization(lease: SessionLease, provided: Deadline, intent: InstagramReadIntent, signal?: AbortSignal) { return begin(lease, provided, intent, signal, true); },
  });
}

/** One lease/intent, at most source + target, one absolute finalization allowance.
 * Caller must await finish() in finally; the original lifetime remains owned by the lease. */
class InstagramPublication {
  private source?: SourceSession; private target?: InstagramLeasedSession;
  private opening?: Promise<SourceSession>; private sealing?: Promise<ClosedInstagramSource>; private committing?: Promise<void>; private finishing?: Promise<void>;
  private pending = new Set<Promise<unknown>>(); private closes = new Map<SourceSession, Promise<void>>(); private closeSettled = new Set<SourceSession>(); private revision = 0;
  private stopped = false; private held = false; private grace?: Deadline; private timer?: NodeJS.Timeout; private cancel!: (e: AppError) => void;
  private readonly cancelled: Promise<never>; private end!: (e?: AppError) => void;
  private readonly key: string; private readonly counts = { opens: 0, sourceCaptures: 0, sourceNative: 0, sourceClosed: false, targetCaptures: 0, targetProbes: 0, targetClosed: false, cleanupStarts: 0, sourceHandleCaptures: 0 };
  private readonly abort = () => this.stop(new AppError('timeout', 'Instagram 私有事务已取消'));
  constructor(private lease: SessionLease, readonly deadline: Deadline, readonly intent: Readonly<InstagramReadIntent>, private signal: AbortSignal | undefined, private open: InstagramOwnedOpener, private readStrategy: AuthenticationStrategy<InstagramAuthSession>, private records: WeakMap<object, SourceRecord>, private cleanupMs: number, private sourceDriver?: SourceDriver, private reauthorization = false) {
    this.key = JSON.stringify(intent); this.cancelled = new Promise((_, reject) => { this.cancel = reject; }); void this.cancelled.catch(() => {});
    const lifetime = new Promise<void>((resolve, reject) => { this.end = e => e ? reject(e) : resolve(); });
    void leaseOperation(lease, 'instagram', () => lifetime).catch(() => {});
    this.timer = setTimeout(() => this.stop(new AppError('timeout', 'Instagram 私有事务原预算已耗尽')), deadline.remaining());
    signal?.addEventListener('abort', this.abort, { once: true }); if (signal?.aborted) this.abort();
  }
  get facts() { return Object.freeze({ ...this.counts, rootRetained: this.held }); }
  private scope(lease: SessionLease, intent: InstagramReadIntent): void { if (lease !== this.lease || JSON.stringify(intentData(intent)) !== this.key) return invalid(); assertSessionLease(lease, 'instagram'); }
  private check(): void { if (this.stopped || this.signal?.aborted) throw new AppError('timeout', 'Instagram 私有事务已停止'); assertSessionLease(this.lease, 'instagram'); this.deadline.remaining(); }
  private hold = () => { if (!this.held) { this.held = true; retainSessionLeaseRoot(this.lease, 'instagram'); } };
  private track<T>(run: () => T | PromiseLike<T>): Promise<T> { return claim(p => { this.revision++; this.pending.add(p); void p.then(() => this.pending.delete(p), () => this.pending.delete(p)); }, run); }
  private task<T>(run: () => Promise<T>): Promise<T> { this.check(); const original = this.track(run); return Promise.race([original, this.cancelled]).catch(error => { throw new AppError(error instanceof AppError ? error.code : 'internal', 'Instagram 私有source/target事务未安全完成'); }); }
  private close(session: SourceSession): Promise<void> {
    return this.closes.get(session) ?? claim(p => { this.closes.set(session, p); void p.then(() => this.closeSettled.add(session), () => this.closeSettled.add(session)); }, async () => {
      await session.close(); if (!(isPersistentSourceSession(session) ? persistentSourceClosed(session) : closed(session))) { this.hold(); throw new AppError('internal', 'Instagram 实际source或target未关闭'); }
      if (session === this.source) this.counts.sourceClosed = true; if (session === this.target) this.counts.targetClosed = true;
    });
  }
  private closeKnown(): void { for (const s of [this.source, this.target]) if (s) void this.close(s).catch(() => {}); }
  private stop(error?: AppError): void {
    if (this.stopped) return; this.stopped = true; this.grace = new Deadline(this.cleanupMs); this.counts.cleanupStarts++;
    if (this.timer) clearTimeout(this.timer); this.signal?.removeEventListener('abort', this.abort);
    if (error) { void leaseOperation(this.lease, 'instagram', async () => { throw error; }).catch(() => {}); }
    this.cancel(error ?? new AppError('timeout', 'Instagram 私有事务正在收尾')); this.closeKnown();
  }
  private fresh(session: InstagramLeasedSession): void {
    if (!(session instanceof InstagramLeasedSession) || session instanceof InstagramControlledLoginSession) return invalid();
    const f = session.freshFacts, r = session.resourceFacts;
    if (f.allCookies !== 0 || f.allOrigins !== 0 || f.pages !== 0 || f.workers !== 0 || !f.indexedDBObserved || !f.scopeBeforePage || r.childClose || r.contextClose || session.deadline !== this.deadline || JSON.stringify(session.intent) !== this.key) return invalid();
  }
  openSource(): Promise<SourceSession> {
    if (this.opening) return this.opening;
    return claim(p => { this.opening = p; }, () => this.task(async () => {
      this.counts.opens++; const session = this.sourceDriver ? await this.sourceDriver.openSource(this.lease, this.deadline, this.intent, this.hold, this.signal) : await this.open(this.lease, this.deadline, this.intent, this.hold); this.source = session;
      if (this.stopped) { await this.close(session); this.check(); } if (this.sourceDriver) { if (isAuthorizedMaterialDriver(this.sourceDriver)) { if (!isAuthorizedMaterialSource(session)) return invalid(); assertAuthorizedMaterialSource(session,this.lease,this.intent); } else if (isControlledLoginDriver(this.sourceDriver)) { if (!isControlledLoginSource(session)) return invalid(); assertControlledLoginSource(session,this.lease,this.intent); } else { if (!isPersistentSourceSession(session)) return invalid(); assertPersistentSource(session, this.lease, this.intent); } } else { if (!(session instanceof InstagramLeasedSession)) return invalid(); this.fresh(session); } return session;
    }));
  }
  sealSource(lease: SessionLease, session: SourceSession, intent: InstagramReadIntent): Promise<ClosedInstagramSource> {
    this.scope(lease, intent); if (!session || session !== this.source) return invalid();
    if (this.sealing) return this.sealing;
    return claim(p => { this.sealing = p; }, () => this.task(async () => {
      if (isAuthorizedMaterialSource(session)) { assertAuthorizedMaterialSource(session,this.lease,this.intent); } else if (isControlledLoginSource(session)) { assertControlledLoginSource(session,this.lease,this.intent); await (session as InstagramControlledLoginSession).restrictToTask(); this.check(); }
      const capture = () => session.runOwned(async () => { this.check(); this.counts.sourceCaptures++; return normalizeAuthenticationMaterial(selectInstagramCandidateCookies(await session.context.cookies('https://www.instagram.com'))); });
      const before = await capture(); this.check(); this.counts.sourceNative++;
      const read = await session.read(this.intent); const subject = keywordSubject(read); this.check(); const after = await capture(); this.check();
      if (!subject || authenticationMaterialProof(before) !== authenticationMaterialProof(after)) throw new AppError('internal', 'Instagram source实际材料或主体未确认');
      const material = normalizeAuthenticationMaterial({ ...after.state, subject });
      if (!(await this.readStrategy.inspector.inspect(material)).valid) throw new AppError('internal', 'Instagram source候选材料未通过检查');
      await this.close(session); this.check();
      const handle = Object.freeze(Object.create(null)) as ClosedInstagramSource;
      this.records.set(handle, { owner: this, material: freeze(material), subject, consumed: false, captures: 0 }); return handle;
    }));
  }
  commit(lease: SessionLease, handle: ClosedInstagramSource, intent: InstagramReadIntent): Promise<void> {
    this.scope(lease, intent); const record = handle && typeof handle === 'object' ? this.records.get(handle) : undefined;
    if (!record || record.owner !== this || record.consumed || !this.counts.sourceClosed) return invalid(); record.consumed = true;
    const target = (value: CommitSession): InstagramLeasedSession => { if (value !== this.target || !(value instanceof InstagramLeasedSession)) return invalid(); return value; };
    const strategy: AuthenticationStrategy<CommitSession> = {
      inspector: this.readStrategy.inspector,
      probePrincipal:async value=>this.readStrategy.probePrincipal?.(target(value))??null,
      capture: async value => {
        this.check(); if (value === handle) { if (++record.captures !== 1) return invalid(); this.counts.sourceHandleCaptures++; return normalizeAuthenticationMaterial(record.material.state).state; }
        const s = target(value); return s.runOwned(async () => { this.check(); this.counts.targetCaptures++; const actual = await this.readStrategy.capture(s); this.check(); return actual; });
      },
      restore: async (value, material) => { const s = target(value); await s.runOwned(async () => { this.check(); await this.readStrategy.restore(s, material); this.check(); }); },
      openVerification: async () => {
        this.check(); if (!this.counts.sourceClosed || this.target || this.counts.opens !== 1) return invalid(); this.counts.opens++;
        const s = await this.open(this.lease, this.deadline, this.intent, this.hold); this.target = s;
        if (this.stopped) { await this.close(s); this.check(); } this.fresh(s);
        if (s === this.source || s.context === this.source!.context || s.browser === this.source!.browser) return invalid(); return s;
      },
      probe: async value => { const s = target(value); return s.runOwned(async () => { this.check(); this.counts.targetProbes++; const native = s.read(this.intent); const valid = await this.readStrategy.probe(s); const subject = keywordSubject(await native); this.check(); return valid === true && !!subject && subject === record.subject; }); },
      // A verified close must stay successful during cancellation cleanup. Core
      // checks the original lease/deadline before publication; abort marks it failed.
      closeVerification: async value => { await this.close(target(value)); },
    };
    return claim(p => { this.committing = p; }, () => this.task(() => (this.reauthorization ? commitOrRecoverStrategySession : commitStrategySession)(this.lease, 'instagram', strategy, handle)));
  }
  finish(): Promise<void> {
    if (this.finishing) return this.finishing;
    return claim(p => { this.finishing = p; }, async () => {
      this.stop(this.pending.size ? new AppError('timeout', 'Instagram 私有事务未完成即收尾') : undefined);
      let timer: NodeJS.Timeout | undefined;
      const drain = (async () => {
        for (;;) { this.closeKnown(); await Promise.allSettled([...this.pending, ...this.closes.values()]); const revision = this.revision; await new Promise<void>(resolve => setImmediate(resolve)); if (!this.pending.size && revision === this.revision) break; }
        if (this.held) throw Error('owner-uncertain'); const results = await Promise.allSettled(this.closes.values()); if (results.some(r => r.status === 'rejected')) throw new AppError('internal', 'Instagram SDK已结束但关闭操作失败');
      })();
      try {
        // Once every original and close is observed settled, an expired allowance
        // is not evidence of a live resource; do not manufacture a false hold.
        if (!this.held && !this.pending.size && [...this.closes.keys()].every(s => this.closeSettled.has(s))) await drain;
        else await Promise.race([drain, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(Error('original-operation-pending')), this.grace!.remaining()); })]);
        this.end();
      }
      catch (error) { if (!(error instanceof AppError) || this.held) this.hold(); const failure = new AppError('internal', this.held ? 'Instagram 原source/target/事务未结束，保留根锁' : 'Instagram SDK已结束但操作失败'); this.end(failure); throw failure; }
      finally { if (timer) clearTimeout(timer); }
    });
  }
}
