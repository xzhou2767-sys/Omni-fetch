import path from "node:path";
import { AppError } from "./errors.js";
import { acquireProfileLock } from "./profile-lock.js";

/** A deadline bounds waiting, never the lifetime of work already started. */
export interface LeaseDeadline { remaining(): number }
export interface AccountLease<T> { value: T; release(): Promise<void> }
type Unlock = () => Promise<void>;
type Entry<T> = {
  ready: Promise<{ value: T; unlock: Unlock }>;
  users: number;
  waiters: Set<{ deadline?: LeaseDeadline }>;
  zeroWaiters: Array<() => void>;
  closing?: Promise<void>;
  unsafe?: boolean;
};

function waitWithin<T>(promise: Promise<T>, deadline?: LeaseDeadline): Promise<T> {
  if (!deadline) return promise;
  const ms = deadline.remaining();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new AppError("timeout", "等待账户会话超时")), ms);
    promise.then(value => { clearTimeout(timer); resolve(value); }, error => { clearTimeout(timer); reject(error); });
  });
}

/**
 * Owns one stable-root lock from before open until close has completed. Each
 * acquire reserves a reference before waiting for open; a timed-out waiter is
 * removed, but cannot release a lock while open/close is still in flight.
 * Callers must use the same instance for a root and release every lease.
 */
export class AccountLeaseManager<T> {
  private readonly entries = new Map<string, Entry<T>>();
  private closingAll?: Promise<void>;
  constructor(
    private readonly open: (root: string) => Promise<T>,
    private readonly close: (value: T) => Promise<void>,
    private readonly lock: (root: string, budgetMs: number) => Promise<Unlock> = acquireProfileLock,
    private readonly lockBudgetMs = 30_000,
  ) {}

  async acquire(root: string, deadline?: LeaseDeadline): Promise<AccountLease<T>> {
    root = path.resolve(root);
    for (;;) {
      deadline?.remaining();
      if (this.closingAll) { await waitWithin(this.closingAll, deadline); continue; }
      let entry = this.entries.get(root);
      if (entry?.closing) { await waitWithin(entry.closing, deadline); continue; }
      if (!entry) {
        const lockBudget = Math.min(this.lockBudgetMs, deadline?.remaining() ?? this.lockBudgetMs);
        const created: Entry<T> = { users: 0, waiters: new Set(), zeroWaiters: [], ready: undefined as never };
        entry = created;
        this.entries.set(root, entry);
        created.ready = (async () => {
          const unlock = await this.lock(root, lockBudget);
          // A cancelled last waiter must not start a browser after lock acquisition.
          const hasLiveWaiter = [...created.waiters].some(waiter => {
            try { waiter.deadline?.remaining(); return true; } catch { return false; }
          });
          if (!hasLiveWaiter) {
            try { await unlock(); } catch (error) { created.unsafe = true; throw error; }
            throw new AppError("timeout", "账户会话等待已结束");
          }
          try { return { value: await this.open(root), unlock }; }
          catch (error) {
            // The opener may have created a resource before failing. Without an
            // explicit verified cleanup outcome, retaining the lock is safer.
            created.unsafe = true;
            throw error;
          }
        })();
        void created.ready.catch(() => {
          if (this.entries.get(root) === created && !created.closing && !created.unsafe) this.entries.delete(root);
        });
      }
      entry.users++;
      const waiter = { deadline };
      entry.waiters.add(waiter);
      try {
        const { value } = await waitWithin(entry.ready, deadline);
        deadline?.remaining();
        entry.waiters.delete(waiter);
        let released = false;
        return { value, release: async () => {
          if (released) return;
          released = true;
          this.releaseUser(entry!);
        } };
      } catch (error) {
        entry.waiters.delete(waiter);
        this.releaseUser(entry);
        // If no one needs a timed-out in-flight open, drain it before unlocking.
        if (entry.users === 0 && this.entries.get(root) === entry && !entry.closing) {
          void this.closeEntry(root, entry).catch(() => undefined);
        }
        throw error;
      }
    }
  }

  private releaseUser(entry: Entry<T>): void {
    entry.users--;
    if (entry.users === 0) entry.zeroWaiters.splice(0).forEach(resolve => resolve());
  }

  private closeEntry(root: string, entry: Entry<T>): Promise<void> {
    if (entry.closing) return entry.closing;
    const closing = (async () => {
      let owned: { value: T; unlock: Unlock };
      try { owned = await entry.ready; }
      catch (error) {
        if (this.entries.get(root) === entry && !entry.unsafe) this.entries.delete(root);
        throw error;
      }
      if (entry.users > 0) await new Promise<void>(resolve => entry.zeroWaiters.push(resolve));
      // A failed close must retain ownership: unlocking a still-live context is unsafe.
      await this.close(owned.value);
      await owned.unlock();
      if (this.entries.get(root) === entry) this.entries.delete(root);
    })();
    entry.closing = closing;
    return closing;
  }

  /** Never closes an opening or borrowed resource; returns true only when closed. */
  async closeIfIdle(root: string): Promise<boolean> {
    root = path.resolve(root);
    const entry = this.entries.get(root);
    if (!entry || entry.closing || entry.users !== 0) return false;
    await this.closeEntry(root, entry);
    return true;
  }

  /** Prevent new borrowers and wait for all open, borrow, close and unlock work. */
  async closeAll(): Promise<void> {
    if (this.closingAll) return this.closingAll;
    const closing = Promise.allSettled([...this.entries].map(([root, entry]) => this.closeEntry(root, entry))).then(results => {
      const failure = results.find((result): result is PromiseRejectedResult => result.status === "rejected");
      if (failure) throw failure.reason;
    });
    this.closingAll = closing;
    try { await closing; } finally { if (this.closingAll === closing) this.closingAll = undefined; }
  }
}
