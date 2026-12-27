import { createHash } from 'node:crypto';
import { AppError } from './errors.js';
import { validateAccountSlot } from './account-context.js';

/** Versioned rules shipped with F09 R8. Changing any threshold requires revalidation. */
export const MESSAGE_RULES_VERSION = 'r8-2026-11-22.1';
export const MESSAGE_PLATFORMS = ['bilibili', 'x', 'xiaohongshu', 'youtube', 'zhihu', 'douyin', 'reddit', 'instagram'] as const;
export type MessagePlatform = (typeof MESSAGE_PLATFORMS)[number];
export type MessageOperation = 'deduplicate' | 'promotion' | 'both';

const HARD_MAX_MESSAGES = 1000;
const DEFAULT_MAX_MESSAGES = 200;
const DEFAULT_MAX_BYTES = 1024 * 1024;
const HARD_MAX_BYTES = 4 * 1024 * 1024;
const MAX_TEXT = 20_000;
const MAX_TITLE = 2_000;
const MAX_URL = 2_048;
const MIN_FULL_BODY = 40;
const SIMILARITY_THRESHOLD = 0.82;
const SHORT_TEMPLATE_MAX = 80;
const DEFAULT_MIN_OCCURRENCES = 3;
const TRACKING_QUERY = /^(utm_|fbclid$|gclid$|yclid$|mc_cid$|mc_eid$|igshid$|spm$|ref$|ref_src$|source$|share_source$)/i;
const SENSITIVE_QUERY = /^(token|access_token|refresh_token|id_token|secret|password|passwd|session|cookie|signature|sig|auth|authorization|key|api_key)$/i;
const PLATFORM_LABEL = /^(ad|ads|advertisement|sponsored|sponsorship|promotion|promoted|paid[-_ ]?partnership|paid[-_ ]?promotion|branded[-_ ]?content|commercial|广告|赞助|推广|商单|合作)$/i;
const CONTENT_DISCLOSURE = /(#\s*ad\b|#\s*sponsored\b|\badvertisement\b|\bsponsored\b|\bpaid\s+partnership\b|\bpaid\s+promotion\b|\bbrand\s+deal\b|\baffiliate\b|\bcommission\b|广告|赞助|商单|合作推广|推广合作)/i;
const CONTENT_DENIAL = /(非广告|不是广告|不含广告|未赞助|not\s+sponsored|not\s+an\s+ad|no\s+advertisement)/i;
const PURCHASE_CTA = /(购买|下单|立即买|优惠|折扣|领券|优惠券|到手价|\bbuy\b|\bshop\b|\bcoupon\b|\bdiscount\b|\bpromo\s+code\b)/i;
const PRICE = /([¥￥$€£]\s?\d|\d+(?:\.\d+)?\s*(?:元|美元|usd|eur|cny))/i;

export interface MessageSourceRef {
  batchId?: string;
  batchPosition?: number;
  cursor?: string;
  origin?: string;
  generation?: string;
  reference?: string;
}

export interface MessageMetadata {
  platformLabels?: string[];
  truncated?: boolean;
  isRepost?: boolean;
  repostOf?: string;
  replyTo?: string;
  threadId?: string;
}

export interface MessageInput {
  platform: string;
  id: string;
  account?: string;
  title?: string;
  text?: string;
  url?: string;
  publishedAt?: string;
  updatedAt?: string;
  observedAt?: string;
  versionLabel?: string;
  correspondenceId?: string;
  source?: MessageSourceRef;
  metadata?: MessageMetadata;
}

export interface MessageScope {
  taskId: string;
  platforms: string[];
  accounts?: Array<{ platform: string; account: string }>;
}

export interface MessageAnalysisInput {
  operation?: MessageOperation;
  scope: MessageScope;
  messages: MessageInput[];
  window?: { from?: string; to?: string };
  frequency?: { minOccurrences?: number };
  maxMessages?: number;
  maxBytes?: number;
}

export interface NormalizedMessage {
  index: number;
  position: number;
  platform: MessagePlatform;
  id: string;
  account: string;
  title?: string;
  text?: string;
  url?: string;
  canonicalUrl?: string;
  publishedAt?: string;
  updatedAt?: string;
  observedAt?: string;
  versionLabel?: string;
  correspondenceId?: string;
  source?: MessageSourceRef;
  metadata: MessageMetadata;
  normalizedText: string;
  normalizedTitle: string;
  digest: string;
  bytes: number;
  unprocessed?: { code: 'budget.messages' | 'budget.bytes' | 'window.missing-time' | 'window.outside' | 'window.invalid-time' | 'input.incomplete'; detail?: string };
}

interface PromotionLabel {
  index: number;
  platform: MessagePlatform;
  id: string;
  account: string;
  category: 'platform-declared-promotion' | 'content-supported-promotion' | 'unknown';
  basis: string[];
  source: 'platform-fact' | 'system-inference';
  platformLabels: string[];
  conflicts: string[];
  excerpt?: string;
}

interface GroupMember {
  index: number;
  platform: MessagePlatform;
  id: string;
  account: string;
  observedCount: number;
  firstIndex: number;
  lastIndex: number;
  timeRange: { from?: string; to?: string };
  source?: MessageSourceRef;
  contentDigest: string;
  versionLabel?: string;
  publishedAt?: string;
  updatedAt?: string;
}

interface DuplicateGroup {
  groupId: string;
  confirmed: boolean;
  folded: boolean;
  representativeIndex: number;
  matchBasis: string[];
  members: GroupMember[];
  observedCount: number;
  versionVaries: boolean;
  crossAccount: boolean;
  timeRange: { from?: string; to?: string };
  signals?: string[];
}

export interface DerivedItem {
  index: number;
  platform: MessagePlatform;
  id: string;
  account: string;
  disposition: 'representative' | 'folded' | 'suspected' | 'retained' | 'unprocessed';
  groupId?: string;
}

export interface MessageAnalysisResult {
  rulesVersion: string;
  operation: MessageOperation;
  scope: { taskId: string; platforms: string[]; accounts: Array<{ platform: string; account: string }> };
  budget: { maxMessages: number; maxBytes: number; processedMessages: number; processedBytes: number; exhausted: boolean; window?: { from?: string; to?: string } };
  frequency: { minOccurrences: number; source: 'caller' | 'versioned-default' };
  items: DerivedItem[];
  duplicates: DuplicateGroup[];
  suspected: DuplicateGroup[];
  promotions: PromotionLabel[];
  unprocessed: Array<{ index: number; platform: string; id: string; account: string; code: string; detail?: string }>;
  limitations: string[];
  rules: { similarityThreshold: number; minFullBodyLength: number; shortTemplateMaxLength: number; defaultMinOccurrences: number };
}

function invalid(message: string, hint?: string): never {
  throw new AppError('invalid_argument', message, hint ? { hint } : undefined);
}

function isIso(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 64 && !Number.isNaN(Date.parse(value));
}

function boundedString(value: unknown, field: string, max: number): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.length > max) invalid(`${field} 必须为不超过 ${max} 字符的字符串`);
  return value;
}

function normalizeWhitespace(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function normalizeForMatch(value: string): string {
  return normalizeWhitespace(value)
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/[\p{P}\p{S}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function canonicalUrl(raw: string): { canonical: string; safe: string } {
  let parsed: URL;
  try { parsed = new URL(raw); } catch { invalid('url 必须是合法的 http(s) 地址'); }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') invalid('url 必须是合法的 http(s) 地址');
  if (parsed.username || parsed.password) invalid('url 不接受凭据信息');
  const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
  for (const key of parsed.searchParams.keys()) if (SENSITIVE_QUERY.test(key)) invalid('url 查询参数包含凭据或签名类字段，拒绝进入派生输出');
  const entries = [...parsed.searchParams.entries()]
    .filter(([key]) => !TRACKING_QUERY.test(key))
    .map(([key, value]): [string, string] => [key.toLowerCase(), value])
    .sort(([a, av], [b, bv]) => a === b ? av.localeCompare(bv) : a.localeCompare(b));
  const query = new URLSearchParams(entries).toString();
  const pathname = parsed.pathname.replace(/\/+$/, '') || '/';
  const canonical = `${parsed.protocol}//${host}${pathname}${query ? '?' + query : ''}`;
  return { canonical, safe: canonical };
}

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function bigrams(value: string): Set<string> {
  const chars = [...value];
  const grams = new Set<string>();
  for (let index = 0; index + 1 < chars.length; index++) grams.add(chars[index]! + chars[index + 1]!);
  return grams;
}

function similarity(left: string, right: string): number {
  if (!left || !right) return 0;
  if (left === right) return 1;
  const a = bigrams(left), b = bigrams(right);
  if (!a.size || !b.size) return 0;
  let shared = 0;
  for (const gram of a) if (b.has(gram)) shared++;
  return shared / (a.size + b.size - shared);
}

function normalizeLabels(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 16) invalid('metadata.platformLabels 必须是最多 16 项数组');
  return value.map(label => {
    if (typeof label !== 'string' || !label.trim() || label.length > 64) invalid('metadata.platformLabels 项必须是不超过 64 字符的非空字符串');
    return label.trim().toLowerCase();
  });
}

function sourceRef(value: unknown): MessageSourceRef | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid('source 必须是对象');
  const allowed = new Set(['batchId', 'batchPosition', 'cursor', 'origin', 'generation', 'reference']);
  if (Object.keys(value).some(key => !allowed.has(key))) invalid('source 仅支持 batchId/batchPosition/cursor/origin/generation/reference');
  const source = value as Record<string, unknown>;
  const result: MessageSourceRef = {};
  for (const key of ['batchId', 'cursor', 'origin', 'generation', 'reference'] as const) {
    const text = boundedString(source[key], 'source.' + key, 1024);
    if (text !== undefined) result[key] = text;
  }
  if (source.batchPosition !== undefined) {
    if (typeof source.batchPosition !== 'number' || !Number.isSafeInteger(source.batchPosition) || source.batchPosition < 0) invalid('source.batchPosition 必须是非负安全整数');
    result.batchPosition = source.batchPosition;
  }
  return result;
}

function metadata(value: unknown): MessageMetadata {
  if (value === undefined) return {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid('metadata 必须是对象');
  const allowed = new Set(['platformLabels', 'truncated', 'isRepost', 'repostOf', 'replyTo', 'threadId']);
  if (Object.keys(value).some(key => !allowed.has(key))) invalid('metadata 仅支持 platformLabels/truncated/isRepost/repostOf/replyTo/threadId');
  const input = value as Record<string, unknown>;
  const result: MessageMetadata = { platformLabels: normalizeLabels(input.platformLabels) };
  for (const key of ['truncated', 'isRepost'] as const) {
    if (input[key] !== undefined) {
      if (typeof input[key] !== 'boolean') invalid('metadata.' + key + ' 必须是布尔值');
      result[key] = input[key] as boolean;
    }
  }
  for (const key of ['repostOf', 'replyTo', 'threadId'] as const) {
    const text = boundedString(input[key], 'metadata.' + key, 512);
    if (text !== undefined) result[key] = text;
  }
  return result;
}

function messageBytes(value: MessageInput): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

function validateMessage(raw: unknown, index: number, platforms: Set<string>, accounts: Map<string, Set<string>> | undefined, scopeAccountsDeclared: boolean): NormalizedMessage {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) invalid(`messages[${index}] 必须是对象`);
  const message = raw as Record<string, unknown>;
  const allowed = new Set(['platform', 'id', 'account', 'title', 'text', 'url', 'publishedAt', 'updatedAt', 'observedAt', 'versionLabel', 'correspondenceId', 'source', 'metadata']);
  if (Object.keys(message).some(key => !allowed.has(key))) invalid(`messages[${index}] 包含未声明字段`);
  const platform = message.platform;
  if (typeof platform !== 'string' || !platforms.has(platform)) invalid(`messages[${index}].platform 必须属于 scope.platforms`);
  const id = message.id;
  if (typeof id !== 'string' || !id.trim() || id.length > 512) invalid(`messages[${index}].id 必须是不超过 512 字符的非空字符串`);
  const account = message.account === undefined ? 'default' : validateAccountSlot(String(message.account));
  if (scopeAccountsDeclared) {
    const allowedAccounts = accounts!.get(platform);
    if (!allowedAccounts?.has(account)) invalid(`messages[${index}].account 不在 scope.accounts 授权范围`);
  } else if (account !== 'default') {
    invalid(`messages[${index}] 使用命名账号槽位时必须显式声明 scope.accounts`);
  }
  const title = boundedString(message.title, `messages[${index}].title`, MAX_TITLE);
  const text = boundedString(message.text, `messages[${index}].text`, MAX_TEXT);
  const rawUrl = boundedString(message.url, `messages[${index}].url`, MAX_URL);
  const url = rawUrl === undefined ? undefined : canonicalUrl(rawUrl);
  for (const key of ['publishedAt', 'updatedAt', 'observedAt'] as const) {
    if (message[key] !== undefined && !isIso(message[key])) invalid(`messages[${index}].${key} 必须为 ISO 时间`);
  }
  const publishedAt = message.publishedAt as string | undefined;
  const updatedAt = message.updatedAt as string | undefined;
  const observedAt = message.observedAt as string | undefined;
  if (publishedAt && updatedAt && Date.parse(updatedAt) < Date.parse(publishedAt)) invalid(`messages[${index}] updatedAt 早于 publishedAt`);
  const versionLabel = boundedString(message.versionLabel, `messages[${index}].versionLabel`, 128);
  const correspondenceId = boundedString(message.correspondenceId, `messages[${index}].correspondenceId`, 256);
  const normalizedText = text ? normalizeForMatch(text) : '';
  const normalizedTitle = title ? normalizeForMatch(title) : '';
  return {
    index, position: index, platform: platform as MessagePlatform, id, account,
    ...(title !== undefined ? { title } : {}),
    ...(text !== undefined ? { text } : {}),
    ...(url !== undefined ? { url: url.safe, canonicalUrl: url.canonical } : {}),
    ...(publishedAt !== undefined ? { publishedAt } : {}),
    ...(updatedAt !== undefined ? { updatedAt } : {}),
    ...(observedAt !== undefined ? { observedAt } : {}),
    ...(versionLabel !== undefined ? { versionLabel } : {}),
    ...(correspondenceId !== undefined ? { correspondenceId } : {}),
    ...(message.source !== undefined ? { source: sourceRef(message.source) } : {}),
    metadata: metadata(message.metadata),
    normalizedText, normalizedTitle,
    digest: digest(normalizedText + '\u0000' + normalizedTitle),
    bytes: messageBytes(raw as MessageInput),
  };
}

function timeOf(message: NormalizedMessage): number | undefined {
  const value = message.publishedAt ?? message.observedAt;
  return value === undefined ? undefined : Date.parse(value);
}

function inWindow(message: NormalizedMessage, window: { from?: string; to?: string } | undefined): boolean {
  if (!window) return true;
  const time = timeOf(message);
  if (time === undefined) return false;
  if (window.from !== undefined && time < Date.parse(window.from)) return false;
  if (window.to !== undefined && time > Date.parse(window.to)) return false;
  return true;
}

function timeRange(messages: NormalizedMessage[]): { from?: string; to?: string } {
  const times = messages.map(timeOf).filter((value): value is number => value !== undefined).sort((a, b) => a - b);
  if (!times.length) return {};
  const asIso = (value: number) => new Date(value).toISOString();
  return { from: asIso(times[0]!), to: asIso(times[times.length - 1]!) };
}

function groupMember(message: NormalizedMessage, members: NormalizedMessage[]): GroupMember {
  return {
    index: message.index, platform: message.platform, id: message.id, account: message.account,
    observedCount: members.filter(member => member.platform === message.platform && member.id === message.id).length,
    firstIndex: message.index, lastIndex: message.index,
    timeRange: timeRange([message]),
    ...(message.source !== undefined ? { source: message.source } : {}),
    contentDigest: digest(message.normalizedText || message.normalizedTitle || message.id),
    ...(message.versionLabel !== undefined ? { versionLabel: message.versionLabel } : {}),
    ...(message.publishedAt !== undefined ? { publishedAt: message.publishedAt } : {}),
    ...(message.updatedAt !== undefined ? { updatedAt: message.updatedAt } : {}),
  };
}

class UnionFind {
  private readonly parent: number[];
  constructor(size: number) { this.parent = Array.from({ length: size }, (_, index) => index); }
  find(value: number): number {
    while (this.parent[value] !== value) { this.parent[value] = this.parent[this.parent[value]!]!; value = this.parent[value]!; }
    return value;
  }
  union(left: number, right: number): void { const a = this.find(left), b = this.find(right); if (a !== b) this.parent[b] = a; }
}

function confirmedGroups(messages: NormalizedMessage[]): DuplicateGroup[] {
  const union = new UnionFind(messages.length);
  const basis = new Map<number, Set<string>>();
  const add = (left: number, right: number, reason: string) => {
    union.union(left, right);
    for (const position of [left, right]) {
      const set = basis.get(position) ?? new Set<string>(); set.add(reason); basis.set(position, set);
    }
  };
  const byId = new Map<string, number>();
  const byCorrespondence = new Map<string, number>();
  for (const message of messages) {
    const idKey = message.account + '\u0000' + message.platform + '\u0000' + message.id;
    if (byId.has(idKey)) add(byId.get(idKey)!, message.position, 'same-stable-id'); else byId.set(idKey, message.position);
    if (message.correspondenceId) {
      const key = message.correspondenceId;
      if (byCorrespondence.has(key)) add(byCorrespondence.get(key)!, message.position, 'explicit-correspondence'); else byCorrespondence.set(key, message.position);
    }
  }
  // Exact full body across platform entries, only when no conflicting source/version/context exists.
  for (let left = 0; left < messages.length; left++) {
    const a = messages[left]!;
    if (!a.text || a.metadata.truncated || a.normalizedText.length < MIN_FULL_BODY) continue;
    for (let right = left + 1; right < messages.length; right++) {
      const b = messages[right]!;
      if (a.platform === b.platform || a.account !== b.account) continue;
      if (!b.text || b.metadata.truncated || b.normalizedText !== a.normalizedText || b.normalizedText.length < MIN_FULL_BODY) continue;
      if (a.publishedAt && b.publishedAt && a.publishedAt !== b.publishedAt) continue;
      if (a.title && b.title && a.normalizedTitle !== b.normalizedTitle) continue;
      if (a.canonicalUrl && b.canonicalUrl && a.canonicalUrl !== b.canonicalUrl) continue;
      add(a.position, b.position, 'exact-full-content');
    }
  }
  const groups = new Map<number, NormalizedMessage[]>();
  for (const message of messages) {
    const root = union.find(message.position);
    const list = groups.get(root) ?? []; list.push(message); groups.set(root, list);
  }
  const result: DuplicateGroup[] = [];
  for (const members of groups.values()) {
    if (members.length < 2) continue;
    const representative = members.find(member => member.text || member.title || member.url) ?? members[0]!;
    const reasons = new Set<string>();
    for (const member of members) for (const reason of basis.get(member.position) ?? []) reasons.add(reason);
    const digestSet = new Set(members.map(member => digest(member.normalizedText || member.normalizedTitle)));
    result.push({
      groupId: 'dup-' + digest(members.map(member => member.platform + ':' + member.id).join('|')).slice(0, 16),
      confirmed: true,
      folded: false,
      representativeIndex: representative.index,
      matchBasis: [...reasons].sort(),
      members: members.map(member => groupMember(member, members)),
      observedCount: members.length,
      versionVaries: digestSet.size > 1,
      crossAccount: new Set(members.map(member => member.account)).size > 1,
      timeRange: timeRange(members),
    });
  }
  return result.sort((a, b) => a.representativeIndex - b.representativeIndex);
}

function suspectedGroups(messages: NormalizedMessage[]): DuplicateGroup[] {
  const result: DuplicateGroup[] = [];
  const anchored = new Map<number, NormalizedMessage[]>(); // representative index -> members
  for (const message of messages) {
    const signals = new Set<string>();
    let anchor: number | undefined;
    for (const [representative, members] of anchored) {
      const head = members[0]!;
      if (message.account !== head.account) continue;
      const current = new Set<string>();
      if (message.canonicalUrl && head.canonicalUrl && message.canonicalUrl === head.canonicalUrl) current.add('same-landing-link');
      if (message.normalizedTitle && head.normalizedTitle && message.normalizedTitle.length >= 8) {
        if (similarity(message.normalizedTitle, head.normalizedTitle) >= 0.7) current.add('similar-title');
      }
      const body = message.normalizedText || message.normalizedTitle;
      const headBody = head.normalizedText || head.normalizedTitle;
      if (body && headBody) {
        if (Math.min(body.length, headBody.length) <= SHORT_TEMPLATE_MAX && body === headBody) current.add('short-template');
        else if (body.length >= 30 && similarity(body, headBody) >= SIMILARITY_THRESHOLD) current.add('similar-body');
      }
      if (message.metadata.truncated || head.metadata.truncated) {
        if (body && headBody && (body.startsWith(headBody.slice(0, Math.min(headBody.length, 24))) || headBody.startsWith(body.slice(0, Math.min(body.length, 24))))) current.add('truncated-prefix');
      }
      if (current.size) {
        for (const signal of current) signals.add(signal);
        anchor = representative;
      }
    }
    if (anchor === undefined) anchored.set(message.index, [message]);
    else anchored.get(anchor)!.push(message);
    if (signals.size) (message as NormalizedMessage & { suspectedSignals?: string[] }).suspectedSignals = [...signals].sort();
  }
  for (const members of anchored.values()) {
    if (members.length < 2) continue;
    const first = members[0]!;
    const signals = new Set<string>();
    for (const member of members) for (const signal of ((member as NormalizedMessage & { suspectedSignals?: string[] }).suspectedSignals ?? [])) signals.add(signal);
    result.push({
      groupId: 'suspect-' + digest(members.map(member => member.platform + ':' + member.id).join('|')).slice(0, 16),
      confirmed: false,
      folded: false,
      representativeIndex: first.index,
      matchBasis: [...signals].sort(),
      members: members.map(member => groupMember(member, members)),
      observedCount: members.length,
      versionVaries: new Set(members.map(member => digest(member.normalizedText || member.normalizedTitle))).size > 1,
      crossAccount: false,
      timeRange: timeRange(members),
      signals: [...signals].sort(),
    });
  }
  return result.sort((a, b) => a.representativeIndex - b.representativeIndex);
}

function excerpt(message: NormalizedMessage): string | undefined {
  const value = message.text ?? message.title;
  if (!value) return undefined;
  return value.length <= 160 ? value : value.slice(0, 157) + '...';
}

function promotionFor(message: NormalizedMessage): PromotionLabel {
  const labels = (message.metadata.platformLabels ?? []).filter(label => PLATFORM_LABEL.test(label));
  const content = (message.title ?? '') + '\n' + (message.text ?? '');
  const denial = CONTENT_DENIAL.test(content);
  const disclosure = CONTENT_DISCLOSURE.test(content.replace(new RegExp(CONTENT_DENIAL.source, 'gi'), ' '));
  const cta = PURCHASE_CTA.test(content);
  const price = PRICE.test(content);
  const affiliateUrl = message.canonicalUrl ? /(?:[?&](?:aff|affiliate|ref|coupon|promo)|\/(?:aff|referral)(?:\/|$))/i.test(message.canonicalUrl) : false;
  const conflicts: string[] = [];
  if (labels.length && denial) conflicts.push('content-denies-promotion');
  if (labels.length) {
    return {
      index: message.index, platform: message.platform, id: message.id, account: message.account,
      category: 'platform-declared-promotion', basis: ['platform-label:' + labels.join(',')], source: 'platform-fact',
      platformLabels: labels, conflicts, ...(excerpt(message) ? { excerpt: excerpt(message) } : {}),
    };
  }
  if (disclosure && denial) {
    return {
      index: message.index, platform: message.platform, id: message.id, account: message.account,
      category: 'unknown', basis: ['contradictory-content-evidence'], source: 'system-inference',
      platformLabels: [], conflicts: ['content-claims-and-denies-promotion'], ...(excerpt(message) ? { excerpt: excerpt(message) } : {}),
    };
  }
  if (disclosure || (cta && (price || affiliateUrl))) {
    const basis = [
      ...(disclosure ? ['content-disclosure'] : []),
      ...(cta ? ['purchase-cta'] : []),
      ...(price ? ['price-claim'] : []),
      ...(affiliateUrl ? ['affiliate-link'] : []),
    ];
    return {
      index: message.index, platform: message.platform, id: message.id, account: message.account,
      category: 'content-supported-promotion', basis, source: 'system-inference',
      platformLabels: [], conflicts: denial ? ['content-denies-promotion'] : [], ...(excerpt(message) ? { excerpt: excerpt(message) } : {}),
    };
  }
  return {
    index: message.index, platform: message.platform, id: message.id, account: message.account,
    category: 'unknown', basis: [denial ? 'content-denies-promotion' : 'no-platform-flag-and-insufficient-content-evidence'], source: 'system-inference',
    platformLabels: [], conflicts: [], ...(excerpt(message) ? { excerpt: excerpt(message) } : {}),
  };
}

/** Explicit, bounded derivation. It never fetches, refetches, paginates or persists input. */
export function analyzeMessages(input: MessageAnalysisInput): MessageAnalysisResult {
  if (!input || typeof input !== 'object' || Array.isArray(input)) invalid('输入必须是对象');
  const allowed = new Set(['operation', 'scope', 'messages', 'window', 'frequency', 'maxMessages', 'maxBytes']);
  if (Object.keys(input).some(key => !allowed.has(key))) invalid('输入包含未声明字段');
  const operation = input.operation ?? 'both';
  if (operation !== 'deduplicate' && operation !== 'promotion' && operation !== 'both') invalid('operation 仅支持 deduplicate/promotion/both');
  const scope = input.scope;
  if (!scope || typeof scope !== 'object' || Array.isArray(scope)) invalid('scope 必须是对象');
  if (Object.keys(scope).some(key => !['taskId', 'platforms', 'accounts'].includes(key))) invalid('scope 仅支持 taskId/platforms/accounts');
  if (typeof scope.taskId !== 'string' || !scope.taskId.trim() || scope.taskId.length > 128) invalid('scope.taskId 必须是不超过 128 字符的非空字符串');
  if (!Array.isArray(scope.platforms) || scope.platforms.length < 1 || scope.platforms.length > MESSAGE_PLATFORMS.length) invalid('scope.platforms 必须为 1..8 项数组');
  const platforms = new Set<string>();
  for (const platform of scope.platforms) {
    if (typeof platform !== 'string' || !(MESSAGE_PLATFORMS as readonly string[]).includes(platform)) invalid('scope.platforms 包含未知平台');
    if (platforms.has(platform)) invalid('scope.platforms 不得重复');
    platforms.add(platform);
  }
  let accounts: Map<string, Set<string>> | undefined;
  const declaredAccounts: Array<{ platform: string; account: string }> = [];
  if (scope.accounts !== undefined) {
    if (!Array.isArray(scope.accounts) || scope.accounts.length < 1 || scope.accounts.length > MESSAGE_PLATFORMS.length * 8) invalid('scope.accounts 必须为 1..64 项数组');
    accounts = new Map();
    for (const entry of scope.accounts) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry) || Object.keys(entry).some(key => !['platform', 'account'].includes(key))) invalid('scope.accounts 项仅支持 platform/account');
      if (typeof entry.platform !== 'string' || !platforms.has(entry.platform)) invalid('scope.accounts.platform 必须在 scope.platforms 内');
      if (typeof entry.account !== 'string') invalid('scope.accounts.account 必须是字符串');
      const account = validateAccountSlot(entry.account);
      const set = accounts.get(entry.platform) ?? new Set<string>();
      if (set.has(account)) invalid('scope.accounts 不得重复');
      set.add(account); accounts.set(entry.platform, set);
      declaredAccounts.push({ platform: entry.platform, account });
    }
  }
  const maxMessages = input.maxMessages ?? DEFAULT_MAX_MESSAGES;
  if (typeof maxMessages !== 'number' || !Number.isSafeInteger(maxMessages) || maxMessages < 1 || maxMessages > HARD_MAX_MESSAGES) invalid(`maxMessages 必须为 1..${HARD_MAX_MESSAGES} 的安全整数`);
  const maxBytes = input.maxBytes ?? DEFAULT_MAX_BYTES;
  if (typeof maxBytes !== 'number' || !Number.isSafeInteger(maxBytes) || maxBytes < 1024 || maxBytes > HARD_MAX_BYTES) invalid(`maxBytes 必须为 1024..${HARD_MAX_BYTES} 的安全整数`);
  if (!Array.isArray(input.messages) || input.messages.length < 1 || input.messages.length > HARD_MAX_MESSAGES) invalid(`messages 必须为 1..${HARD_MAX_MESSAGES} 项数组`);
  const window = input.window;
  let resolvedWindow: { from?: string; to?: string } | undefined;
  if (window !== undefined) {
    if (!window || typeof window !== 'object' || Array.isArray(window) || Object.keys(window).some(key => !['from', 'to'].includes(key))) invalid('window 仅支持 from/to');
    if (window.from !== undefined && !isIso(window.from)) invalid('window.from 必须为 ISO 时间');
    if (window.to !== undefined && !isIso(window.to)) invalid('window.to 必须为 ISO 时间');
    if (window.from && window.to && Date.parse(window.from) > Date.parse(window.to)) invalid('window.from 晚于 window.to');
    resolvedWindow = { ...(window.from ? { from: window.from } : {}), ...(window.to ? { to: window.to } : {}) };
  }
  const minOccurrencesRaw = input.frequency?.minOccurrences;
  if (input.frequency !== undefined && (!input.frequency || typeof input.frequency !== 'object' || Array.isArray(input.frequency) || Object.keys(input.frequency).some(key => key !== 'minOccurrences'))) invalid('frequency 仅支持 minOccurrences');
  if (minOccurrencesRaw !== undefined && (typeof minOccurrencesRaw !== 'number' || !Number.isSafeInteger(minOccurrencesRaw) || minOccurrencesRaw < 2 || minOccurrencesRaw > 100)) invalid('frequency.minOccurrences 必须为 2..100 的安全整数');
  const minOccurrences = minOccurrencesRaw ?? DEFAULT_MIN_OCCURRENCES;

  const messages: NormalizedMessage[] = [];
  const unprocessed: MessageAnalysisResult['unprocessed'] = [];
  let processedBytes = 0;
  let exhausted = false;
  for (let index = 0; index < input.messages.length; index++) {
    const raw = input.messages[index]!;
    const normalized = validateMessage(raw, index, platforms, accounts, accounts !== undefined);
    if (messages.length >= maxMessages) {
      unprocessed.push({ index, platform: normalized.platform, id: normalized.id, account: normalized.account, code: 'budget.messages' });
      exhausted = true;
      continue;
    }
    if (processedBytes + normalized.bytes > maxBytes) {
      unprocessed.push({ index, platform: normalized.platform, id: normalized.id, account: normalized.account, code: 'budget.bytes' });
      exhausted = true;
      continue;
    }
    processedBytes += normalized.bytes;
    if (resolvedWindow !== undefined) {
      if (timeOf(normalized) === undefined) { normalized.unprocessed = { code: 'window.missing-time', detail: 'publishedAt/observedAt 缺失，无法确认是否在时间窗内' }; unprocessed.push({ index, platform: normalized.platform, id: normalized.id, account: normalized.account, code: 'window.missing-time', detail: normalized.unprocessed.detail }); continue; }
      if (!inWindow(normalized, resolvedWindow)) { normalized.unprocessed = { code: 'window.outside', detail: '消息时间不在调用方声明的时间窗内' }; unprocessed.push({ index, platform: normalized.platform, id: normalized.id, account: normalized.account, code: 'window.outside', detail: normalized.unprocessed.detail }); continue; }
    }
    normalized.position = messages.length;
    messages.push(normalized);
  }

  const wantedDedupe = operation === 'deduplicate' || operation === 'both';
  const wantedPromotion = operation === 'promotion' || operation === 'both';
  const confirmed = wantedDedupe ? confirmedGroups(messages) : [];
  for (const group of confirmed) group.folded = group.observedCount >= minOccurrences;
  const confirmedIndexes = new Set(confirmed.flatMap(group => group.members.map(member => member.index)));
  const suspected = wantedDedupe ? suspectedGroups(messages.filter(message => !confirmedIndexes.has(message.index))) : [];
  const promotions = wantedPromotion ? messages.map(promotionFor) : [];
  const processed = new Map(messages.map(message => [message.index, message]));
  const confirmedByIndex = new Map<number, { groupId: string; folded: boolean; representativeIndex: number }>();
  for (const group of confirmed) for (const member of group.members) confirmedByIndex.set(member.index, { groupId: group.groupId, folded: group.folded, representativeIndex: group.representativeIndex });
  const suspectedByIndex = new Map<number, string>();
  for (const group of suspected) for (const member of group.members) suspectedByIndex.set(member.index, group.groupId);
  const unprocessedByIndex = new Map(unprocessed.map(item => [item.index, item]));
  const items: DerivedItem[] = Array.from({ length: input.messages.length }, (_, index) => {
    const raw = input.messages[index]!;
    const message = processed.get(index);
    const account = message?.account ?? unprocessedByIndex.get(index)?.account ?? 'default';
    const base = { index, platform: (message?.platform ?? String(raw.platform)) as MessagePlatform, id: message?.id ?? String(raw.id), account };
    const skipped = unprocessedByIndex.get(index);
    if (skipped) return { ...base, disposition: 'unprocessed' as const };
    const confirmedGroup = confirmedByIndex.get(index);
    if (confirmedGroup) {
      if (!confirmedGroup.folded) return { ...base, disposition: 'retained' as const, groupId: confirmedGroup.groupId };
      return { ...base, disposition: index === confirmedGroup.representativeIndex ? 'representative' as const : 'folded' as const, groupId: confirmedGroup.groupId };
    }
    const suspectedGroup = suspectedByIndex.get(index);
    if (suspectedGroup) return { ...base, disposition: 'suspected' as const, groupId: suspectedGroup };
    return { ...base, disposition: 'retained' as const };
  });

  const limitations: string[] = [];
  if (exhausted) limitations.push('输入超出调用方条数或字节预算，未处理项已逐条列出；频次只按已处理输入统计，不代表平台全量。');
  if (resolvedWindow) limitations.push('时间窗按 publishedAt 优先、缺失时按 observedAt 解释；时间缺失或越界项未参与统计。');
  if (confirmed.some(group => !group.folded)) limitations.push('存在已确认重复但未达高频门槛的组；原项保留且未折叠。');
  if (suspected.length) limitations.push('疑似重复组仅提示关系，从未折叠；弱关联不作为已确认分组。');
  if (wantedPromotion) limitations.push('缺少平台推广标记不等于已确认非推广；unknown 表示证据不足或相互矛盾，标签不跨成员传播。');
  limitations.push('派生结果只针对本次输入；未跨平台取数、补翻页、重排或长期建库。');

  return {
    rulesVersion: MESSAGE_RULES_VERSION,
    operation,
    scope: { taskId: scope.taskId, platforms: [...scope.platforms], accounts: declaredAccounts },
    budget: { maxMessages, maxBytes, processedMessages: messages.length, processedBytes, exhausted, ...(resolvedWindow ? { window: resolvedWindow } : {}) },
    frequency: { minOccurrences, source: minOccurrencesRaw === undefined ? 'versioned-default' : 'caller' },
    items,
    duplicates: confirmed,
    suspected,
    promotions,
    unprocessed,
    limitations,
    rules: { similarityThreshold: SIMILARITY_THRESHOLD, minFullBodyLength: MIN_FULL_BODY, shortTemplateMaxLength: SHORT_TEMPLATE_MAX, defaultMinOccurrences: DEFAULT_MIN_OCCURRENCES },
  };
}
