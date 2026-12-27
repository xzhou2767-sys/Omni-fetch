import { AppError } from "../../core/errors.js";

const BVID_PATTERN = /BV[0-9A-Za-z]{10}/;

/** 接受 BV 号或视频 URL；不合法时抛 invalid_argument。 */
export function extractBvid(input: string): string {
  const match = input.trim().match(BVID_PATTERN);
  if (!match) {
    throw new AppError("invalid_argument", `无法从 "${input}" 解析出 BV 号`);
  }
  return match[0];
}

/**
 * limit 不设隐含默认：不传就返回本页全部条目，由 agent 决定要多少。
 * 传了就必须是正整数，超过上限按上限处理（上限是分页成本，不是判断）。
 */
export function normalizeLimit(limit: number | undefined, max: number): number | undefined {
  if (limit === undefined) return undefined;
  if (!Number.isInteger(limit) || limit < 1) {
    throw new AppError("invalid_argument", `limit 必须是正整数，收到 ${limit}`);
  }
  return Math.min(limit, max);
}
