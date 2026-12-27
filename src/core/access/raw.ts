import { randomUUID } from 'node:crypto';
import { publicOutput } from '../public-output.js';
import { AccessError } from './contract.js';

export interface RawSource { executionId: string; url: string; kind: string; capturedAt: string; pageRef?: string; requestRef?: string }
type Representation = { textEncoding?: string; originalEncoding?: string; transformations: string[] };
type RawEntry = { owner: string; generation: string; bytes: Buffer; source: RawSource; contentType: string; expiresAt: number; complete: boolean; redactions: string[]; representation: Representation };
const secretKey = /cookie|authorization|csrf|password|passwd|secret|credential|api.?key|^token$|^(?:access|refresh|auth|id)[_-]?token$/i;
function secretField(key: string): boolean {
  // Reuse the established public boundary's complete known-name vocabulary.
  const projected = publicOutput({ [key]: '__omni_nonsecret_marker__' }) as Record<string, unknown>;
  return Object.values(projected)[0] === '[REDACTED]' || secretKey.test(key);
}

/** Lossless lexical redaction: never parse/re-serialize business numbers or duplicate keys.
 * An unfinished credential value consumes the remaining fragment, preventing truncation leaks. */
export function sanitizeText(input: string, secrets: Iterable<string> = []) {
  const categories = new Set<string>(); let output = '';
  const stringEnd = (start: number) => {
    for (let pos = start + 1; pos < input.length; pos++) {
      if (input[pos] === '\\') { pos++; continue; }
      if (input[pos] === '"') return pos + 1;
    }
    return input.length;
  };
  const valueEnd = (start: number) => {
    if (input[start] === '"') return stringEnd(start);
    if (input[start] === '{' || input[start] === '[') {
      let depth = 0;
      for (let pos = start; pos < input.length; pos++) {
        if (input[pos] === '"') { pos = stringEnd(pos) - 1; continue; }
        if (input[pos] === '{' || input[pos] === '[') depth++;
        if ((input[pos] === '}' || input[pos] === ']') && --depth === 0) return pos + 1;
      }
      return input.length;
    }
    let end = start; while (end < input.length && !/[,}\]]/.test(input[end]!)) end++; return end;
  };
  for (let pos = 0; pos < input.length;) {
    if (input[pos] !== '"') { output += input[pos++]; continue; }
    const end = stringEnd(pos); let key: unknown;
    try { key = JSON.parse(input.slice(pos, end)); } catch { /* unfinished ordinary string */ }
    let colon = end; while (/\s/.test(input[colon] ?? '') && colon < input.length) colon++;
    if (input[colon] === ':' && typeof key === 'string' && secretField(key)) {
      let value = colon + 1; while (/\s/.test(input[value] ?? '') && value < input.length) value++;
      output += input.slice(pos, value) + '"[REDACTED]"'; pos = valueEnd(value); categories.add('known-authentication-fields');
    } else {
      // Credentials may be JSON escaped (for example abc\/def or \u0061).
      // Decode only string tokens and re-encode only changed strings; numbers,
      // duplicate keys, whitespace and all other bytes remain untouched.
      const safe = typeof key === 'string' ? sanitize(key, secrets) : undefined;
      if (safe && safe.value !== key) { output += JSON.stringify(safe.value); for (const category of safe.redactions) categories.add(category); }
      else output += input.slice(pos, end);
      pos = end;
    }
  }
  const safe = sanitize(output, secrets);
  return { value: safe.value as string, redactions: [...new Set([...categories, ...safe.redactions])] };
}

/** Redact known materials before a byte range is stored, never after slicing. */
export function sanitize(value: unknown, secrets: Iterable<string> = []): { value: unknown; redactions: string[] } {
  const categories = new Set<string>();
  const known = [...secrets].filter(Boolean).sort((a, b) => b.length - a.length);
  function walk(item: unknown): unknown {
    if (typeof item === 'string') {
      let text = publicOutput(item) as string;
      if (text !== item) categories.add('known-authentication-fields');
      for (const secret of known) if (text.includes(secret)) { text = text.split(secret).join('[REDACTED]'); categories.add('known-credential-values'); }
      text = text.replace(/((?:["']?)(?:authorization|cookie|csrf[_-]?token|access[_-]?token|refresh[_-]?token|password|client[_-]?secret)["']?\s*[:=]\s*)(["'])(.*?)\2/gi, (_all, prefix, quote) => { categories.add('authentication-assignments'); return prefix + quote + '[REDACTED]' + quote; });
      return text;
    }
    if (Array.isArray(item)) return item.map(walk);
    if (item && typeof item === 'object') return Object.fromEntries(Object.entries(item).map(([key, val]) => {
      if (secretField(key)) { categories.add('known-authentication-fields'); return [key, '[REDACTED]']; }
      return [key, walk(val)];
    }));
    return item;
  }
  const projected = publicOutput(value);
  if (JSON.stringify(projected) !== JSON.stringify(value)) categories.add('known-authentication-fields');
  return { value: walk(projected), redactions: [...categories] };
}

/** Public control metadata is not raw content. Keep opaque references unchanged;
 * redact credential values only in free-form URL/error fields at this boundary. */
export function sanitizeEnvelope(value: unknown, secrets: Iterable<string>) {
  const known = [...secrets];
  function walk(item: unknown, key = ''): unknown {
    if (typeof item === 'string' && /url$|^url$|location|cause|failure|message|^task$/i.test(key)) return sanitize(item, known).value;
    if (Array.isArray(item)) return item.map(value => walk(value, key));
    if (item && typeof item === 'object') return Object.fromEntries(Object.entries(item).map(([name, value]) => [name, walk(value, name)]));
    return item;
  }
  return sanitize(walk(value)).value;
}

export class RawStore {
  private readonly entries = new Map<string, RawEntry>();
  constructor(readonly ttlMs = 10 * 60_000, private readonly maxBytes = 64 * 1024 * 1024, private readonly now = Date.now) {}
  put(owner: string, generation: string, bytes: Buffer, source: RawSource, contentType: string, complete: boolean, redactions: string[], representation: Representation = { transformations: [] }) {
    this.sweep();
    const used = [...this.entries.values()].reduce((sum, value) => sum + value.bytes.length, 0);
    if (used + bytes.length > this.maxBytes) throw new AccessError('budget_exhausted', 'Raw store capacity exhausted; release retained references');
    const rawRef = 'raw.' + randomUUID(); const expiresAt = this.now() + this.ttlMs;
    this.entries.set(rawRef, { owner, generation, bytes, source, contentType, complete, redactions, expiresAt, representation });
    return { rawRef, bytes: bytes.length, contentType, complete, expiresAt: new Date(expiresAt).toISOString(), redactions, source, rangeUnit: 'byte', encoding: 'base64', representation };
  }
  read(owner: string, generation: string, ref: string, allowedOrigins: string[], offset: number, length: number) {
    this.sweep(); const entry = this.entries.get(ref);
    if (!entry) throw new AccessError('reference_expired', 'Raw reference expired, released, or belongs to another process; no refetch was attempted');
    if (entry.owner !== owner || entry.generation !== generation) throw new AccessError('scope_mismatch', 'Raw reference belongs to a different session or identity');
    if (!allowedOrigins.includes(new URL(entry.source.url).origin)) throw new AccessError('scope_mismatch', 'Raw source is outside the current policy');
    if (offset > entry.bytes.length) throw new AccessError('invalid_argument', 'Offset exceeds retained bytes');
    const end = Math.min(offset + length, entry.bytes.length);
    return { rawRef: ref, source: entry.source, contentType: entry.contentType, complete: entry.complete, redactions: entry.redactions, representation: entry.representation, offset, end, totalBytes: entry.bytes.length, remainingBytes: entry.bytes.length - end, rangeUnit: 'byte', encoding: 'base64', data: entry.bytes.subarray(offset, end).toString('base64'), expiresAt: new Date(entry.expiresAt).toISOString() };
  }
  release(owner: string, ref: string) {
    const entry = this.entries.get(ref);
    if (entry && entry.owner !== owner) throw new AccessError('scope_mismatch', 'Raw reference belongs to a different session');
    this.entries.delete(ref);
  }
  releaseOwner(owner: string) { for (const [key, value] of this.entries) if (value.owner === owner) this.entries.delete(key); }
  private sweep() { for (const [key, value] of this.entries) if (value.expiresAt <= this.now()) this.entries.delete(key); }
}
