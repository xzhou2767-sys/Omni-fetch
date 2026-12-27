import { createHash, randomBytes } from 'node:crypto';
import { lstat, mkdir, readFile, rename, rmdir, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { AppError } from '../../core/errors.js';
import { Deadline } from '../../core/deadline.js';
import { presets } from '../../core/config.js';
import { defaultCursorStore, type CursorStore } from '../../core/cursor.js';
import type { CallOptions } from '../../core/types.js';
import { boundedZhihuJson, zhihuCallerBinding, zhihuCallerSessionSchema, ZHIHU_INPUT_LIMITS, type ZhihuCallerSession } from './caller-input.js';

export const CALLER_SCOPE_REASONS = ['caller-local-revoke', 'caller-identity-replaced'] as const;
const recordSchema = z.object({ schemaVersion: z.literal(1), scopeHash: z.string().regex(/^[a-f0-9]{64}$/), revokedAt: z.string().datetime({ offset: true }), reason: z.enum(CALLER_SCOPE_REASONS) }).strict();
type Revocation = z.infer<typeof recordSchema>;
const requestSchema = z.object({ platform: z.literal('zhihu'), contractVersion: z.literal(2), callerSession: zhihuCallerSessionSchema, reason: z.enum(CALLER_SCOPE_REASONS).optional() }).strict();
const code = (e: unknown) => e && typeof e === 'object' && 'code' in e ? e.code : undefined;
const uncertain = () => new AppError('internal', '本地caller声明域记录缺失、损坏、pending或结束不确定；拒绝沿用该域', { hint: '没有平台登出/认证动作；不要删除stale数据锁或用旧声明重试读取，先核对本地缓存状态' });
function checkBudget(deadline: Deadline, signal?: AbortSignal): number {
  const hint = '本地I/O可能已经完成；未承诺硬中断或回滚，请明确重试控制以核对状态，不删除stale数据锁';
  if (signal?.aborted) throw new AppError('timeout', 'caller数据域本地操作已取消', { hint });
  try { return deadline.remaining(); } catch (error) { if (error instanceof AppError && error.code === 'timeout') throw new AppError('timeout', 'caller数据域本地预算已耗尽', { hint }); throw error; }
}
export function callerScopePaths(store: CursorStore, session: ZhihuCallerSession) {
  const hash = createHash('sha256').update(zhihuCallerBinding(session)).digest('hex');
  const root = path.resolve(store.dir), control = path.join(root, 'caller-input-control');
  return { hash, root, control, locks: path.join(control, 'locks'), lock: path.join(control, 'locks', hash), records: path.join(control, 'records'), record: path.join(control, 'records', hash + '.json'), pending: path.join(control, 'records', hash + '.pending'), marker: path.join(root, 'caller-input-revoked-' + hash) };
}
type Paths = ReturnType<typeof callerScopePaths>;
async function exists(file: string): Promise<boolean> { try { await lstat(file); return true; } catch (e) { if (code(e) === 'ENOENT') return false; throw uncertain(); } }
async function regularText(file: string, max: number): Promise<string> { try { const info = await lstat(file); if (!info.isFile() || info.isSymbolicLink() || info.size > max) throw uncertain(); const text = await readFile(file, 'utf8'); if (Buffer.byteLength(text) > max) throw uncertain(); return text; } catch { throw uncertain(); } }
async function directory(dir: string, retryIfRemoved = false): Promise<boolean> {
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const info = await lstat(dir);
    if (!info.isDirectory() || info.isSymbolicLink()) throw uncertain();
    return true;
  } catch (error) {
    if (retryIfRemoved && code(error) === 'ENOENT') return false;
    throw uncertain();
  }
}
async function cleanEmpty(dir: string): Promise<void> { try { await rmdir(dir); } catch (e) { if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(String(code(e)))) throw uncertain(); } }
/** No profile or SessionLease. An owned data lock is never reclaimed from another process. */
async function lease(p: Paths, deadline: Deadline, signal?: AbortSignal): Promise<() => Promise<void>> {
  const token = randomBytes(16).toString('hex');
  for (;;) {
    checkBudget(deadline, signal);
    // The previous holder can remove empty infrastructure after mkdir and before lstat.
    if (!(await directory(p.control, true)) || !(await directory(p.locks, true))) continue;
    checkBudget(deadline, signal);
    try { await mkdir(p.lock, { mode: 0o700 }); }
    catch (e) {
      if (code(e) === 'ENOENT') continue; // An empty infrastructure directory may have been released concurrently.
      if (code(e) !== 'EEXIST') throw uncertain();
      const delay = Math.min(50, checkBudget(deadline, signal));
      await new Promise<void>(resolve => { const done = () => { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve(); }; const timer = setTimeout(done, delay); signal?.addEventListener('abort', done, { once: true }); if (signal?.aborted) done(); });
      continue;
    }
    try { await writeFile(path.join(p.lock, 'owner.json'), JSON.stringify({ token, pid: process.pid, createdAt: new Date().toISOString() }), { flag: 'wx', mode: 0o600 }); }
    catch { throw uncertain(); } // Ownership/publication uncertainty leaves this data lock fail-closed.
    let released = false;
    return async () => {
      if (released) return;
      try { const owner = JSON.parse(await regularText(path.join(p.lock, 'owner.json'), 1024)); if (owner.token !== token || owner.pid !== process.pid) throw uncertain(); await unlink(path.join(p.lock, 'owner.json')); await rmdir(p.lock); released = true; await cleanEmpty(p.locks); await cleanEmpty(p.control); }
      catch { throw uncertain(); }
    };
  }
}
async function state(p: Paths, check: () => void): Promise<Revocation | null> {
  check(); if (await exists(p.records)) { try { const info = await lstat(p.records); if (!info.isDirectory() || info.isSymbolicLink()) throw uncertain(); } catch { throw uncertain(); } }
  const [marker, record, pending] = await Promise.all([exists(p.marker), exists(p.record), exists(p.pending)]); check();
  if (!marker && !record && !pending) return null;
  if (!marker || !record || pending) throw uncertain();
  const markerText = await regularText(p.marker, 160); check();
  if (markerText !== 'caller-input-scope-revoked-v1:' + p.hash + '\n') throw uncertain();
  let value: unknown; try { value = JSON.parse(await regularText(p.record, 2048)); } catch { throw uncertain(); }
  check(); const parsed = recordSchema.safeParse(value); if (!parsed.success || parsed.data.scopeHash !== p.hash) throw uncertain(); return parsed.data;
}
export interface CallerScopeLeaseOptions { session: ZhihuCallerSession; store?: CursorStore; deadline: Deadline; signal?: AbortSignal; cursor?: boolean }
/** Serialize the complete local read/write transaction with explicit data-domain revocation. */
export async function withZhihuCallerScope<T>(options: CallerScopeLeaseOptions, task: () => Promise<T>): Promise<T> {
  const check = () => checkBudget(options.deadline, options.signal); check();
  const session = zhihuCallerSessionSchema.safeParse(boundedZhihuJson(options.session, check)); if (!session.success) throw new AppError('invalid_argument', 'callerSession声明无效');
  const p = callerScopePaths(options.store ?? defaultCursorStore, session.data), release = await lease(p, options.deadline, options.signal);
  try { check(); if (await state(p, check)) throw new AppError(options.cursor ? 'cursor_expired' : 'invalid_argument', '调用方数据声明域已明确撤销，不能复用旧声明或游标', { hint: '只撤销本机缓存/游标域，不是平台登出；由调用方按实际授权选择新generation，服务不认证声明' }); const result = await task(); check(); return result; }
  finally { await release(); check(); }
}
export interface CallerScopeReceipt { contractVersion: 2; operation: 'revoke_caller_scope'; platform: 'zhihu'; revoked: true; revokedAt: string; effect: 'local-cursor-domain-only'; identityAuthority: 'caller-declared-not-attested' }
/** Explicit control only. It never inspects a callerPage, credential, browser, account or profile. */
export async function revokeZhihuCallerScope(input: unknown, options: CallOptions = {}, deps: { store?: CursorStore; deadline?: Deadline } = {}): Promise<CallerScopeReceipt> {
  const timeout = options.timeoutMs ?? presets.timeoutMs[options.preset ?? 'balanced'];
  if (typeof timeout !== 'number' || !Number.isFinite(timeout) || timeout <= 0 || timeout > ZHIHU_INPUT_LIMITS.timeoutMs) throw new AppError('invalid_argument', 'caller数据域预算必须为有限正数且不超过90000ms');
  const deadline = deps.deadline ?? new Deadline(timeout), check = () => checkBudget(deadline, options.signal); check();
  const data = boundedZhihuJson(input, check);
  if (!data || typeof data !== 'object' || Array.isArray(data) || !('platform' in data) || data.platform !== 'zhihu' || !('contractVersion' in data) || data.contractVersion !== 2) throw new AppError('unsupported', '声明数据域控制仅支持明确zhihu/contractVersion:2，不注销平台账号');
  const parsed = requestSchema.safeParse(data); if (!parsed.success) throw new AppError('invalid_argument', 'revoke_caller_scope只接受callerSession和固定reason，不接受页面、路径、认证或未知字段');
  const p = callerScopePaths(deps.store ?? defaultCursorStore, parsed.data.callerSession), release = await lease(p, deadline, options.signal);
  let entry: Revocation;
  try {
    check(); const old = await state(p, check);
    if (old) entry = old;
    else {
      entry = { schemaVersion: 1, scopeHash: p.hash, revokedAt: new Date().toISOString(), reason: parsed.data.reason ?? 'caller-local-revoke' };
      await directory(p.records); check();
      try { await writeFile(p.marker, 'caller-input-scope-revoked-v1:' + p.hash + '\n', { flag: 'wx', mode: 0o600 }); check(); await writeFile(p.pending, JSON.stringify(entry), { flag: 'wx', mode: 0o600 }); check(); await rename(p.pending, p.record); }
      catch (error) { if (error instanceof AppError && error.code === 'timeout') throw error; throw uncertain(); }
      check(); const stored = await state(p, check); if (!stored) throw uncertain(); entry = stored;
    }
  } finally { await release(); check(); }
  return { contractVersion: 2, operation: 'revoke_caller_scope', platform: 'zhihu', revoked: true, revokedAt: entry.revokedAt, effect: 'local-cursor-domain-only', identityAuthority: 'caller-declared-not-attested' };
}
