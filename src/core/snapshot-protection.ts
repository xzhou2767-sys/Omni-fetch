import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { lstat, readFile } from 'node:fs/promises';
import type { JsonValue } from './generation.js';

export type SnapshotProtectionMode = 'win-dpapi-current-user' | 'filesystem-only';

export interface SnapshotProtectionMetadata {
  readonly schemaVersion: 1;
  readonly protection: SnapshotProtectionMode;
  readonly bindingDomain: string;
  readonly sha256: string;
  readonly updatedAt: string;
  readonly protectionNote?: string;
}

export interface ProtectedSnapshotEnvelope extends SnapshotProtectionMetadata {
  readonly ciphertext?: string;
  readonly payload?: JsonValue;
}

export interface SnapshotProtectionProvider {
  readonly platform: NodeJS.Platform;
  protect(plaintextUtf8: string): Promise<string>;
  unprotect(ciphertextBase64: string): Promise<string>;
}

const HASH = /^[a-f0-9]{64}$/;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const DOMAIN = /^[a-z0-9][a-z0-9._-]{0,127}$/;

export const FILESYSTEM_ONLY_RISK_NOTE = 'Windows DPAPI 不可用或非 Windows 宿主；快照仅依赖本机文件系统权限，未加密。';

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function runPowerShellDpapi(action: 'protect' | 'unprotect', stdinBase64: string, timeoutMs = 15_000): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const script = action === 'protect'
      ? "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security; $b=[Convert]::FromBase64String([Console]::In.ReadToEnd().Trim()); $e=[System.Security.Cryptography.ProtectedData]::Protect($b,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser); [Console]::Out.Write([Convert]::ToBase64String($e))"
      : "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security; $b=[Convert]::FromBase64String([Console]::In.ReadToEnd().Trim()); $d=[System.Security.Cryptography.ProtectedData]::Unprotect($b,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser); [Console]::Out.Write([Convert]::ToBase64String($d))";
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
      finish(() => reject(new Error('dpapi timeout')));
    }, timeoutMs);
    timer.unref?.();
    child.stdout.on('data', chunk => stdout.push(Buffer.from(chunk)));
    child.stderr.on('data', chunk => stderr.push(Buffer.from(chunk)));
    child.once('error', error => finish(() => reject(error)));
    child.once('close', code => {
      if (code === 0) {
        const out = Buffer.concat(stdout).toString('utf8').trim();
        if (!out || !BASE64.test(out)) return finish(() => reject(new Error('invalid dpapi output')));
        return finish(() => resolve(out));
      }
      const errText = Buffer.concat(stderr).toString('utf8').trim();
      finish(() => reject(new Error(errText ? 'dpapi failed' : `dpapi exit ${code ?? 'unknown'}`)));
    });
    child.stdin.on('error', () => { /* handled via close/error */ });
    // Pass payload via stdin only — never command-line arguments.
    child.stdin.end(stdinBase64, 'utf8');
  });
}

export const defaultSnapshotProtectionProvider: SnapshotProtectionProvider = Object.freeze({
  platform: process.platform,
  async protect(plaintextUtf8: string): Promise<string> {
    if (process.platform !== 'win32') throw new Error('dpapi requires windows');
    const encoded = Buffer.from(plaintextUtf8, 'utf8').toString('base64');
    return runPowerShellDpapi('protect', encoded);
  },
  async unprotect(ciphertextBase64: string): Promise<string> {
    if (process.platform !== 'win32') throw new Error('dpapi requires windows');
    if (!ciphertextBase64 || !BASE64.test(ciphertextBase64)) throw new Error('invalid dpapi ciphertext');
    const plainBase64 = await runPowerShellDpapi('unprotect', ciphertextBase64);
    return Buffer.from(plainBase64, 'base64').toString('utf8');
  },
});

let activeProvider: SnapshotProtectionProvider = defaultSnapshotProtectionProvider;
const MAX_DPAPI_CACHE_ENTRIES = 32;
const dpapiCache = new WeakMap<SnapshotProtectionProvider, Map<string, string>>();

function providerCache(provider: SnapshotProtectionProvider): Map<string, string> {
  let map = dpapiCache.get(provider);
  if (!map) {
    map = new Map<string, string>();
    dpapiCache.set(provider, map);
  }
  return map;
}

function cacheDpapiPair(provider: SnapshotProtectionProvider, ciphertext: string, plaintext: string): void {
  const map = providerCache(provider);
  if (map.has(ciphertext)) map.delete(ciphertext);
  map.set(ciphertext, plaintext);
  while (map.size > MAX_DPAPI_CACHE_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
    else break;
  }
}

/** Clears the process-local verified ciphertext cache (used by tests to force cold DPAPI Unprotect). */
export function clearSnapshotProtectionCache(provider: SnapshotProtectionProvider = activeProvider): void {
  dpapiCache.delete(provider);
}

export function currentSnapshotProtectionProvider(): SnapshotProtectionProvider {
  return activeProvider;
}

/** Controlled testing / restricted-host injection seam; never accepts external user paths. */
export function setSnapshotProtectionProvider(provider: SnapshotProtectionProvider | undefined): void {
  activeProvider = provider ?? defaultSnapshotProtectionProvider;
}

export function isProtectedSnapshotEnvelope(value: unknown): value is ProtectedSnapshotEnvelope {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return record.schemaVersion === 1
    && (record.protection === 'win-dpapi-current-user' || record.protection === 'filesystem-only')
    && typeof record.bindingDomain === 'string'
    && typeof record.sha256 === 'string'
    && typeof record.updatedAt === 'string';
}

export function validateEnvelopeMetadata(value: unknown): SnapshotProtectionMetadata {
  if (!isProtectedSnapshotEnvelope(value)) throw new Error('protection: invalid envelope');
  const record = value as unknown as Record<string, unknown>;
  if (!DOMAIN.test(record.bindingDomain as string)) throw new Error('protection: invalid bindingDomain');
  if (!HASH.test(record.sha256 as string)) throw new Error('protection: invalid sha256');
  if (Number.isNaN(Date.parse(record.updatedAt as string))) throw new Error('protection: invalid updatedAt');
  const allowedKeys = record.protection === 'win-dpapi-current-user'
    ? new Set(['schemaVersion', 'protection', 'bindingDomain', 'sha256', 'updatedAt', 'ciphertext'])
    : new Set(['schemaVersion', 'protection', 'bindingDomain', 'sha256', 'updatedAt', 'protectionNote', 'payload']);
  if (Object.keys(record).some(key => !allowedKeys.has(key))) throw new Error('protection: unexpected envelope fields');
  if (record.protection === 'win-dpapi-current-user') {
    if (typeof record.ciphertext !== 'string' || !record.ciphertext || !BASE64.test(record.ciphertext)) throw new Error('protection: invalid ciphertext');
    if (Object.hasOwn(record, 'payload')) throw new Error('protection: encrypted envelope must not contain plaintext payload');
  } else {
    if (!Object.hasOwn(record, 'payload') || record.payload === null || typeof record.payload !== 'object' || Array.isArray(record.payload)) {
      throw new Error('protection: invalid fallback payload');
    }
    if (Object.hasOwn(record, 'ciphertext')) throw new Error('protection: fallback envelope must not contain ciphertext');
    if (record.protectionNote !== undefined && typeof record.protectionNote !== 'string') throw new Error('protection: invalid protectionNote');
  }
  return Object.freeze({
    schemaVersion: 1 as const,
    protection: record.protection as SnapshotProtectionMode,
    bindingDomain: record.bindingDomain as string,
    sha256: record.sha256 as string,
    updatedAt: record.updatedAt as string,
    ...(record.protection === 'filesystem-only'
      ? { protectionNote: typeof record.protectionNote === 'string' ? record.protectionNote : FILESYSTEM_ONLY_RISK_NOTE }
      : {}),
  });
}

/** Wraps canonical JSON snapshot bytes using Windows CurrentUser DPAPI when available.
 * If DPAPI is unavailable or fails on a restricted host, explicitly declares
 * protection="filesystem-only" with a risk note — never silently claims encryption. */
export async function wrapSnapshotEnvelope(
  canonicalPlaintext: string,
  options: { bindingDomain: string; provider?: SnapshotProtectionProvider; updatedAt?: string },
): Promise<{ envelope: ProtectedSnapshotEnvelope; metadata: SnapshotProtectionMetadata }> {
  const domain = options.bindingDomain;
  if (!DOMAIN.test(domain)) throw new Error('protection: invalid bindingDomain');
  const digest = sha256(canonicalPlaintext);
  const updatedAt = options.updatedAt ?? new Date().toISOString();
  const provider = options.provider ?? activeProvider;
  if (provider.platform === 'win32') {
    try {
      const ciphertext = await provider.protect(canonicalPlaintext);
      if (typeof ciphertext === 'string' && ciphertext.length > 0 && BASE64.test(ciphertext)) {
        const envelope: ProtectedSnapshotEnvelope = {
          schemaVersion: 1,
          protection: 'win-dpapi-current-user',
          bindingDomain: domain,
          sha256: digest,
          updatedAt,
          ciphertext,
        };
        const metadata = validateEnvelopeMetadata(envelope);
        cacheDpapiPair(provider, ciphertext, canonicalPlaintext);
        return { envelope, metadata };
      }
    } catch {
      // Fall through to explicit non-silent filesystem-only declaration below.
    }
  }
  const payload = JSON.parse(canonicalPlaintext) as JsonValue;
  const envelope: ProtectedSnapshotEnvelope = {
    schemaVersion: 1,
    protection: 'filesystem-only',
    bindingDomain: domain,
    sha256: digest,
    updatedAt,
    protectionNote: FILESYSTEM_ONLY_RISK_NOTE,
    payload,
  };
  return { envelope, metadata: validateEnvelopeMetadata(envelope) };
}

/** Unwraps an envelope and verifies canonical SHA-256 integrity; fails closed on any tamper. */
export async function unwrapSnapshotEnvelope(
  envelope: ProtectedSnapshotEnvelope,
  options: { provider?: SnapshotProtectionProvider } = {},
): Promise<{ plaintext: string; metadata: SnapshotProtectionMetadata }> {
  const metadata = validateEnvelopeMetadata(envelope);
  const provider = options.provider ?? activeProvider;
  let plaintext: string;
  if (metadata.protection === 'win-dpapi-current-user') {
    const ciphertext = envelope.ciphertext!;
    const cached = dpapiCache.get(provider)?.get(ciphertext);
    if (cached !== undefined && sha256(cached) === metadata.sha256) {
      plaintext = cached;
    } else {
      try {
        plaintext = await provider.unprotect(ciphertext);
      } catch {
        throw new Error('protection: dpapi decrypt failed');
      }
      if (sha256(plaintext) === metadata.sha256) {
        cacheDpapiPair(provider, ciphertext, plaintext);
      }
    }
  } else {
    plaintext = JSON.stringify(envelope.payload);
  }
  if (sha256(plaintext) !== metadata.sha256) throw new Error('protection: inner snapshot digest mismatch');
  return { plaintext, metadata };
}

/** Non-credential outer metadata inspection; never returns ciphertext or payload. */
export async function inspectSnapshotProtectionFile(filePath: string): Promise<
  | { kind: 'envelope'; metadata: SnapshotProtectionMetadata }
  | { kind: 'legacy-plaintext' }
> {
  const info = await lstat(filePath);
  if (!info.isFile() || info.isSymbolicLink()) throw new Error('protection: unsafe snapshot file');
  const raw = await readFile(filePath, 'utf8');
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { throw new Error('protection: invalid snapshot json'); }
  if (isProtectedSnapshotEnvelope(parsed)) {
    return { kind: 'envelope', metadata: validateEnvelopeMetadata(parsed) };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('protection: invalid snapshot object');
  return { kind: 'legacy-plaintext' };
}
