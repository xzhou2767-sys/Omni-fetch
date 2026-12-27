import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import type { BrowserContext } from 'playwright';
import { acquireProfileLock } from '../profile-lock.js';
import { prepareGeneration, publishGeneration, readGeneration, type JsonValue } from '../generation.js';
import { AccessError, originOf } from './contract.js';

export type Storage = Awaited<ReturnType<BrowserContext['storageState']>>;
interface Descriptor { origins: string[]; revision: string; revoked: boolean }
export class BindingStore {
  constructor(private readonly root: string) {}
  directory(ref: string) {
    if (!/^binding\.[a-f0-9-]{36}$/.test(ref)) throw new AccessError('invalid_argument', 'Invalid binding reference');
    return path.join(this.root, ref.slice(8));
  }
  async create(origins: string[]) {
    const bindingRef = 'binding.' + randomUUID(); const directory = this.directory(bindingRef);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await mkdir(path.join(directory, 'generations'), { mode: 0o700 });
    await writeFile(path.join(directory, 'binding.json'), JSON.stringify({ origins, revision: randomUUID(), revoked: false } satisfies Descriptor), { flag: 'wx', mode: 0o600 });
    return { bindingRef, origins, authentication: 'unverified', persisted: 'descriptor-only' };
  }
  async descriptor(ref: string): Promise<Descriptor> {
    try {
      const value = JSON.parse(await readFile(path.join(this.directory(ref), 'binding.json'), 'utf8')) as Descriptor;
      if (!Array.isArray(value.origins) || value.origins.some(origin => typeof origin !== 'string' || originOf(origin) !== origin) || typeof value.revision !== 'string' || typeof value.revoked !== 'boolean') throw new Error('malformed');
      return value;
    } catch (error) {
      if (error instanceof AccessError) throw error;
      throw new AccessError('reference_expired', 'Binding is missing or invalid');
    }
  }
  async lock(ref: string, timeoutMs: number) {
    try { return await acquireProfileLock(this.directory(ref), timeoutMs); }
    catch (error) { if ((error as { code?: string }).code === 'timeout') throw new AccessError('timeout', 'Binding is in use; root-lock wait budget exhausted'); throw error; }
  }
  private validator(origins: string[]) {
    return (value: Readonly<JsonValue>) => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
      const storage = value as unknown as Storage;
      return Array.isArray(storage.cookies) && Array.isArray(storage.origins) && storage.origins.every(item => origins.includes(item.origin)) && storage.cookies.every(cookie => typeof cookie.name === 'string' && typeof cookie.value === 'string' && origins.some(origin => {
        const url = new URL(origin); const domain = cookie.domain.replace(/^\./, '');
        return (url.hostname === domain || url.hostname.endsWith('.' + domain)) && (!cookie.secure || url.protocol === 'https:');
      }));
    };
  }
  async restore(ref: string, origins: string[]) {
    const descriptor = await this.descriptor(ref);
    if (descriptor.revoked) throw new AccessError('binding_changed', 'Binding was revoked');
    if (origins.some(origin => !descriptor.origins.includes(origin))) throw new AccessError('scope_mismatch', 'Authorized binding cannot be expanded to a new origin');
    const generation = await readGeneration(path.join(this.directory(ref), 'generations'), this.validator(descriptor.origins));
    return { descriptor, generation: generation?.id ?? 'empty', storage: generation?.snapshot as unknown as Storage | undefined };
  }
  async capture(ref: string, storage: Storage, check: () => void = () => {}) {
    const descriptor = await this.descriptor(ref);
    if (descriptor.revoked) throw new AccessError('binding_changed', 'Binding was revoked');
    const allowed = descriptor.origins;
    const filtered: Storage = {
      cookies: storage.cookies.filter(cookie => allowed.some(origin => {
        const url = new URL(origin); const domain = cookie.domain.replace(/^\./, '');
        return (url.hostname === domain || url.hostname.endsWith('.' + domain)) && (!cookie.secure || url.protocol === 'https:');
      })),
      origins: storage.origins.filter(item => allowed.includes(item.origin)),
    };
    const root = path.join(this.directory(ref), 'generations'); const validator = this.validator(allowed);
    check();
    const prepared = await prepareGeneration(root, filtered, validator, { protect: true, bindingDomain: 'f05.access-binding.v1' });
    check(); await publishGeneration(root, prepared, validator, check);
    return {
      bindingRef: ref,
      persisted: true,
      authentication: 'unverified',
      ...(prepared.protection ? { protection: prepared.protection } : {}),
      ...(prepared.metadata?.protectionNote ? { protectionNote: prepared.metadata.protectionNote } : {}),
      observed: { cookies: filtered.cookies.length, storageOrigins: filtered.origins.length },
      limitations: ['Storage captured; platform login validity is not inferred', 'Cookie/localStorage/IndexedDB only; no sessionStorage or arbitrary browser profile recovery'],
    };
  }
  async revoke(ref: string) {
    const value = await this.descriptor(ref);
    await writeFile(path.join(this.directory(ref), 'binding.json'), JSON.stringify({ ...value, revision: randomUUID(), revoked: true }), { mode: 0o600 });
    return { bindingRef: ref, revoked: true };
  }
}
