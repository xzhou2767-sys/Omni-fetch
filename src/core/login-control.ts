import { AsyncLocalStorage } from 'node:async_hooks';
import { Deadline } from './deadline.js';
import { AppError } from './errors.js';

interface LoginControl { deadline: Deadline; signal: AbortSignal }
const controls = new AsyncLocalStorage<LoginControl>();

/** Internal explicit-login scope. Never persisted or supplied as a public credential. */
export function withLoginControl<T>(options: { timeoutMs: number; signal: AbortSignal; deadline?:Deadline }, task: () => Promise<T>): Promise<T> {
  return controls.run({ deadline: options.deadline??new Deadline(options.timeoutMs), signal: options.signal }, async () => {
    checkLoginControl();
    return task(); // Do not detach cleanup with a Promise.race.
  });
}
export function loginDeadline(): Deadline | undefined { return controls.getStore()?.deadline; }
export function checkLoginControl(): void {
  const control = controls.getStore();
  if (!control) return;
  if (control.signal.aborted) throw new AppError('timeout', '人工登录已取消，拒绝新增操作或发布');
  control.deadline.remaining();
}
export function loginSignal(): AbortSignal | undefined { return controls.getStore()?.signal; }
