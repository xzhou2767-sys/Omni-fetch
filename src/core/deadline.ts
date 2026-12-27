import { performance } from "node:perf_hooks";
import { AppError } from "./errors.js";

/** One monotonic budget, shared by every stage of a call. */
export class Deadline {
  private readonly end: number;
  constructor(timeoutMs: number, private readonly now: () => number = () => performance.now()) {
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new AppError("invalid_argument", "超时预算必须为正数");
    this.end = this.now() + timeoutMs;
  }
  remaining(): number {
    const left = this.end - this.now();
    if (left <= 0) throw new AppError("timeout", "调用超时");
    return Math.max(1, Math.ceil(left));
  }
}
