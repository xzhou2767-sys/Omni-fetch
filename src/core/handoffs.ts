import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { config } from './config.js';
import { AppError, isAppError } from './errors.js';
import { handoffStoreCodes, opsStage, type HandoffStoreStage } from './ops-audit.js';
import { replaceOpsFile, safePath } from './ops-storage.js';
import { acquireProfileLock } from './profile-lock.js';
import { publicOutput } from './public-output.js';
import { validateAccountSlot } from './account-context.js';
import { MESSAGE_PLATFORMS } from './message-analysis.js';
import type {Deadline} from './deadline.js';

export type HandoffStatus = 'waiting_for_human' | 'in_progress' | 'human_completed' | 'resumed_ok' | 'expired' | 'cancelled';
export type HandoffReason = 'login_required' | 'verification_required' | 'account_locked';
export type HandoffHumanAction = 'login' | 'verify' | 'review-lock';

export interface HandoffOriginalRequest {
  operation: string;
  surface?: string;
  target?: string;
  query?: string;
  parent?: string;
  nextCursor?: string;
  requestDigest?: string;
}

export interface HandoffPartialDelivery {
  batchId?: string;
  deliveredCount?: number;
  collectedAt?: string;
}

export interface HandoffVerificationFacts {
  humanActionCompleted: boolean;
  identityVerified: boolean;
  targetBatchAcquired: boolean;
  checkedAt: string;
  note?: string;
}

/** Sanitized, non-credential, non-replayable pause ticket persisted in <OMNI_DATA_DIR>/ops/handoffs.json. */
export interface PendingHandoffTicket {
  ticketId: string;
  status: HandoffStatus;
  platform: string;
  accountRef: { platform: string; account: string };
  identity: 'anonymous' | 'managed';
  reason: HandoffReason;
  humanAction: HandoffHumanAction;
  originalRequest: HandoffOriginalRequest;
  partialDelivery?: HandoffPartialDelivery;
  stoppedStage: string;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
  verification?: HandoffVerificationFacts;
  attemptId?:string;
}

export interface CreateHandoffTicketInput {
  platform: string;
  account?: string;
  identity: 'anonymous' | 'managed';
  reason: HandoffReason;
  humanAction: HandoffHumanAction;
  originalRequest: HandoffOriginalRequest;
  partialDelivery?: HandoffPartialDelivery;
  stoppedStage: string;
  ttlMs?: number;
  nowMs?: number;
}

export interface HandoffStoreOptions {
  opsDir?: string;
  nowMs?: number;
  signal?:AbortSignal;
  deadline?:Deadline;
}

interface HandoffStoreFile {
  version: 1;
  updatedAt: string;
  tickets: PendingHandoffTicket[];
}

export const DEFAULT_HANDOFF_TTL_MS = 30 * 60 * 1000;
export const MAX_HANDOFF_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_STORED_TICKETS = 200;

export function opsDirectory(options: { opsDir?: string } = {}): string {
  return options.opsDir ?? path.join(config.dataDir, 'ops');
}

export function handoffsFilePath(options: { opsDir?: string } = {}): string {
  return path.join(opsDirectory(options), 'handoffs.json');
}

function sanitizeTicket(ticket: PendingHandoffTicket): PendingHandoffTicket {
  // Durable operations records accept a stricter text projection than business
  // raw. Retain ordinary queries/parent IDs, never known replayable material.
  const sanitizeText = (value: string): string => value
    .replace(/([?&#;])([^=&#;\s]+)=([^&#;\s]*)/g, (all, prefix: string, key: string) => {
      let decoded = key;
      try { decoded = decodeURIComponent(key.replace(/\+/g, ' ')); } catch { /* retain literal malformed key */ }
      const normalized = decoded.toLowerCase().replace(/[^a-z0-9]/g, '');
      return /^(?:cfchl|challengetoken|captchatoken|verifytoken|accesstoken|refreshtoken|password|cookie|authorization|authtoken|sessionid|sessdata|(?:dpapi)?ciphertext)/.test(normalized)
        ? prefix + key + '=[REDACTED]' : all;
    })
    // For free text an unquoted assignment owns the rest of its line. In
    // particular "Bearer <token>" and multiword passwords cannot leave tails.
    .replace(/\b(?:password|passwd|cookie|authorization|auth[_-]?token|sessionid|sessdata|(?:dpapi)?ciphertext|challenge[_-]?token|captcha[_-]?token|verify[_-]?token)\s*[:=]\s*(?:"[^"\r\n]*(?:"|$)|'[^'\r\n]*(?:'|$)|[^\r\n]*)/gim, '[REDACTED]');
  const walk = (value: unknown): unknown => typeof value === 'string' ? sanitizeText(value)
    : Array.isArray(value) ? value.map(walk)
    : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, walk(item)])) : value;
  return walk(publicOutput(ticket)) as PendingHandoffTicket;
}

function effectiveStatus(ticket: PendingHandoffTicket, nowMs: number): HandoffStatus {
  if (['resumed_ok', 'expired', 'cancelled'].includes(ticket.status)) return ticket.status;
  const expiresMs = Date.parse(ticket.expiresAt);
  if (!Number.isFinite(expiresMs) || nowMs >= expiresMs) return 'expired';
  return ticket.status;
}

function projectTicket(ticket: PendingHandoffTicket, nowMs: number): PendingHandoffTicket {
  const status = effectiveStatus(ticket, nowMs);
  return sanitizeTicket(status === ticket.status ? ticket : { ...ticket, status });
}

async function readStoreUnlocked(file: string): Promise<HandoffStoreFile> {
  let info: Awaited<ReturnType<typeof lstat>>;
  try { info = await lstat(file); }
  catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'ENOENT') {
      return { version: 1, updatedAt: new Date(0).toISOString(), tickets: [] };
    }
    throw cause;
  }
  if (!info.isFile() || info.isSymbolicLink()) throw new AppError('internal', '暂停票据存储文件不安全');
  let parsed: unknown;
  try { parsed = JSON.parse(await readFile(file, 'utf8')); }
  catch { throw new AppError('internal', '暂停票据存储文件损坏'); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new AppError('internal', '暂停票据存储格式无效');
  const record = parsed as Record<string, unknown>;
  if (record.version !== 1 || !Array.isArray(record.tickets)) throw new AppError('internal', '暂停票据存储版本无效');
  return {
    version: 1,
    updatedAt: typeof record.updatedAt === 'string' ? record.updatedAt : new Date().toISOString(),
    tickets: record.tickets as PendingHandoffTicket[],
  };
}

async function writeStoreUnlocked(dir: string, file: string, store: HandoffStoreFile,beforePublish?:()=>void): Promise<void> {
  const temp = path.join(dir, `.handoffs-${randomBytes(8).toString('hex')}.tmp`);
  const scrubbed: HandoffStoreFile = {
    version: 1,
    updatedAt: store.updatedAt,
    tickets: store.tickets.slice(-MAX_STORED_TICKETS).map(sanitizeTicket),
  };
  let stage: HandoffStoreStage = 'check-before-temp';
  try {
    beforePublish?.();
    stage = 'write-temp';
    await writeFile(temp, JSON.stringify(scrubbed, null, 2), { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    await replaceOpsFile(temp, file, async () => {
      stage = 'check-before-publish';
      await safePath(dir, path.basename(file));
      beforePublish?.();
      stage = 'publish';
    });
  } catch (cause) {
    if (isAppError(cause)) {
      opsStage(`handoff-control-${stage}-${cause.code}`);
      throw cause;
    }
    const nativeCode = cause && typeof cause === 'object' ? Object.getOwnPropertyDescriptor(cause, 'code')?.value : undefined;
    const code = handoffStoreCodes.find(value => value === nativeCode) ?? 'UNKNOWN';
    opsStage(`handoff-store-${stage}-${code.toLowerCase()}`);
    throw new AppError('internal', '无法保存暂停票据', { cause, hint: `本地票据 ${stage} 失败（${code}），请检查本机存储` });
  } finally {
    await unlink(temp).catch(() => undefined);
  }
}

async function withHandoffLock<T>(dir: string, task: () => Promise<T>,options:HandoffStoreOptions={}): Promise<T> {
  await safePath(dir);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const lock = await safePath(dir, '.handoffs-lock-root');
  const release = await acquireProfileLock(lock, Math.min(10000,options.deadline?.remaining()??10000),options.signal);
  try { if(options.signal?.aborted)throw new AppError('timeout','票据事件已取消');options.deadline?.remaining();return await task(); }
  finally { await release(); }
}

export async function createHandoffTicket(
  input: CreateHandoffTicketInput,
  options: HandoffStoreOptions = {},
): Promise<PendingHandoffTicket> {
  const platform = input.platform;
  if (!(MESSAGE_PLATFORMS as readonly string[]).includes(platform)) {
    throw new AppError('unsupported', '未知平台: ' + platform);
  }
  const account = validateAccountSlot(input.account ?? 'default');
  const nowMs = options.nowMs ?? input.nowMs ?? Date.now();
  const ttlMs = input.ttlMs ?? DEFAULT_HANDOFF_TTL_MS;
  if (!Number.isSafeInteger(ttlMs) || ttlMs < 1_000 || ttlMs > MAX_HANDOFF_TTL_MS) {
    throw new AppError('invalid_argument', '暂停票据 TTL 须为 1000..86400000 毫秒');
  }
  const nowIso = new Date(nowMs).toISOString();
  const ticket: PendingHandoffTicket = sanitizeTicket({
    ticketId: 'handoff.' + randomUUID(),
    status: 'waiting_for_human',
    platform,
    accountRef: { platform, account },
    identity: input.identity,
    reason: input.reason,
    humanAction: input.humanAction,
    originalRequest: {
      operation: input.originalRequest.operation,
      ...(input.originalRequest.surface !== undefined ? { surface: input.originalRequest.surface } : {}),
      ...(input.originalRequest.target !== undefined ? { target: input.originalRequest.target } : {}),
      ...(input.originalRequest.query !== undefined ? { query: input.originalRequest.query } : {}),
      ...(input.originalRequest.parent !== undefined ? { parent: input.originalRequest.parent } : {}),
      ...(input.originalRequest.nextCursor !== undefined ? { nextCursor: input.originalRequest.nextCursor } : {}),
      ...(input.originalRequest.requestDigest !== undefined ? {requestDigest:input.originalRequest.requestDigest}:{}),
    },
    ...(input.partialDelivery ? { partialDelivery: input.partialDelivery } : {}),
    stoppedStage: input.stoppedStage,
    createdAt: nowIso,
    updatedAt: nowIso,
    expiresAt: new Date(nowMs + ttlMs).toISOString(),
  });
  const dir = opsDirectory(options);
  const file = handoffsFilePath(options);
  await withHandoffLock(dir, async () => {
    const store = await readStoreUnlocked(file);
    const updatedTickets = store.tickets.map(item => projectTicket(item, nowMs));
    updatedTickets.push(ticket);
    await writeStoreUnlocked(dir, file, { version: 1, updatedAt: nowIso, tickets: updatedTickets });
  });
  return ticket;
}

export interface ListHandoffFilter {
  platform?: string;
  account?: string;
  status?: HandoffStatus;
  includeExpired?: boolean;
}

/** Purely offline local read; never launches browsers or issues platform requests. */
export async function listHandoffTickets(
  filter: ListHandoffFilter = {},
  options: HandoffStoreOptions = {},
): Promise<{
  opsFile: string;
  tickets: PendingHandoffTicket[];
  totalCount: number;
  activeCount: number;
  observationKind: 'local_ops_store_only';
}> {
  if (filter.platform !== undefined && !(MESSAGE_PLATFORMS as readonly string[]).includes(filter.platform)) {
    throw new AppError('unsupported', '未知平台: ' + filter.platform);
  }
  const accountFilter = filter.account !== undefined ? validateAccountSlot(filter.account) : undefined;
  const nowMs = options.nowMs ?? Date.now();
  const file = handoffsFilePath(options);
  const store = await readStoreUnlocked(file);
  const projected = store.tickets.map(item => projectTicket(item, nowMs));
  const activeCount = projected.filter(t => ['waiting_for_human', 'in_progress', 'human_completed'].includes(t.status)).length;
  const filtered = projected.filter(t => {
    if (filter.platform !== undefined && t.platform !== filter.platform) return false;
    if (accountFilter !== undefined && t.accountRef.account !== accountFilter) return false;
    if (filter.status !== undefined && t.status !== filter.status) return false;
    if (!filter.includeExpired && filter.status !== 'expired' && t.status === 'expired') return false;
    return true;
  });
  return {
    opsFile: file,
    tickets: filtered,
    totalCount: projected.length,
    activeCount,
    observationKind: 'local_ops_store_only',
  };
}

export async function getHandoffTicket(ticketId: string, options: HandoffStoreOptions = {}): Promise<PendingHandoffTicket | null> {
  const nowMs = options.nowMs ?? Date.now();
  const store = await readStoreUnlocked(handoffsFilePath(options));
  const found = store.tickets.find(item => item.ticketId === ticketId);
  return found ? projectTicket(found, nowMs) : null;
}

/** Cross-process attempt ownership. Cancellation uses the independent store
 * lock, so a long read never blocks the public cancel operation. */
export async function withHandoffResumeLock<T>(ticketId:string,budgetMs:number,task:()=>Promise<T>,options:HandoffStoreOptions={}):Promise<T>{
 const root=path.join(opsDirectory(options),'resume-'+createHash('sha256').update(ticketId).digest('hex'));
 const release=await acquireProfileLock(root,Math.min(budgetMs,options.deadline?.remaining()??budgetMs),options.signal);try{return await task();}finally{await release();}
}

/** Records separated three-fact recovery outcomes (F09 R4 / V15-Handoff).
 * Expired or cancelled tickets cannot be auto-extended or replayed;
 * humanActionCompleted alone NEVER marks a ticket as resumed_ok. */
export async function recordHandoffVerification(
  ticketId: string,
  facts: { humanActionCompleted: boolean; identityVerified: boolean; targetBatchAcquired: boolean; note?: string },
  options: HandoffStoreOptions = {},
): Promise<PendingHandoffTicket> {
  const nowMs = options.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const dir = opsDirectory(options);
  const file = handoffsFilePath(options);
  return withHandoffLock(dir, async () => {
    const store = await readStoreUnlocked(file);
    const index = store.tickets.findIndex(item => item.ticketId === ticketId);
    if (index < 0) throw new AppError('not_found', '暂停票据不存在: ' + ticketId);
    const current = projectTicket(store.tickets[index]!, nowMs);
    if (current.status === 'expired') {
      store.tickets[index] = current;
      await writeStoreUnlocked(dir, file, { version: 1, updatedAt: nowIso, tickets: store.tickets });
      throw new AppError('invalid_argument', '暂停票据已过期，不能自动续期或重放，请发起新的显式调用');
    }
    if (current.status === 'cancelled') {
      throw new AppError('invalid_argument', '暂停票据已取消，不能恢复，请发起新的显式调用');
    }
    const nextStatus: HandoffStatus =
      facts.humanActionCompleted && facts.identityVerified && facts.targetBatchAcquired
        ? 'resumed_ok'
        : facts.humanActionCompleted
          ? 'human_completed'
          : 'in_progress';
    const updated: PendingHandoffTicket = sanitizeTicket({
      ...current,
      status: nextStatus,
      updatedAt: nowIso,
      verification: {
        humanActionCompleted: facts.humanActionCompleted,
        identityVerified: facts.identityVerified,
        targetBatchAcquired: facts.targetBatchAcquired,
        checkedAt: nowIso,
        ...(facts.note ? { note: facts.note } : {}),
      },
    });
    store.tickets[index] = updated;
    await writeStoreUnlocked(dir, file, { version: 1, updatedAt: nowIso, tickets: store.tickets });
    return updated;
  });
}

export async function cancelHandoffTicket(ticketId: string, options: HandoffStoreOptions = {}): Promise<PendingHandoffTicket> {
  const nowMs = options.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const dir = opsDirectory(options);
  const file = handoffsFilePath(options);
  return withHandoffLock(dir, async () => {
    const store = await readStoreUnlocked(file);
    const index = store.tickets.findIndex(item => item.ticketId === ticketId);
    if (index < 0) throw new AppError('not_found', '暂停票据不存在: ' + ticketId);
    const current = projectTicket(store.tickets[index]!, nowMs);
    const updated: PendingHandoffTicket = sanitizeTicket({
      ...current,
      status: current.status === 'resumed_ok' ? 'resumed_ok' : 'cancelled',
      updatedAt: nowIso,
    });
    store.tickets[index] = updated;
    await writeStoreUnlocked(dir, file, { version: 1, updatedAt: nowIso, tickets: store.tickets });
    return updated;
  });
}

/** Atomic attempt/event transitions. Facts cannot be supplied by a public
 * caller; each event is emitted only after its corresponding operation returns. */
export async function advanceHandoff(ticketId:string,scope:{platform:string;account:string},event:'begin'|'human'|'identity'|'batch',attemptId?:string,options:HandoffStoreOptions={}):Promise<PendingHandoffTicket>{
 const dir=opsDirectory(options),file=handoffsFilePath(options);
 return withHandoffLock(dir,async()=>{
  const now=options.nowMs??Date.now();
  const store=await readStoreUnlocked(file),index=store.tickets.findIndex(t=>t.ticketId===ticketId);
  if(index<0)throw new AppError('not_found','暂停票据不存在');
  const current=projectTicket(store.tickets[index]!,now);
  if(current.platform!==scope.platform||current.accountRef.account!==scope.account)throw new AppError('invalid_argument','票据与平台或账号槽位不一致');
  if(['expired','cancelled','resumed_ok'].includes(current.status))throw new AppError('invalid_argument','票据已到期、取消或完成；不能续期或重放');
  if(event==='begin'&&current.attemptId)throw new AppError('invalid_argument','票据已有恢复尝试；请取消或发起新的显式调用');
  if(event!=='begin'&&(!attemptId||current.attemptId!==attemptId))throw new AppError('invalid_argument','票据恢复尝试不匹配');
  const facts=event==='begin'?{humanActionCompleted:false,identityVerified:false,targetBatchAcquired:false,checkedAt:new Date(now).toISOString()}:{...current.verification!,checkedAt:new Date(now).toISOString()};
  if(event==='human')facts.humanActionCompleted=true;
  if(event==='identity')facts.identityVerified=true;
  if(event==='batch'){if(!facts.identityVerified)throw new AppError('invalid_argument','尚未完成身份验证');facts.targetBatchAcquired=true;}
  const next:PendingHandoffTicket={...current,attemptId:event==='begin'?randomUUID():current.attemptId,updatedAt:new Date(now).toISOString(),verification:facts,status:facts.humanActionCompleted&&facts.identityVerified&&facts.targetBatchAcquired?'resumed_ok':facts.humanActionCompleted?'human_completed':'in_progress'};
  const check=()=>{if(options.signal?.aborted)throw new AppError('timeout','票据事件已取消');options.deadline?.remaining();if((options.nowMs??Date.now())>=Date.parse(current.expiresAt))throw new AppError('invalid_argument','票据已到期，不能推进恢复事实');};
  store.tickets[index]=next;await writeStoreUnlocked(dir,file,{version:1,updatedAt:next.updatedAt,tickets:store.tickets},check);return sanitizeTicket(next);
 },options);
}

/** Removes expired/cancelled tickets while keeping all active waiting/in-progress/human_completed tickets intact. */
export async function pruneExpiredHandoffTickets(options: HandoffStoreOptions = {}): Promise<{ removed: number; remaining: number }> {
  const nowMs = options.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const dir = opsDirectory(options);
  const file = handoffsFilePath(options);
  try { await lstat(file); }
  catch (cause) { if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return { removed: 0, remaining: 0 }; throw cause; }
  return withHandoffLock(dir, async () => {
    const store = await readStoreUnlocked(file);
    const projected = store.tickets.map(item => projectTicket(item, nowMs));
    const kept = projected.filter(t => !['expired', 'cancelled', 'resumed_ok'].includes(t.status));
    const removed = projected.length - kept.length;
    if (removed > 0) {
      await writeStoreUnlocked(dir, file, { version: 1, updatedAt: nowIso, tickets: kept });
    }
    return { removed, remaining: kept.length };
  });
}
