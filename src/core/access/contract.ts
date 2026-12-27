import { z } from 'zod';

export const ACCESS_VERSION = 1 as const;
export const ACTIONS = ['request', 'navigate', 'observe', 'click', 'fill', 'scroll', 'wait', 'script'] as const;
const origins = z.array(z.string().url()).min(1).max(64);
export const policySchema = z.object({
  task: z.string().min(1).max(2000),
  origins,
  networkOrigins: origins.optional(),
  actions: z.array(z.enum(ACTIONS)).min(1).max(ACTIONS.length),
  scriptNetwork: z.enum(['blocked', 'scoped']).default('blocked'),
}).strict();
export const limitsSchema = z.object({
  timeoutMs: z.number().int().min(50).max(120000).default(30000),
  maxOperations: z.number().int().min(1).max(64).default(16),
  maxRequests: z.number().int().min(1).max(512).default(64),
  maxRawBytes: z.number().int().min(1).max(33554432).default(4194304),
  maxOutputBytes: z.number().int().min(32).max(1048576).default(65536),
  requiredLimits: z.array(z.enum(['origin', 'operations', 'retainedBytes', 'readOnly', 'totalNetworkBytes', 'allBrowserTraffic'])).default([]),
}).strict();
const ref = z.string().min(1).max(160);
const pageRef = { pageRef: ref };
export const stepSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('request'), url: z.string().url(), method: z.enum(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']).default('GET'), headers: z.record(z.string(), z.string()).optional(), body: z.string().max(1048576).optional(), context: z.enum(['http', 'session', 'page']).default('http'), pageRef: ref.optional() }).strict(),
  z.object({ action: z.literal('navigate'), pageRef: ref.optional(), url: z.string().url() }).strict(),
  z.object({ action: z.literal('observe'), ...pageRef, format: z.enum(['dom', 'accessibility']).default('dom') }).strict(),
  z.object({ action: z.literal('click'), ...pageRef, selector: z.string().min(1).max(2000) }).strict(),
  z.object({ action: z.literal('fill'), ...pageRef, selector: z.string().min(1).max(2000), value: z.string().max(100000) }).strict(),
  z.object({ action: z.literal('scroll'), ...pageRef, x: z.number().int().min(-100000).max(100000).default(0), y: z.number().int().min(-100000).max(100000) }).strict(),
  z.object({ action: z.literal('wait'), ...pageRef, selector: z.string().min(1).max(2000).optional(), ms: z.number().int().min(0).max(30000).optional() }).strict(),
  z.object({ action: z.literal('script'), ...pageRef, expression: z.string().min(1).max(100000) }).strict(),
]);
export const commandSchema = z.discriminatedUnion('operation', [
  z.object({ operation: z.literal('session.open'), policy: policySchema, engine: z.enum(['http', 'browser']).default('http'), bindingRef: ref.optional(), headed: z.boolean().default(false), limits: limitsSchema.optional() }).strict(),
  z.object({ operation: z.literal('session.status'), sessionRef: ref }).strict(),
  z.object({ operation: z.literal('session.close'), sessionRef: ref }).strict(),
  z.object({ operation: z.literal('session.policy'), sessionRef: ref, policy: policySchema }).strict(),
  z.object({ operation: z.literal('binding.create'), origins }).strict(),
  z.object({ operation: z.literal('binding.capture'), sessionRef: ref }).strict(),
  z.object({ operation: z.literal('binding.revoke'), bindingRef: ref, limits: limitsSchema.optional() }).strict(),
  z.object({ operation: z.literal('execute'), sessionRef: ref, steps: z.array(stepSchema).min(1).max(64), limits: limitsSchema.optional() }).strict(),
  z.object({ operation: z.literal('network.list'), sessionRef: ref, pageRef: ref.optional(), offset: z.number().int().min(0).default(0), limit: z.number().int().min(1).max(100).default(25) }).strict(),
  z.object({ operation: z.literal('network.read'), sessionRef: ref, requestRef: ref }).strict(),
  z.object({ operation: z.literal('raw.read'), sessionRef: ref, rawRef: ref, offset: z.number().int().min(0).default(0), length: z.number().int().min(1).max(1048576).default(65536) }).strict(),
  z.object({ operation: z.literal('raw.release'), sessionRef: ref, rawRef: ref }).strict(),
]);
export type AccessCommand = z.infer<typeof commandSchema>;
export type AccessStep = z.infer<typeof stepSchema>;
export type AccessPolicy = z.infer<typeof policySchema>;
export type AccessLimits = z.infer<typeof limitsSchema>;
export type AccessCode = 'invalid_argument' | 'scope_mismatch' | 'unsupported' | 'network_error' | 'timeout' | 'cancelled' | 'budget_exhausted' | 'reference_expired' | 'binding_changed' | 'runtime_error';
export class AccessError extends Error {
  constructor(readonly code: AccessCode, message: string, readonly facts: Record<string, unknown> = {}) { super(message); }
}
export function originOf(input: string): string {
  let url: URL;
  try { url = new URL(input); } catch { throw new AccessError('invalid_argument', 'Expected an absolute HTTP(S) URL'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new AccessError('invalid_argument', 'Only HTTP(S) URLs without embedded credentials are supported');
  return url.origin;
}
export function normalizePolicy(policy: AccessPolicy): AccessPolicy {
  const normalize = (values: string[]) => [...new Set(values.map(value => {
    const url = new URL(value); const origin = originOf(value);
    if (url.pathname !== '/' || url.search || url.hash) throw new AccessError('invalid_argument', 'Policy entries must be origins without paths, queries or fragments');
    return origin;
  }))];
  return { ...policy, origins: normalize(policy.origins), networkOrigins: normalize(policy.networkOrigins ?? policy.origins) };
}
export function checkLimits(limits: AccessLimits): void {
  const unsupported = limits.requiredLimits.filter(value => ['readOnly', 'totalNetworkBytes', 'allBrowserTraffic'].includes(value));
  if (unsupported.length) throw new AccessError('unsupported', 'Required limits cannot be enforced by this backend', { unsupported });
}
