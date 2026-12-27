import { repoRoot } from "./env.js";
import path from "node:path";
import type { TimeoutPreset } from "./types.js";
import { currentAccount, validateAccountSlot } from "./account-context.js";

const env = process.env;

function intEnv(name: string, fallback: number): number {
  const raw = env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

const dataDir = env.OMNI_DATA_DIR ? path.resolve(env.OMNI_DATA_DIR) : path.join(repoRoot, "data");

/** 单页结果上限由平台决定；这里只限制一次调用最多翻几页，避免替 agent 烧限流。 */
export const MAX_PAGES = 3;

/**
 * 条数与时延都是"可选预设"，由调用时的 agent（或其用户）决定，工具不设隐含默认判断。
 * preset 只是把常被问到的组合写成名字，具体数值可被 limit / timeout_ms 覆盖。
 */
export const presets = {
  count: {
    quick: 5,
    standard: 20,
    thorough: 50,
  } satisfies Record<string, number>,
  timeoutMs: {
    fast: intEnv("OMNI_TIMEOUT_FAST_MS", 10_000),
    balanced: intEnv("OMNI_TIMEOUT_BALANCED_MS", 30_000),
    patient: intEnv("OMNI_TIMEOUT_PATIENT_MS", 90_000),
  } satisfies Record<TimeoutPreset, number>,
} as const;

export const config = {
  repoRoot,
  dataDir,
  browserRoot: path.join(dataDir, "browser"),
  logDir: path.join(dataDir, "logs"),
  downloadDir: path.join(dataDir, "downloads"),
  /** 列表续读快照：只存已观察批次的条目与批次元数据，不含 cookie。 */
  cursorDir: path.join(dataDir, "cache", "list-snapshots"),
  cursorMaxBytes: intEnv("OMNI_CURSOR_MAX_BYTES",128*1024*1024),
  cursorTtlMs: intEnv("OMNI_CURSOR_TTL_MS", 24 * 60 * 60 * 1000),
  headless: env.OMNI_HEADLESS !== "0",
  loginPollMs: intEnv("OMNI_LOGIN_POLL_MS", 3000),
  loginWaitMs: intEnv("OMNI_LOGIN_WAIT_MS", 10 * 60_000),
  idleCloseMs: intEnv("OMNI_IDLE_CLOSE_MS", 10 * 60_000),
} as const;

/** Default keeps the historical root; named slots are nested siblings under it. */
export function browserProfileDir(platform: string, account = currentAccount()): string {
  validateAccountSlot(account);
  const root = path.join(config.browserRoot, platform);
  return account === "default" ? root : path.join(root, "slots", account);
}

export function namedAccountSlotDir(platform: string): string {
  return path.join(config.browserRoot, platform, "slots");
}

/** 下载命名约定（F04 落实；F01 只定义路径，不下载）。 */
export function downloadPath(platform: string, id: string, slug: string, ext: string): string {
  const safeSlug = slug.replace(/[\\/:*?"<>|\s]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80) || "media";
  return path.join(config.downloadDir, platform, `${id}-${safeSlug}.${ext.replace(/^\./, "")}`);
}
