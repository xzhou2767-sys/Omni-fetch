import { AppError } from '../core/errors.js';

/** Intent only, never proof or a user-supplied account/profile registration. */
export type ManagedIdentityChoice = Readonly<{ mode: 'managed'; account: 'default' }>;
export type SearchBindingContext = Readonly<{ operation: 'search'; identity: ManagedIdentityChoice }>;
export type CommentBindingContext = Readonly<{ operation: 'comments'; identity: ManagedIdentityChoice }>;
export type RequestBindingContext = SearchBindingContext | CommentBindingContext;

function invalid(): never { throw new AppError('invalid_argument', 'identity 只接受 managed/default 严格 JSON 对象'); }
function dataObject(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid();
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return invalid();
  const own = Reflect.ownKeys(value);
  if (own.length !== keys.length || own.some(key => typeof key !== 'string' || !keys.includes(key))) return invalid();
  const result: Record<string, unknown> = Object.create(null);
  for (const key of keys) {
    const property = Object.getOwnPropertyDescriptor(value, key);
    if (!property || !('value' in property) || !property.enumerable) return invalid();
    result[key] = property.value;
  }
  return result;
}
export function assertManagedIdentity(value: unknown): asserts value is ManagedIdentityChoice {
  const choice = dataObject(value, ['mode', 'account']);
  if (choice.mode !== 'managed' || choice.account !== 'default') invalid();
}
export function assertSearchBindingContext(value: unknown): asserts value is SearchBindingContext {
  const context = dataObject(value, ['operation', 'identity']);
  if (context.operation !== 'search') invalid();
  assertManagedIdentity(context.identity);
}
export function assertCommentBindingContext(value: unknown): asserts value is CommentBindingContext {
  const context = dataObject(value, ['operation', 'identity']);
  if (context.operation !== 'comments') invalid();
  assertManagedIdentity(context.identity);
}
export function assertRequestBindingContext(value: unknown): asserts value is RequestBindingContext {
  const context = dataObject(value, ['operation', 'identity']);
  if (context.operation !== 'search' && context.operation !== 'comments') invalid();
  assertManagedIdentity(context.identity);
}
export function rejectIdentity(input: Record<string, unknown>): void {
  if (Object.hasOwn(input, 'probeKeyword')) throw new AppError('unsupported', 'probeKeyword 仅支持 Instagram 账户主动探测');
  if (Object.hasOwn(input, 'identity') || Object.hasOwn(input, 'identityProbeKeyword')) throw new AppError('unsupported', '当前入口不支持 identity 选择');
}
export function assertIdentityRoute(input: Record<string, unknown>, operation: string): void {
  if (input.platform !== 'instagram' || input.contractVersion !== 2) {
    throw new AppError('unsupported', 'identity 仅支持显式 Instagram v2 入口');
  }
  if (operation === 'search' && input.paginationMode === 'cursor') return;
  if (operation === 'comments') return;
  throw new AppError('unsupported', 'identity 仅支持显式 Instagram v2 cursor search 或显式 comments');
}
/** The identity-only probe keyword is a request-local product choice; it is not
 * persisted, does not enter the content cursor scope and never becomes material. */
export function assertIdentityProbeKeyword(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !value.trim() || value.length > 256 || value.trim() !== value) {
    throw new AppError('invalid_argument', 'identityProbeKeyword 需要首尾无空白的非空字符串（最多256字符）');
  }
}
/** Normalize once per request; do not retain the external object or share a singleton. */
export function searchBindingContext(input: Record<string, unknown>, operation: string): SearchBindingContext | undefined {
  if (!Object.hasOwn(input, 'identity')) return undefined;
  if (operation !== 'search') throw new AppError('unsupported', '当前入口不支持 identity 选择');
  assertIdentityRoute(input, operation);
  const property = Object.getOwnPropertyDescriptor(input, 'identity');
  if (!property || !('value' in property) || !property.enumerable) return invalid();
  assertManagedIdentity(property.value);
  return Object.freeze({ operation: 'search', identity: Object.freeze({ mode: 'managed', account: 'default' }) });
}
export function requestBindingContext(input: Record<string, unknown>, operation: string): RequestBindingContext | undefined {
  if (operation === 'search' || operation === 'comments') return operation === 'search' ? searchBindingContext(input, operation) : commentBindingContext(input, operation);
  if (Object.hasOwn(input, 'identity') || Object.hasOwn(input, 'identityProbeKeyword')) throw new AppError('unsupported', '当前入口不支持 identity 选择');
  return undefined;
}
/** Explicit Instagram v2 comments selection. The probe keyword is required for a
 * managed read and lives only in this request; anonymous comments keep the old path. */
export function commentBindingContext(input: Record<string, unknown>, operation: string): CommentBindingContext | undefined {
  if (!Object.hasOwn(input, 'identity')) {
    if (Object.hasOwn(input, 'identityProbeKeyword')) throw new AppError('invalid_argument', 'identityProbeKeyword 需要同时显式选择受管评论身份');
    return undefined;
  }
  if (operation !== 'comments') throw new AppError('unsupported', '当前入口不支持 identity 选择');
  assertIdentityRoute(input, operation);
  const property = Object.getOwnPropertyDescriptor(input, 'identity');
  if (!property || !('value' in property) || !property.enumerable) return invalid();
  assertManagedIdentity(property.value);
  const probe = Object.getOwnPropertyDescriptor(input, 'identityProbeKeyword');
  if (!probe || !('value' in probe) || !probe.enumerable) return invalid();
  assertIdentityProbeKeyword(probe.value);
  return Object.freeze({ operation: 'comments', identity: Object.freeze({ mode: 'managed', account: 'default' }) });
}
/** One bounded inline CLI JSON selector. The flat grammar also rejects duplicate keys;
 * JSON.parse alone would silently collapse them. No file/stdin/path interpretation. */
export function parseIdentityJSON(raw: string): ManagedIdentityChoice {
  if (Buffer.byteLength(raw, 'utf8') > 256) return invalid();
  // Windows PowerShell can strip the JSON quotes before Node sees argv. Accept only
  // that exact unquoted shape; every other account, mode, extra field or quoting
  // error still fails before any profile or browser work.
  if (raw === '{mode:managed,account:default}') raw = '{"mode":"managed","account":"default"}';
  const string = String.raw`"(?:[^"\\\x00-\x1f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"`;
  const match = new RegExp('^\\s*\\{\\s*(' + string + ')\\s*:\\s*(' + string + ')\\s*,\\s*(' + string + ')\\s*:\\s*(' + string + ')\\s*\\}\\s*$').exec(raw);
  try {
    if (!match || JSON.parse(match[1]!) === JSON.parse(match[3]!)) return invalid();
    const value: unknown = JSON.parse(raw);
    assertManagedIdentity(value);
    return value;
  } catch { return invalid(); }
}
