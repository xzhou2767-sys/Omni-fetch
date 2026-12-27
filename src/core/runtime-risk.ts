import { AppError, type RuntimeRiskSummary } from './errors.js';
import { currentAccount } from './account-context.js';
import { classifyRisk, type RiskClassification, type RiskObservation } from './risk-policy.js';
import { MESSAGE_PLATFORMS } from './message-analysis.js';
import {currentHandoffRequestDigest} from './handoff-request.js';
import {
  createHandoffTicket,
  type HandoffOriginalRequest,
  type HandoffPartialDelivery,
  type PendingHandoffTicket,
} from './handoffs.js';

export interface RuntimeRiskContext {
  operation: string;
  surface?: string;
  target?: string;
  query?: string;
  parent?: string;
  nextCursor?: string;
  requestDigest?:string;
  identity?: 'anonymous' | 'managed';
  account?: string;
  stoppedStage?: string;
  httpStatus?: number;
  retryAfter?: RiskObservation['retryAfter'];
  facts?: RiskObservation['facts'];
  liveProbe?: RiskObservation['liveProbe'];
  partialDelivery?: HandoffPartialDelivery;
  /** When true, persists a non-credential PendingHandoffTicket for human-gated errors. */
  recordTicket?: boolean;
  opsDir?: string;
  nowMs?: number;
}

const SKIP_CLASSIFICATION_CODES = new Set(['invalid_argument', 'unsupported', 'not_found', 'cursor_expired', 'timeout']);

/** Converts a runtime adapter error plus objective facts into a strict RiskObservation
 * and routes it through classifyRisk (F09 R4 / V5-RuntimeRisk). */
export function classifyRuntimeFailure(
  platform: string,
  error: unknown,
  context: RuntimeRiskContext,
): RiskClassification | null {
  if (!(MESSAGE_PLATFORMS as readonly string[]).includes(platform)) return null;
  if (error instanceof AppError && SKIP_CLASSIFICATION_CODES.has(error.code) && !context.facts && context.httpStatus === undefined) {
    return null;
  }
  const nowIso = new Date(context.nowMs ?? Date.now()).toISOString();
  const facts: NonNullable<RiskObservation['facts']> = { ...(context.facts ?? {}) };
  let httpStatus = context.httpStatus;
  let retryAfter = context.retryAfter;
  let liveProbe = context.liveProbe;

  if (error instanceof AppError) {
    const text = `${error.message} ${error.hint ?? ''}`;
    if (error.code === 'rate_limited') {
      facts.rateLimitMessage = true;
      if (httpStatus === undefined) httpStatus = 429;
      if (!retryAfter && error.retryAt !== undefined) retryAfter = { value: error.retryAt, unit: 'epoch-ms', source: 'http-retry-after' };
      if (!retryAfter && error.retryAfterMs !== undefined && Number.isFinite(error.retryAfterMs) && error.retryAfterMs >= 0) {
        const seconds = Math.ceil(error.retryAfterMs / 1000);
        retryAfter = {
          value: seconds,
          unit: 'seconds',
          source: platform === 'bilibili' && seconds === 30 ? 'local-advisory' : 'http-retry-after',
        };
      }
    } else if (error.code === 'risk_control') {
      if (/安全锁|账号.*锁|account.?lock/i.test(text)) {
        facts.accountLocked = true;
      } else {
        facts.verificationRequired = true;
      }
    } else if (error.code === 'login_required') {
      if (liveProbe === undefined) {
        facts.loginWall = true;
      }
    } else if (error.code === 'network_error') {
      facts.networkFailure = true;
    } else if (error.code === 'parse_failed') {
      facts.parseFailure = true;
    }
  }

  const observation: RiskObservation = {
    platform,
    observedAt: nowIso,
    ...(context.identity ? { identity: context.identity } : {}),
    target: {
      operation: context.operation,
      ...(context.target ? { url: context.target.slice(0, 2048) } : {}),
      ...(context.query ? { query: context.query.slice(0, 2048) } : {}),
      ...(context.parent ? { parent: context.parent.slice(0, 2048) } : {}),
    },
    ...(httpStatus !== undefined ? { httpStatus } : {}),
    ...(retryAfter ? { retryAfter } : {}),
    ...(Object.keys(facts).length > 0 ? { facts } : {}),
    ...(liveProbe ? { liveProbe } : {}),
  };

  const classified = classifyRisk(observation);
  // Enforce hard F09 R4 isolation: single-target obstruction / rate limit / 403 / empty shell /
  // network / parse / unknown NEVER revoke or stop-use a valid local identity.
  if (liveProbe!=='logged_out'&&classified.category!=='account_locked') {
    return { ...classified, identityEffect: 'none' };
  }
  return classified;
}

/** Anti-false-positive gate: when target business content is present, even titles containing
 * “验证码” or challenge words classify as ok with zero human prompts and zero identity impact. */
export function evaluateRuntimeContentSuccess(
  platform: string,
  options: {
    titleContainsVerificationWord?: boolean;
    challenge?: boolean;
    captcha?: boolean;
    verificationRequired?: boolean;
    operation?: string;
    nowMs?: number;
  } = {},
): RiskClassification {
  return classifyRisk({
    platform,
    observedAt: new Date(options.nowMs ?? Date.now()).toISOString(),
    ...(options.operation ? { target: { operation: options.operation } } : {}),
    facts: {
      contentPresent: true,
      ...(options.titleContainsVerificationWord ? { titleContainsVerificationWord: true } : {}),
      ...(options.challenge ? { challenge: true } : {}),
      ...(options.captcha ? { captcha: true } : {}),
      ...(options.verificationRequired ? { verificationRequired: true } : {}),
    },
  });
}

export function toRiskSummary(classified: RiskClassification): RuntimeRiskSummary {
  return {
    rulesVersion: classified.rulesVersion,
    category: classified.category,
    scope: classified.scope,
    stopNewRequests: classified.stopNewRequests,
    identityEffect: classified.identityEffect,
    humanAction: classified.humanAction,
    wait: classified.wait,
  };
}

/** Wraps an adapter error with classifyRisk output and (when human-gated and recordTicket is enabled)
 * persists a sanitized PendingHandoffTicket. Never revokes valid local identity generations. */
export async function attachRuntimeRiskAndHandoff(
  platform: string,
  error: unknown,
  context: RuntimeRiskContext,
): Promise<unknown> {
  if (!(error instanceof AppError)) return error;
  if (error.risk && (!context.recordTicket || error.handoffTicket)) return error;
  const classified = classifyRuntimeFailure(platform, error, context);
  if (!classified) return error;
  const summary = error.risk ?? toRiskSummary(classified);
  let ticket: PendingHandoffTicket | undefined = error.handoffTicket;
  const needsHuman = classified.category === 'login_required'
    || classified.category === 'verification_required'
    || classified.category === 'account_locked';
  if (context.recordTicket && needsHuman && !ticket) {
    const humanAction = classified.humanAction === 'login' || classified.humanAction === 'verify' || classified.humanAction === 'review-lock'
      ? classified.humanAction
      : classified.category === 'login_required' ? 'login'
      : classified.category === 'account_locked' ? 'review-lock'
      : 'verify';
    const originalRequest: HandoffOriginalRequest = {
      ...((context.requestDigest??currentHandoffRequestDigest())?{requestDigest:context.requestDigest??currentHandoffRequestDigest()}:{}),
      operation: context.operation,
      ...(context.surface ? { surface: context.surface } : {}),
      ...(context.target ? { target: context.target } : {}),
      ...(context.query ? { query: context.query } : {}),
      ...(context.parent ? { parent: context.parent } : {}),
      ...(context.nextCursor ? { nextCursor: context.nextCursor } : {}),
    };
    try {
      ticket = await createHandoffTicket({
        platform,
        account: context.account ?? currentAccount(),
        identity: context.identity ?? 'managed',
        reason: classified.category as 'login_required' | 'verification_required' | 'account_locked',
        humanAction,
        originalRequest,
        ...(context.partialDelivery ? { partialDelivery: context.partialDelivery } : {}),
        stoppedStage: context.stoppedStage ?? context.operation,
        nowMs: context.nowMs,
      }, { opsDir: context.opsDir, nowMs: context.nowMs });
    } catch {
      // Never mask the original classified platform error if ops ticket persistence fails.
    }
  }
  return new AppError(error.code, error.message, {
    ...(error.hint ? { hint: error.hint } : {}),
    ...(error.retryAfterMs !== undefined ? { retryAfterMs: error.retryAfterMs } : {}),
    ...(error.retryAt !== undefined ? { retryAt: error.retryAt } : {}),
    ...(error.recovery ? { recovery: error.recovery } : {}),
    risk: summary,
    ...(ticket ? { handoffTicket: ticket } : {}),
    cause: error,
  });
}
