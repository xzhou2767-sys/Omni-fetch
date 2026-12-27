import { AppError } from './errors.js';
import { browserProfileDir } from './config.js';
import { currentAccount, validateAccountSlot } from './account-context.js';
import { lstat, mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import path from 'node:path';

export interface AccountRef { platform: string; account: string }
export interface ResolvedAccount { ref: AccountRef; profileDir: string }

const KNOWN_PLATFORMS = ['bilibili', 'x', 'xiaohongshu', 'youtube', 'zhihu', 'douyin', 'reddit', 'instagram'] as const;

function defaultRoots(): Record<string, string> {
  return Object.fromEntries(KNOWN_PLATFORMS.map(platform => [platform, browserProfileDir(platform, 'default')]));
}

function profileBase(platform: string, profiles?: Readonly<Record<string, string>>): string {
  const roots = profiles ?? defaultRoots();
  if (!Object.prototype.hasOwnProperty.call(roots, platform)) throw new AppError('unsupported', `不支持的平台: ${platform}`);
  const base = roots[platform];
  if (typeof base !== 'string' || !base) throw new AppError('internal', '账号 profile 未配置');
  return base;
}

function profileMap(platform: string, account: string, profiles?: Readonly<Record<string, string>>): string {
  const base = profileBase(platform, profiles);
  return account === 'default' ? base : path.join(base, 'slots', account);
}

/** The registry controls profile locations; callers may select a slot but never a path. */
export function resolveAccount(platform: string, account = currentAccount(), profiles?: Readonly<Record<string, string>>): ResolvedAccount {
  validateAccountSlot(account);
  return { ref: { platform, account }, profileDir: profileMap(platform, account, profiles) };
}

/** Locally observed slots only; never reads, copies or probes another library. */
export async function localAccountSlots(platform: string, profiles?: Readonly<Record<string, string>>): Promise<{ platform: string; slots: string[] }> {
  const base = profileBase(platform, profiles);
  const root = path.join(base, 'slots');
  if (!root) throw new AppError('internal', '账号 profile 未配置');
  const slots = ['default'];
  let names: string[];
  try {
    const info = await lstat(root);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new AppError('internal', '账号槽位目录不安全');
    names = await readdir(root);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { platform, slots };
    throw error;
  }
  for (const name of names.sort()) {
    try {
      validateAccountSlot(name);
      const info = await lstat(path.join(root, name));
      if (info.isDirectory() && !info.isSymbolicLink()) slots.push(name);
    } catch { /* Ignore entries that are not safe managed slots. */ }
  }
  return { platform, slots };
}

export interface AccountObservation { loggedIn: boolean; checkedAt: string; accountHint?: string; hint?: string }
/** Local observations are historical, never a live authentication check. */
export async function localAccountStatus(platform = 'bilibili', profiles?: Readonly<Record<string, string>>, account = currentAccount()) {
  const resolved = resolveAccount(platform, account, profiles);
  let observation: AccountObservation | null = null;
  try {
    const value = JSON.parse(await readFile(path.join(resolved.profileDir, 'account-observation.json'), 'utf8')) as AccountObservation;
    if (typeof value.loggedIn === 'boolean' && typeof value.checkedAt === 'string') observation = value;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new AppError('internal', '本地账户观察记录无法读取', { cause: error });
  }
  return { accountRef: resolved.ref, observation, observationKind: 'last_observed' as const };
}

export async function recordAccountObservation(profile: string, observation: AccountObservation): Promise<void> {
  await mkdir(profile, { recursive: true });
  const file = path.join(profile, 'account-observation.json');
  const temp = path.join(profile, `account-observation.${randomBytes(8).toString('hex')}.tmp`);
  try {
    await writeFile(temp, JSON.stringify(observation), { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    await rename(temp, file);
  } catch (cause) {
    await unlink(temp).catch(() => undefined);
    throw new AppError('internal', '无法保存账户观察记录', { cause });
  }
}
