import type { PendingHandoffTicket } from './handoffs.js';
import type { RiskClassification } from './risk-policy.js';

export type ErrorCode =
  | "invalid_argument"
  | "login_required"
  | "rate_limited"
  | "risk_control"
  | "timeout"
  | "network_error"
  | "not_found"
  | "parse_failed"
  | "unsupported"
  | "cursor_expired"
  | "internal";

export interface RecoveryAction {
  type: 'manual_login';
  platform: string;
  account: string;
  tool: 'account_login';
  arguments: { platform: string; account?: string; action: 'start' };
  requiresHuman: true;
}

export interface RuntimeRiskSummary {
  rulesVersion: string;
  category: RiskClassification['category'];
  scope: RiskClassification['scope'];
  stopNewRequests: boolean;
  identityEffect: RiskClassification['identityEffect'];
  humanAction: RiskClassification['humanAction'];
  wait: RiskClassification['wait'];
}

export interface ErrorPayload {
  code: ErrorCode;
  message: string;
  hint?: string;
  recovery?: RecoveryAction;
  /** 限流时建议的等待时间（毫秒）；风控类错误不提供，因为再等也没用。 */
  retryAfterMs?: number;
  risk?: RuntimeRiskSummary;
  handoffTicket?: PendingHandoffTicket;
}

export class AppError extends Error {
  readonly code: ErrorCode;
  readonly hint: string | undefined;
  readonly retryAfterMs: number | undefined;
  readonly retryAt: number | undefined;
  readonly recovery: RecoveryAction | undefined;
  readonly risk: RuntimeRiskSummary | undefined;
  readonly handoffTicket: PendingHandoffTicket | undefined;

  constructor(
    code: ErrorCode,
    message: string,
    options: {
      hint?: string;
      retryAfterMs?: number;
      retryAt?: number;
      cause?: unknown;
      recovery?: RecoveryAction;
      risk?: RuntimeRiskSummary;
      handoffTicket?: PendingHandoffTicket;
    } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "AppError";
    this.code = code;
    this.hint = options.hint;
    this.retryAfterMs = options.retryAfterMs;
    const retryAt = options.retryAt;
    this.retryAt = retryAt !== undefined && retryAt >= 0 && Number.isFinite(new Date(retryAt).getTime()) ? retryAt : undefined;
    this.recovery = options.recovery;
    this.risk = options.risk;
    this.handoffTicket = options.handoffTicket;
  }

  toPayload(): ErrorPayload {
    const retryAfterMs = this.retryAt === undefined ? this.retryAfterMs : Math.max(0, this.retryAt - Date.now());
    return {
      code: this.code,
      message: this.message,
      ...(this.hint ? { hint: this.hint } : {}),
      ...(this.recovery ? { recovery: this.recovery } : {}),
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      ...(this.risk ? { risk: this.risk } : {}),
      ...(this.handoffTicket ? { handoffTicket: this.handoffTicket } : {}),
    };
  }
}

export function isAppError(value: unknown): value is AppError {
  return value instanceof AppError;
}

export function toErrorPayload(value: unknown, contractVersion: 1 | 2 = 1): ErrorPayload {
  if (value instanceof AppError) {
    const payload = value.toPayload();
    // The legacy interface did not expose network_error; retain its prior category.
    return contractVersion === 1 && payload.code === "network_error" ? { ...payload, code: "internal" } : payload;
  }
  const message = value instanceof Error ? value.message : String(value);
  return { code: "internal", message };
}
