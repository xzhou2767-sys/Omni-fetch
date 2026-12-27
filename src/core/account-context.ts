import { AsyncLocalStorage } from 'node:async_hooks';
import { AppError } from './errors.js';

const DEFAULT_ACCOUNT = 'default';
const SLOT_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/;
const RESERVED = new Set(['con', 'prn', 'aux', 'nul', 'com1', 'com2', 'com3', 'com4', 'com5', 'com6', 'com7', 'com8', 'com9', 'lpt1', 'lpt2', 'lpt3', 'lpt4', 'lpt5', 'lpt6', 'lpt7', 'lpt8', 'lpt9']);

/** Local managed slot names only; callers never supply profile paths. */
export function validateAccountSlot(account: string): string {
  if (account === DEFAULT_ACCOUNT) return account;
  if (typeof account !== 'string' || !SLOT_PATTERN.test(account) || RESERVED.has(account)) {
    throw new AppError('invalid_argument', '账号槽位必须为 1..32 位小写字母开头的 [a-z0-9_-]；default 保留给既有槽位', {
      hint: '槽位由本地受管映射解析，不接受 profile 路径',
    });
  }
  return account;
}

const storage = new AsyncLocalStorage<string>();

/** The slot selected for the current explicit operation; defaults preserve old callers. */
export function currentAccount(): string {
  return storage.getStore() ?? DEFAULT_ACCOUNT;
}

export function withAccountContext<T>(account: string | undefined, task: () => T): T {
  return storage.run(validateAccountSlot(account ?? DEFAULT_ACCOUNT), task);
}

/** Stable per-process runtime key. Platform locks stay platform-wide for browser safety. */
export function accountScopeKey(platform: string, account = currentAccount()): string {
  return platform + '@' + validateAccountSlot(account);
}
