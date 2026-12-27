import { createHash, randomBytes } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  inspectSnapshotProtectionFile,
  isProtectedSnapshotEnvelope,
  unwrapSnapshotEnvelope,
  wrapSnapshotEnvelope,
  type SnapshotProtectionMetadata,
  type SnapshotProtectionMode,
  type SnapshotProtectionProvider,
} from './snapshot-protection.js';

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
export type SnapshotValidator = (snapshot: Readonly<JsonValue>) => boolean | Promise<boolean>;
export interface PreparedGeneration {
  readonly id: string;
  readonly sha256: string;
  readonly protection?: SnapshotProtectionMode | 'legacy-plaintext';
  readonly metadata?: SnapshotProtectionMetadata;
}
export interface PrepareGenerationOptions {
  /** When true, wraps snapshot.json using Windows CurrentUser DPAPI (or explicit filesystem-only fallback). */
  protect?: boolean;
  bindingDomain?: string;
  provider?: SnapshotProtectionProvider;
}
export interface ReadGenerationOptions {
  provider?: SnapshotProtectionProvider;
}
export interface GenerationRecord {
  id: string;
  snapshot: JsonValue;
  protection: SnapshotProtectionMode | 'legacy-plaintext';
  metadata?: SnapshotProtectionMetadata;
}
const ID = /^[a-f0-9]{32}$/;
const HASH = /^[a-f0-9]{64}$/;
const hash = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
const fail = (message: string): never => { throw new Error('generation: ' + message); };

// Only JSON trees are accepted: no getters, holes, aliases, prototypes or lossy values.
function checkJson(value: unknown, seen = new Set<object>()): asserts value is JsonValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
  if (typeof value === 'number' && Number.isFinite(value) && !Object.is(value, -0)) return;
  if (typeof value !== 'object' || seen.has(value)) fail('invalid JSON tree');
  const obj = value as object;
  seen.add(obj);
  if (Array.isArray(obj)) {
    if (Object.getPrototypeOf(obj) !== Array.prototype || Reflect.ownKeys(obj).length !== obj.length + 1) fail('invalid array');
    for (let i = 0; i < obj.length; i++) {
      const d = Object.getOwnPropertyDescriptor(obj, String(i));
      if (!d || !('value' in d) || !d.enumerable) fail('invalid array element');
      checkJson(d!.value, seen);
    }
  } else {
    if (Object.getPrototypeOf(obj) !== Object.prototype && Object.getPrototypeOf(obj) !== null) fail('invalid object');
    for (const key of Reflect.ownKeys(obj)) {
      if (typeof key !== 'string') fail('invalid key');
      const d = Object.getOwnPropertyDescriptor(obj, key)!;
      if (!('value' in d) || !d.enumerable) fail('invalid property');
      checkJson(d.value, seen);
    }
  }
  seen.delete(obj);
}
function freeze(value: JsonValue): JsonValue {
  if (value && typeof value === 'object') { for (const v of Object.values(value)) freeze(v); Object.freeze(value); }
  return value;
}
async function validate(text: string, validator: SnapshotValidator): Promise<JsonValue> {
  if (typeof validator !== 'function') fail('validator required');
  let value: unknown;
  try { value = JSON.parse(text); } catch { return fail('invalid JSON'); }
  checkJson(value);
  if (value === null || Array.isArray(value) || typeof value !== 'object') fail('snapshot must be an object');
  if (JSON.stringify(value) !== text) fail('noncanonical JSON');
  freeze(value);
  if (await validator(value) !== true) fail('snapshot validation failed');
  return value;
}
async function directory(p: string): Promise<void> {
  const s = await lstat(p);
  if (!s.isDirectory() || s.isSymbolicLink()) fail('unsafe directory');
}
async function regular(p: string): Promise<void> {
  const s = await lstat(p);
  if (!s.isFile() || s.isSymbolicLink()) fail('unsafe file');
}
function validPrepared(p: PreparedGeneration): void {
  if (!p || typeof p.id !== 'string' || typeof p.sha256 !== 'string' || !ID.test(p.id) || !HASH.test(p.sha256)) fail('invalid generation identity');
}
async function snapshot(
  root: string,
  p: PreparedGeneration,
  validator: SnapshotValidator,
  pending: boolean,
  options: ReadGenerationOptions = {},
): Promise<{ snapshot: JsonValue; protection: SnapshotProtectionMode | 'legacy-plaintext'; metadata?: SnapshotProtectionMetadata }> {
  validPrepared(p);
  await directory(root);
  const dir = path.join(root, p.id);
  await directory(dir);
  const names = (await readdir(dir)).sort();
  const expected = pending ? ['pending', 'snapshot.json'] : ['snapshot.json'];
  if (JSON.stringify(names) !== JSON.stringify(expected)) fail('pending or unexpected generation contents');
  if (pending) { await regular(path.join(dir, 'pending')); if (await readFile(path.join(dir, 'pending'), 'utf8') !== p.id) fail('invalid pending marker'); }
  const file = path.join(dir, 'snapshot.json');
  await regular(file);
  const text = await readFile(file, 'utf8');
  if (hash(text) !== p.sha256) fail('snapshot digest mismatch');
  let outer: unknown;
  try { outer = JSON.parse(text); } catch { return fail('invalid JSON'); }
  if (isProtectedSnapshotEnvelope(outer)) {
    if (JSON.stringify(outer) !== text) fail('noncanonical JSON');
    const unwrapped = await unwrapSnapshotEnvelope(outer, { provider: options.provider });
    const value = await validate(unwrapped.plaintext, validator);
    return { snapshot: value, protection: unwrapped.metadata.protection, metadata: unwrapped.metadata };
  }
  return { snapshot: await validate(text, validator), protection: 'legacy-plaintext' };
}
/** Caller holds the root lock throughout prepare/publish/read and supplies trusted domain validation.
 * Validation is a caller assertion, not cryptographic attestation. Root and ancestors must be
 * trusted against concurrent filesystem mutation; this module is not a hostile-writer sandbox.
 * Atomic rename provides visibility, not power-loss durability (no directory fsync). */
export async function prepareGeneration(
  root: string,
  input: unknown,
  validator: SnapshotValidator,
  options: PrepareGenerationOptions = {},
): Promise<PreparedGeneration> {
  await directory(root);
  checkJson(input);
  const text = JSON.stringify(input);
  if (text === undefined) fail('invalid snapshot');
  await validate(text, validator);
  let diskText = text;
  let protection: SnapshotProtectionMode | 'legacy-plaintext' = 'legacy-plaintext';
  let metadata: SnapshotProtectionMetadata | undefined;
  if (options.protect) {
    const wrapped = await wrapSnapshotEnvelope(text, {
      bindingDomain: options.bindingDomain ?? 'omni.generation.v1',
      provider: options.provider,
    });
    diskText = JSON.stringify(wrapped.envelope);
    protection = wrapped.metadata.protection;
    metadata = wrapped.metadata;
  }
  const id = randomBytes(16).toString('hex');
  const dir = path.join(root, id);
  await mkdir(dir, { mode: 0o700 });
  await writeFile(path.join(dir, 'pending'), id, { flag: 'wx', mode: 0o600 });
  await writeFile(path.join(dir, 'snapshot.json'), diskText, { flag: 'wx', mode: 0o600 });
  return Object.freeze({ id, sha256: hash(diskText), ...(options.protect ? { protection, metadata } : {}) });
}
/** Revalidate the exact staged bytes using a caller-provided proof before changing the pointer. */
export async function publishGeneration(
  root: string,
  prepared: PreparedGeneration,
  validator: SnapshotValidator,
  beforePointerSwap?: () => void,
  options: ReadGenerationOptions = {},
): Promise<void> {
  await snapshot(root, prepared, validator, true, options);
  const dir = path.join(root, prepared.id);
  await unlink(path.join(dir, 'pending'));
  await snapshot(root, prepared, validator, false, options);
  const temp = path.join(root, '.manifest-' + randomBytes(16).toString('hex') + '.tmp');
  await writeFile(temp, JSON.stringify({ version: 1, id: prepared.id, sha256: prepared.sha256 }), { flag: 'wx', mode: 0o600 });
  beforePointerSwap?.();
  await rename(temp, path.join(root, 'manifest.json'));
}
/** Missing manifest means no published generation; all malformed or interrupted states fail closed. */
export async function readGeneration(
  root: string,
  validator: SnapshotValidator,
  options: ReadGenerationOptions = {},
): Promise<GenerationRecord | null> {
  await directory(root);
  const file = path.join(root, 'manifest.json');
  try { await regular(file); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
  const text = await readFile(file, 'utf8');
  let value: unknown;
  try { value = JSON.parse(text); } catch { return fail('invalid manifest'); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('invalid manifest');
  const m = value as Record<string, unknown>;
  if (Object.keys(m).sort().join(',') !== 'id,sha256,version' || m.version !== 1 || typeof m.id !== 'string' || typeof m.sha256 !== 'string') fail('invalid manifest');
  if (JSON.stringify({ version: 1, id: m.id, sha256: m.sha256 }) !== text) fail('noncanonical manifest');
  const p = { id: m.id as string, sha256: m.sha256 as string };
  const loaded = await snapshot(root, p, validator, false, options);
  return { id: p.id, snapshot: loaded.snapshot, protection: loaded.protection, ...(loaded.metadata ? { metadata: loaded.metadata } : {}) };
}
/** Reads non-credential outer metadata of the current published generation without decrypting secrets. */
export async function readGenerationProtection(root: string): Promise<{
  id: string;
  protection: SnapshotProtectionMode | 'legacy-plaintext';
  metadata?: SnapshotProtectionMetadata;
} | null> {
  await directory(root);
  const file = path.join(root, 'manifest.json');
  try { await regular(file); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
  const text = await readFile(file, 'utf8');
  let value: unknown;
  try { value = JSON.parse(text); } catch { return fail('invalid manifest'); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('invalid manifest');
  const m = value as Record<string, unknown>;
  if (Object.keys(m).sort().join(',') !== 'id,sha256,version' || m.version !== 1 || typeof m.id !== 'string' || typeof m.sha256 !== 'string') fail('invalid manifest');
  if (JSON.stringify({ version: 1, id: m.id, sha256: m.sha256 }) !== text) fail('noncanonical manifest');
  const id = m.id as string;
  const digest = m.sha256 as string;
  validPrepared({ id, sha256: digest });
  const snapFile = path.join(root, id, 'snapshot.json');
  await regular(snapFile);
  if (hash(await readFile(snapFile, 'utf8')) !== digest) fail('snapshot digest mismatch');
  const inspected = await inspectSnapshotProtectionFile(snapFile);
  return inspected.kind === 'envelope'
    ? { id, protection: inspected.metadata.protection, metadata: inspected.metadata }
    : { id, protection: 'legacy-plaintext' };
}
