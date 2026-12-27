import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { AppError } from './errors.js';

/** Exclusively owns a profile directory until release; stale locks fail closed. */
export async function acquireProfileLock(profile: string, budgetMs: number,signal?:AbortSignal): Promise<() => Promise<void>> {
  if (!Number.isFinite(budgetMs) || budgetMs <= 0) throw new AppError('invalid_argument', '锁等待预算必须大于零');
  await mkdir(profile, { recursive: true });
  const lockDir = path.join(profile, '.omni-profile-lock');
  const deadline = Date.now() + budgetMs;
  let firstAttempt = true;
  for (;;) {
    if(signal?.aborted)throw new AppError('timeout','锁等待已取消');
    if (!firstAttempt && Date.now() >= deadline) throw new AppError('timeout', '等待账号 profile 锁超时', { hint: '检查是否有其他 omni-fetch 进程正在使用该账号' });
    firstAttempt = false;
    try {
      await mkdir(lockDir);
      try { await writeFile(path.join(lockDir, 'owner.json'), JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() }), { flag: 'wx' }); }
      catch (error) { await rm(lockDir, { recursive: true, force: true }); throw error; }
      let released = false;
      let releasing: Promise<void> | undefined;
      return async () => {
        if (released) return;
        if (!releasing) {
          releasing = rm(lockDir, { recursive: true, force: true }).then(() => { released = true; }).finally(() => { releasing = undefined; });
        }
        await releasing;
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new AppError('timeout', '等待账号 profile 锁超时', { hint: '检查是否有其他 omni-fetch 进程正在使用该账号' });
      await new Promise<void>(resolve=>{const done=()=>{clearTimeout(timer);signal?.removeEventListener('abort',done);resolve();};const timer=setTimeout(done,Math.min(50,remaining));signal?.addEventListener('abort',done,{once:true});if(signal?.aborted)done();});
    }
  }
}
