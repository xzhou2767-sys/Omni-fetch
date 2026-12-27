import { AppError } from '../../core/errors.js';

/** Cleanup may outlive the execution deadline, but never enables another request.
 * An unconfirmed cleanup fails closed and the runtime retains its root lease. */
export const YOUTUBE_CLEANUP_GRACE_MS = 1000;
export class YouTubeCleanupUncertain extends AppError {
  constructor() { super('internal', 'YouTube 响应资源清理未确认，不能继续请求或释放平台根锁', { hint: '清理超出1秒宽限或失败；资源状态不确定，需进程结束后人工确认，不自动重试' }); }
}
type Cancellable = { cancel(): Promise<unknown> };
const pending = new WeakMap<object, Promise<void>>();
/** One cancel invocation and one bounded, awaited drain per body/reader. */
export function cancelYouTubeResource(resource: Cancellable | null | undefined): Promise<void> {
  if (!resource) return Promise.resolve();
  const existing = pending.get(resource);
  if (existing) return existing;
  let timer: NodeJS.Timeout | undefined;
  const actual = Promise.resolve().then(() => resource.cancel()).then(() => {}, () => { throw new YouTubeCleanupUncertain(); });
  const limit = new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new YouTubeCleanupUncertain()), YOUTUBE_CLEANUP_GRACE_MS); });
  const drain = Promise.race([actual, limit]).finally(() => { if (timer) clearTimeout(timer); });
  pending.set(resource, drain);
  return drain;
}
