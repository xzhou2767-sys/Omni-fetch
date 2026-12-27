import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createDecipheriv, createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type { Cookie } from 'playwright';
import { AppError } from '../../core/errors.js';
import { Deadline } from '../../core/deadline.js';
import { config, browserProfileDir } from '../../core/config.js';
import { withSessionLease, assertSessionLease, assertProfileUsable, sessionLeaseDeadline, type SessionLease } from '../../core/session.js';
import { InstagramLeasedSession, createInstagramAuthorizedMaterialOpener, createInstagramLocalAuthorizedMaterialOpener, type InstagramLocalFixture, type InstagramLocalOpenerDependencies, type InstagramLeasedOpenerDependencies } from './leased-opener.js';
import type { InstagramReadIntent, InstagramSessionReader } from './verified-auth.js';

export interface InstagramAuthorizedMaterialSourceDriver {
  readonly capabilities: Readonly<{ role: 'authorized-material-source'; productionReady: false; source: 'readonly-local-profile-cookie-import' | 'local-synthetic-material'; authScope: 'explicit-user-authorized-local-profile' | 'local-synthetic-only'; child: 'exit-and-close-required'; manualWait: 'none' }>;
  withLease<T>(task: (lease: SessionLease) => Promise<T>, deadline: Deadline): Promise<T>;
  openSource(lease: SessionLease, deadline: Deadline, intent: InstagramReadIntent, uncertain: () => void, signal?: AbortSignal): Promise<InstagramLeasedSession>;
}
const drivers = new WeakSet<object>(), issued = new WeakMap<object, { lease: SessionLease; intent: string }>();
export function isAuthorizedMaterialDriver(value: unknown): value is InstagramAuthorizedMaterialSourceDriver { return !!value && typeof value === 'object' && drivers.has(value); }
export function isAuthorizedMaterialSource(value: unknown): value is InstagramLeasedSession { return !!value && typeof value === 'object' && issued.has(value); }
export function assertAuthorizedMaterialSource(session: InstagramLeasedSession, lease: SessionLease, intent: InstagramReadIntent): void {
  const record = issued.get(session); assertSessionLease(lease, 'instagram');
  if (!record || record.lease !== lease || record.intent !== JSON.stringify(intent) || session.deadline !== (sessionLeaseDeadline(lease, 'instagram') ?? session.deadline)) throw new AppError('invalid_argument', '授权材料source capability不属于当前lease/完整intent');
}
function localNamespace(): void { const d = path.resolve(config.dataDir); if (!path.basename(d).startsWith('f07f-authorized-material-') || path.resolve(process.env.TEMP ?? '') !== d || path.resolve(process.env.TMP ?? '') !== d) throw new AppError('unsupported', '授权材料本地控制只接受自有临时namespace'); }
const candidateNames = ['sessionid', 'csrftoken', 'ds_user_id'] as const;
const PS_DECRYPT_KEY = `$j = Get-Content -Raw -LiteralPath $env:F07F_LOCAL_STATE | ConvertFrom-Json
$b = [Convert]::FromBase64String($j.os_crypt.encrypted_key)
if ($b[0] -ne 68 -or $b[1] -ne 80 -or $b[2] -ne 65 -or $b[3] -ne 80 -or $b[4] -ne 73) { throw 'not-dpapi' }
Add-Type -AssemblyName System.Security
$k = [System.Security.Cryptography.ProtectedData]::Unprotect($b[5..($b.Length-1)], $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)
[Convert]::ToBase64String($k)`;
function dpapiKey(profile: string): Buffer {
  try {
    const localState = path.join(profile, 'Local State');
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', PS_DECRYPT_KEY], { env: { ...process.env, F07F_LOCAL_STATE: localState }, encoding: 'utf8', windowsHide: true, timeout: 15000 });
    const key = Buffer.from(out.trim(), 'base64'); if (key.length !== 32) throw Error('bad-key'); return key;
  } catch { throw new AppError('unsupported', '本地profile Cookie解密不可用，未启动浏览器'); }
}
function decryptChromeCookie(value: Uint8Array, key: Buffer, hostKey: string): string {
  try {
    const enc = Buffer.from(value); if (enc.length < 3 + 12 + 16 || enc.subarray(0, 3).toString() !== 'v10') throw Error('unsupported-format');
    const nonce = enc.subarray(3, 15), tag = enc.subarray(enc.length - 16), data = enc.subarray(15, enc.length - 16);
    const d = createDecipheriv('aes-256-gcm', key, nonce); d.setAuthTag(tag);
    const plain = Buffer.concat([d.update(data), d.final()]);
    // Recent Chromium prefixes the plaintext with SHA-256(host_key). Strip only when
    // the prefix proves the cookie's domain; an older/plain value must be printable.
    const expected = createHash('sha256').update(hostKey).digest();
    if (plain.length >= 32 && plain.subarray(0, 32).equals(expected)) return plain.subarray(32).toString('utf8');
    const text = plain.toString('utf8'); if (!/^[\x20-\x7e]*$/.test(text)) throw Error('unrecognized-plaintext');
    return text;
  } catch { throw new AppError('unsupported', '本地profile Cookie加密格式不支持'); }
}
function expiry(expiresUtc: unknown, hasExpires: unknown): number {
  if (Number(hasExpires) !== 1) return -1;
  const raw = String(expiresUtc ?? '0'); if (!/^[0-9]+$/.test(raw)) return -1;
  const micros = BigInt(raw); if (micros <= 0n) return -1;
  return Number(micros / 1000000n - 11644473600n);
}
function sameSite(value: unknown): 'Strict' | 'Lax' | 'None' | undefined { const n = Number(value); return n === 2 ? 'Strict' : n === 1 ? 'Lax' : n === 0 ? 'None' : undefined; }
/** Read-only local metadata/material import. Values stay in memory; no logging or file export. */
export function readInstagramProfileCookies(profile = browserProfileDir('instagram')): Readonly<{ cookies: Cookie[] }> {
  let db: DatabaseSync | undefined;
  try {
    const cookiesPath = path.join(profile, 'Default', 'Network', 'Cookies');
    let localStateKey: Buffer | undefined;
    db = new DatabaseSync(cookiesPath, { readOnly: true });
    const rows = db.prepare("SELECT host_key,name,value,encrypted_value,path,CAST(expires_utc AS TEXT) AS expires_utc_text,has_expires,is_secure,is_httponly,samesite FROM cookies WHERE host_key IN ('.instagram.com','www.instagram.com','instagram.com') ORDER BY name").all() as any[];
    const cookies: Cookie[] = [];
    for (const row of rows) {
      let value = typeof row.value === 'string' ? row.value : '';
      if (!value) {
        const encrypted = row.encrypted_value; if (!(encrypted instanceof Uint8Array) || !encrypted.length) continue;
        if (!localStateKey) localStateKey = dpapiKey(profile);
        value = decryptChromeCookie(encrypted, localStateKey, String(row.host_key));
      }
      if (!value) continue;
      const ss = sameSite(row.samesite);
      const cookie: Cookie = { name: String(row.name), value, domain: String(row.host_key), path: String(row.path), expires: expiry(row.expires_utc_text, row.has_expires), httpOnly: Number(row.is_httponly) === 1, secure: Number(row.is_secure) === 1, sameSite: ss ?? 'Lax' };
      if (!['.instagram.com', 'www.instagram.com', 'instagram.com'].includes(cookie.domain) || cookie.path !== '/') continue;
      cookies.push(cookie);
    }
    const byName = new Map(cookies.map(cookie => [cookie.name, cookie]));
    for (const name of candidateNames) if (!byName.has(name) || !byName.get(name)!.value) throw new AppError('login_required', '本地Instagram profile没有完整可用的会话Cookie');
    const session = byName.get('sessionid')!; if (session.expires !== -1 && session.expires * 1000 <= Date.now()) throw new AppError('login_required', '本地Instagram sessionid已过期，未启动新浏览器');
    return Object.freeze({ cookies });
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError('unsupported', '本地profile Cookies只读读取失败，未输出材料');
  } finally { try { db?.close(); } catch { /* closed */ } }
}
type OpenFactory = (material: Readonly<{ cookies: Cookie[] }>) => ((lease: SessionLease, deadline: Deadline, intent: InstagramReadIntent, uncertain: () => void) => Promise<InstagramLeasedSession>);
function materialDriver(openFactory: OpenFactory, local: boolean, reauthorization = false): InstagramAuthorizedMaterialSourceDriver {
  const profile = browserProfileDir('instagram'), admitted = new WeakSet<object>(); let used = false;
  const driver: InstagramAuthorizedMaterialSourceDriver = Object.freeze({
    capabilities: Object.freeze({ role: 'authorized-material-source' as const, productionReady: false as const, source: local ? 'local-synthetic-material' as const : 'readonly-local-profile-cookie-import' as const, authScope: local ? 'local-synthetic-only' as const : 'explicit-user-authorized-local-profile' as const, child: 'exit-and-close-required' as const, manualWait: 'none' as const }),
    withLease<T>(task: (lease: SessionLease) => Promise<T>, deadline: Deadline) {
      if (local) localNamespace();
      if (used) throw new AppError('invalid_argument', '每个授权材料grant只允许一个原lease，不重试/续租'); used = true;
      if (deadline.remaining() > 180000) throw new AppError('invalid_argument', '授权材料与publication合用原180s上限，不延期');
      return withSessionLease('instagram', async lease => { admitted.add(lease); try { return await task(lease); } finally { admitted.delete(lease); } }, deadline, { instagram: profile });
    },
    async openSource(lease: SessionLease, provided: Deadline, intent: InstagramReadIntent, uncertain: () => void) {
      if (local) localNamespace(); assertSessionLease(lease, 'instagram');
      if (!admitted.has(lease) || intent.purpose !== 'identity-only') throw new AppError('invalid_argument', '授权材料源只接受本driver的default lease及identity-only意图');
      // Only an explicit reauthorization operation may inspect the dedicated
      // human profile after local revocation/pending. It never reads a saved F03
      // generation; a new source and independent target must still verify it.
      if (!reauthorization) await assertProfileUsable(profile);
      const material = readInstagramProfileCookies(profile);
      const open = openFactory(material);
      let session: InstagramLeasedSession;
      try { session = await open(lease, sessionLeaseDeadline(lease, 'instagram') ?? provided, intent, uncertain); }
      catch (error) { throw error instanceof AppError ? error : new AppError('internal', '授权材料源启动未完成'); }
      if (!(session instanceof InstagramLeasedSession)) throw new AppError('internal', '授权材料源session角色不匹配');
      issued.set(session, { lease, intent: JSON.stringify(intent) }); return session;
    },
  });
  drivers.add(driver); return driver;
}
/** Fixed default profile path; no public path/UID/JSON/URL. */
export function createInstagramAuthorizedMaterialSourceDriver(deps: InstagramLeasedOpenerDependencies = {}) {
  if (arguments.length > 1) throw new AppError('invalid_argument', '授权材料源不接受公共path/UID/JSON/URL');
  return materialDriver(material => createInstagramAuthorizedMaterialOpener(material, deps), false);
}
/** Explicit CLI reauthorization, never called by ordinary reads/probes. The
 * profile is still the single fixed dedicated default path under its F03 lock. */
export function createInstagramReauthorizationMaterialSourceDriver() {
  if (arguments.length) throw new AppError('invalid_argument', '重新授权不接受材料、路径或URL');
  return materialDriver(material => createInstagramAuthorizedMaterialOpener(material), false, true);
}
/** Local synthetic profile/material control only; literal-loopback fixture, no IG. */
export function createInstagramLocalAuthorizedMaterialSourceDriver(options: { fixture: InstagramLocalFixture; reader: InstagramSessionReader; deps?: InstagramLocalOpenerDependencies }): InstagramAuthorizedMaterialSourceDriver {
  localNamespace();
  if (!options || Object.keys(options).some(k => !['fixture', 'reader', 'deps'].includes(k)) || typeof options.reader !== 'function') throw new AppError('invalid_argument', '本地授权材料source字段无效');
  const deps = { ...(options.deps ?? {}), reader: options.reader };
  return materialDriver(material => createInstagramLocalAuthorizedMaterialOpener(options.fixture, material, deps), true);
}
