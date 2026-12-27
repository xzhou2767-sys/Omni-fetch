import { appendFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { config } from "./config.js";
import { publicOutput } from "./public-output.js";

type Level = "debug" | "info" | "warn" | "error";

const ranking: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };
const threshold = ranking[(process.env.OMNI_LOG_LEVEL as Level | undefined) ?? "info"] ?? ranking.info;

let writes: Promise<void> = Promise.resolve();

/** Shared by stderr and the log file; known credentials are projected once. */
export function formatLogLine(level: Level, message: string, extra?: Record<string, unknown>, time = new Date()): string {
  const safeMessage = publicOutput(message) as string;
  return `${time.toISOString()} ${level.toUpperCase()} ${safeMessage}${extra ? " " + JSON.stringify(publicOutput(extra)) : ""}`;
}

function emit(level: Level, message: string, extra?: Record<string, unknown>): void {
  if (ranking[level] < threshold) return;
  const line = formatLogLine(level, message, extra);
  // MCP 的 stdout 只能承载 JSON-RPC，日志一律走 stderr，并落一份文件便于事后排查。
  process.stderr.write(line + "\n");
  writes = writes.then(async () => {
    try {
      await mkdir(config.logDir, { recursive: true });
      const file = path.join(config.logDir, `${new Date().toISOString().slice(0, 10)}.log`);
      await appendFile(file, line + "\n", "utf8");
    } catch {
      // 日志失败不得影响主流程
    }
  });
}

export const logger = {
  debug: (message: string, extra?: Record<string, unknown>) => emit("debug", message, extra),
  info: (message: string, extra?: Record<string, unknown>) => emit("info", message, extra),
  warn: (message: string, extra?: Record<string, unknown>) => emit("warn", message, extra),
  error: (message: string, extra?: Record<string, unknown>) => emit("error", message, extra),
};
