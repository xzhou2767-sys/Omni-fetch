import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { resolveAccount } from './accounts.js';
import { currentAccount } from './account-context.js';
import { AppError } from './errors.js';
import { extractMaterialPrincipalDigest } from './principal-digest.js';
import { checkLoginControl } from './login-control.js';

/** Sensitive internal data: never log, return in tool output, or persist in a cursor. */
export type AuthenticationJson = null | boolean | number | string | AuthenticationJson[] | { [key: string]: AuthenticationJson };
export interface AuthenticationMaterial {
  /** Playwright storageState, including origins/localStorage and any supported IndexedDB data. */
  state: { [key: string]: AuthenticationJson };
}

/** Canonicalize object key order only; array order and duplicate records are significant. */
function canonical(value: unknown, ancestors = new Set<object>()): AuthenticationJson {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isFinite(value) && !Object.is(value, -0)) return value;
  if (typeof value !== 'object' || value === null || ancestors.has(value)) throw new Error('invalid storage value');
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      if (Object.getPrototypeOf(value) !== Array.prototype || Reflect.ownKeys(value).length !== value.length + 1) throw new Error('invalid array');
      return Array.from({ length: value.length }, (_, i) => {
        const d = Object.getOwnPropertyDescriptor(value, String(i));
        if (!d || !('value' in d) || !d.enumerable) throw new Error('invalid element');
        return canonical(d.value, ancestors);
      });
    }
    if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) throw new Error('invalid object');
    const result: { [key: string]: AuthenticationJson } = Object.create(null);
    const keys = Reflect.ownKeys(value);
    if (keys.some(key => typeof key !== 'string')) throw new Error('invalid key');
    for (const key of (keys as string[]).sort()) {
      const d = Object.getOwnPropertyDescriptor(value, key)!;
      if (!('value' in d) || !d.enumerable) throw new Error('invalid property');
      result[key] = canonical(d.value, ancestors);
    }
    return result;
  } finally { ancestors.delete(value); }
}

/** Reject malformed storage instead of treating it as evidence of logout. */
export function normalizeAuthenticationMaterial(state: unknown): AuthenticationMaterial {
  try {
    const normalized = canonical(state);
    if (!normalized || Array.isArray(normalized) || typeof normalized !== 'object' ||
        !Array.isArray(normalized.cookies) || !Array.isArray(normalized.origins)) throw new Error('invalid storage state');
    return { state: normalized };
  } catch {
    // Never put a raw exception or credential into errors or logs.
    throw new AppError('internal', '认证材料格式无效，无法安全读取');
  }
}

/** Internal proof of complete canonical authentication state. Never expose or log it. */
export function authenticationMaterialProof(material: AuthenticationMaterial): string {
  return createHash('sha256').update('authentication-state-proof-v1\0').update(JSON.stringify(material.state), 'utf8').digest('hex');
}

/** Adapter owns validity, selection and binding semantics; this interface makes no Cookie assumption. */
export interface AuthenticationInspector<Evidence> {
  inspect(material: AuthenticationMaterial): Evidence | Promise<Evidence>;
}

/** Adapter-selected evidence is sensitive; it must not leave this internal boundary. */
export interface AuthenticationBindingEvidence { valid: boolean; bindingMaterial: unknown }
export interface AuthenticationBindingInspector extends AuthenticationInspector<AuthenticationBindingEvidence> {
  /** Stable, versioned adapter namespace; change when selection semantics change. */
  readonly bindingDomain: string;
}
export interface AuthenticationBinding { readonly valid: boolean; readonly bindingDigest: string | null }

/** Local evidence only, not a server login probe. Digest is sensitive internal metadata, not a secret-safe public identifier.
 * Caller must hold the account lock and match the final snapshot to an independently successful platform probe
 * before publishing a generation. Invalid, malformed or failed inspection must never publish credentials. */
export async function inspectAuthenticationMaterial(material: AuthenticationMaterial, inspector: AuthenticationBindingInspector): Promise<AuthenticationBinding> {
  try {
    if (typeof inspector.bindingDomain !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,127}$/.test(inspector.bindingDomain)) throw new Error('invalid domain');
    const evidence = await inspector.inspect(material);
    if (!evidence || typeof evidence.valid !== 'boolean') throw new Error('invalid evidence');
    if (!evidence.valid) return { valid: false, bindingDigest: null };
    const selected = canonical(evidence.bindingMaterial);
    const digest = createHash('sha256').update(JSON.stringify(['authentication-binding-v1', inspector.bindingDomain, selected]), 'utf8').digest('hex');
    return { valid: true, bindingDigest: digest };
  } catch {
    throw new AppError('internal', '无法安全检查认证材料');
  }
}

/** Platform-defined operations. openVerification must create a fresh isolated session; restore
 * must replace, not merge, authentication state. The adapter owns all browser-specific details.
 * Neither adapter errors nor material may be logged or returned to an external caller. */
export interface AuthenticationStrategy<Session> {
  readonly inspector: AuthenticationBindingInspector;
  /** Platform-specific necessary authentication projection for on-demand refresh. */
  refreshNeeded?(saved:AuthenticationMaterial,live:AuthenticationMaterial):boolean;
  capture(session: Session): Promise<unknown>;
  restore(session: Session, material: AuthenticationMaterial): Promise<void>;
  openVerification(): Promise<Session>;
  probe(session: Session): Promise<boolean>;
  closeVerification(session: Session): Promise<void>;
  /** Optional irreversible principal digest extracted from captured material. */
  principalDigest?(material: AuthenticationMaterial): string | null;
  /** Optional irreversible principal digest measured during an isolated live probe. */
  probePrincipal?(session: Session): Promise<string | null>;
}

/** Restores exact saved state into an isolated/new session and verifies the result locally.
 * Failure may leave target partially modified: the caller must discard it, never reuse it. */
export async function restoreAuthentication<Session>(strategy: AuthenticationStrategy<Session>, target: Session, snapshot: unknown): Promise<void> {
  try {
    const expected = normalizeAuthenticationMaterial(snapshot);
    const serialized = JSON.stringify(expected.state);
    if (!(await inspectAuthenticationMaterial(expected, strategy.inspector)).valid) throw new Error('invalid authentication');
    // A detached copy prevents the adapter from mutating the expected material.
    await strategy.restore(target, normalizeAuthenticationMaterial(JSON.parse(serialized)));
    const actual = await readAuthenticationMaterial(() => strategy.capture(target));
    if (JSON.stringify(actual.state) !== serialized) throw new Error('restore mismatch');
  } catch {
    throw new AppError('internal', '无法安全恢复认证材料');
  }
}

/** Caller holds the account lock and supplies a transactional commit that publishes only
 * this snapshot. Probe runs in a fresh restored session, not the candidate. Exact material
 * is checked again after the probe; verification cleanup must succeed before commit.
 * The callback is trusted to implement atomic publication and failure handling. */
export async function commitVerifiedAuthentication<Session>(strategy: AuthenticationStrategy<Session>, candidate: Session, commit: (snapshot: AuthenticationMaterial,positivePrincipal?:string) => Promise<void>, onUncertainResource?: () => void): Promise<void> {
  let isolated: Session | undefined;
  let opened = false;
  let opening = false;
  let closing = false;
  let snapshot: AuthenticationMaterial;
  try {
    checkLoginControl();
    snapshot = await readAuthenticationMaterial(() => strategy.capture(candidate));
    checkLoginControl();
    const serialized = JSON.stringify(snapshot.state);
    if (!(await inspectAuthenticationMaterial(snapshot, strategy.inspector)).valid) throw new Error('invalid authentication');
    checkLoginControl();
    opening = true;
    isolated = await strategy.openVerification();
    opening = false;
    opened = true;
    checkLoginControl();
    await restoreAuthentication(strategy, isolated, snapshot.state);
    checkLoginControl();
    if (await strategy.probe(isolated) !== true) throw new Error('verification failed');
    const positivePrincipal=await strategy.probePrincipal?.(isolated)??undefined;
    if(positivePrincipal!==undefined&&!/^[0-9a-f]{64}$/.test(positivePrincipal))throw new AppError('internal','正向主体摘要格式无效');
    checkLoginControl();
    const after = await readAuthenticationMaterial(() => strategy.capture(isolated!));
    if (JSON.stringify(after.state) !== serialized) throw new Error('verification changed snapshot');
    opened = false; // A failed close has uncertain effects; do not retry it.
    closing = true;
    await strategy.closeVerification(isolated);
    closing = false;
    // Never hand the adapter's objects to the publication callback.
    await commit(normalizeAuthenticationMaterial(JSON.parse(serialized)),positivePrincipal);
  } catch (error) {
    let cleanupFailed = false;
    if (opening || closing) onUncertainResource?.();
    if (opened) { try { await strategy.closeVerification(isolated!); } catch { cleanupFailed = true; onUncertainResource?.(); } }
    // Keep trusted operational classifications, but never propagate adapter text,
    // causes, or arbitrary retry metadata across the authentication boundary.
    if (!cleanupFailed && !opening && !closing && error instanceof AppError && ['login_required', 'network_error', 'rate_limited', 'risk_control', 'timeout'].includes(error.code)) {
      const retryAfterMs = typeof error.retryAfterMs === 'number' && Number.isFinite(error.retryAfterMs) && error.retryAfterMs >= 0 ? error.retryAfterMs : undefined;
      throw new AppError(error.code, '认证平台探测失败', { retryAfterMs });
    }
    throw new AppError('internal', '认证验证或提交失败');
  }
}

export interface SamePrincipalRefreshOptions {
  platform: string;
  expectedPrincipalDigest: string;
  observedPrincipalDigest?: string;
}

/** Verifies a naturally refreshed credential candidate under the four F09 R5 / F03 R9 gates:
 * 1) inspector structure valid, 2) strict principalDigest equality, 3) fresh isolated restore
 * + positive probe (and probed principal equality when supported), 4) confirmed close before commit.
 * Any failure preserves the previously published generation untouched. */
export async function verifySamePrincipalRefresh<Session>(
  strategy: AuthenticationStrategy<Session>,
  candidate: Session,
  options: SamePrincipalRefreshOptions,
  commit: (snapshot: AuthenticationMaterial, principalDigest: string) => Promise<void>,
  onUncertainResource?: () => void,
): Promise<void> {
  if (!options.expectedPrincipalDigest || typeof options.expectedPrincipalDigest !== 'string') {
    throw new AppError('invalid_argument', '缺少既有主体摘要，拒绝同主体自然续期');
  }
  let isolated: Session | undefined;
  let opened = false;
  let opening = false;
  let closing = false;
  try {
    // Gate 1: capture & inspector structural validity
    const snapshot = await readAuthenticationMaterial(() => strategy.capture(candidate));
    const serialized = JSON.stringify(snapshot.state);
    if (!(await inspectAuthenticationMaterial(snapshot, strategy.inspector)).valid) {
      throw new AppError('login_required', '续期候选认证材料不完整或无效');
    }
    // Gate 2: strict same-principal equality
    if (!strategy.probePrincipal) throw new AppError('unsupported', '平台未提供正向主体探测，拒绝自动续期');
    const materialPrincipal = options.observedPrincipalDigest ?? await strategy.probePrincipal(candidate);
    const materialIdentity = strategy.principalDigest?.(snapshot) ?? extractMaterialPrincipalDigest(options.platform, snapshot);
    if (!materialPrincipal || materialPrincipal !== options.expectedPrincipalDigest
        || materialIdentity !== null && materialIdentity !== materialPrincipal) {
      throw new AppError('login_required', '续期候选主体摘要与原授权主体不一致，拒绝提交');
    }
    // Gate 3: fresh isolated replacement restore + positive probe
    opening = true;
    isolated = await strategy.openVerification();
    opening = false;
    opened = true;
    await restoreAuthentication(strategy, isolated, snapshot.state);
    if (await strategy.probe(isolated) !== true) {
      throw new AppError('login_required', '续期候选在隔离环境中未通过正向探测');
    }
    const probedPrincipal = await strategy.probePrincipal(isolated);
    if (!probedPrincipal || probedPrincipal !== options.expectedPrincipalDigest) {
      throw new AppError('login_required', '隔离探测主体与原授权主体不一致，拒绝提交');
    }
    const after = await readAuthenticationMaterial(() => strategy.capture(isolated!));
    if (JSON.stringify(after.state) !== serialized) {
      throw new AppError('internal', '续期候选在隔离探测期间发生变更');
    }
    // Gate 4: confirmed resource close before atomic publication
    opened = false;
    closing = true;
    await strategy.closeVerification(isolated);
    closing = false;
    await commit(normalizeAuthenticationMaterial(JSON.parse(serialized)), materialPrincipal);
  } catch (error) {
    let cleanupFailed = false;
    if (opening || closing) onUncertainResource?.();
    if (opened) {
      try { await strategy.closeVerification(isolated!); }
      catch { cleanupFailed = true; onUncertainResource?.(); }
    }
    if (!cleanupFailed && !opening && !closing && error instanceof AppError && ['login_required', 'network_error', 'rate_limited', 'risk_control', 'timeout', 'invalid_argument', 'unsupported'].includes(error.code)) {
      const retryAfterMs = typeof error.retryAfterMs === 'number' && Number.isFinite(error.retryAfterMs) && error.retryAfterMs >= 0 ? error.retryAfterMs : undefined;
      throw new AppError(error.code, error.message, { retryAfterMs });
    }
    throw new AppError('internal', '同主体自然续期校验或提交失败');
  }
}

/** Compare the complete captured state, treating an absent IndexedDB list as an empty one.
 * Playwright's setStorageState may materialize `indexedDB: []` on origins that had none. */
export function authenticationStatesEqual(left: unknown, right: unknown): boolean {
  try {
    const normalize = (value: unknown): string => {
      const state = normalizeAuthenticationMaterial(value).state;
      const cookies = (state.cookies as AuthenticationJson[]).map(cookie => JSON.stringify(cookie)).sort();
      const origins = (state.origins as AuthenticationJson[]).map(origin => {
        if (!origin || Array.isArray(origin) || typeof origin !== 'object') throw new Error('invalid origin');
        const { indexedDB, localStorage, ...rest } = origin as { [key: string]: AuthenticationJson };
        if (!Array.isArray(localStorage)) throw new Error('invalid localStorage');
        return { ...rest, localStorage: localStorage.map(item => JSON.stringify(item)).sort(), ...(Array.isArray(indexedDB) && indexedDB.length > 0 ? { indexedDB } : {}) };
      }).sort((a, b) => String((a as { origin?: unknown }).origin).localeCompare(String((b as { origin?: unknown }).origin)));
      return JSON.stringify({ ...state, cookies, origins });
    };
    return normalize(left) === normalize(right);
  } catch { return false; }
}

/** Internal reader injection also permits non-file material sources without exposing profile paths. */
export async function readAuthenticationMaterial(readState: () => Promise<unknown>): Promise<AuthenticationMaterial> {
  let state: unknown;
  try { state = await readState(); }
  catch { throw new AppError('internal', '无法读取认证材料'); }
  return normalizeAuthenticationMaterial(state);
}

/** Active session snapshot. IndexedDB requires a Playwright version supporting this option. */
export async function readActiveAuthenticationMaterial(context: { storageState(options: { indexedDB: boolean }): Promise<unknown> }): Promise<AuthenticationMaterial> {
  return readAuthenticationMaterial(() => context.storageState({ indexedDB: true }));
}

/** Reads only the registered account slot; this does not probe server-side login state. */
export async function readLocalAuthenticationMaterial(platform: string, account = currentAccount()): Promise<AuthenticationMaterial> {
  const resolved = resolveAccount(platform, account);
  return readAuthenticationMaterial(async () => JSON.parse(await readFile(path.join(resolved.profileDir, 'storage-state.json'), 'utf8')) as unknown);
}
