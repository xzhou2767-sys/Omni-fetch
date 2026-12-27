import { AppError } from '../../core/errors.js';
import { classifyRuntimeFailure, toRiskSummary } from '../../core/runtime-risk.js';

/**
 * Failure classification for Zhihu responses.
 *
 * The categories below are fixed by responses actually observed on 2026-11-06
 * (see docs/f07c-zhihu-method-evidence.md). The observed envelopes are kept in
 * tests/fixtures/zhihu/ so the mapping can be re-checked offline. Nothing here
 * claims that a particular entry is reachable, that content exists or that the
 * experiment's network identity generalizes to other identities.
 */
export interface ZhihuObservedFailure {
  status: number;
  contentType?: string;
  /** Redirect target as served; may be relative. */
  location?: string;
  /** Response body text, when read. Only numeric codes and markers are used. */
  body?: string;
}

export interface ZhihuErrorEnvelope {
  code: number;
  message?: string;
  needLogin: boolean;
  redirect?: string;
}

/** Parses the observed `{ "error": { "code": ... } }` envelope; unknown shapes are ignored. */
export function zhihuErrorEnvelope(body: string | undefined): ZhihuErrorEnvelope | null {
  if (!body) return null;
  let value: unknown;
  try { value = JSON.parse(body); } catch { return null; }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const error = (value as Record<string, unknown>).error;
  if (!error || typeof error !== 'object' || Array.isArray(error)) return null;
  const record = error as Record<string, unknown>;
  if (typeof record.code !== 'number' || !Number.isFinite(record.code)) return null;
  return {
    code: record.code,
    ...(typeof record.message === 'string' ? { message: record.message } : {}),
    needLogin: record.need_login === true,
    ...(typeof record.redirect === 'string' ? { redirect: record.redirect } : {}),
  };
}

interface ObservedCategory { code: 'login_required' | 'risk_control' | 'unsupported'; message: string; hint: string }

/**
 * Codes observed at www.zhihu.com/api/v4 and api.zhihu.com on 2026-11-06:
 *   40352 — anonymous request from the test network: "网络环境存在异常…请验证",
 *           redirect /account/unhuman; a challenge, not proof of a missing account.
 *   40353 — api.zhihu.com/search_v3: "请您登录后查看更多专业优质内容".
 *   10003 — api.zhihu.com/questions/<id>: client parameter/upgrade requirement.
 */
const OBSERVED_CODES: Readonly<Record<number, ObservedCategory>> = Object.freeze({
  40352: {
    code: 'risk_control',
    message: '知乎返回网络环境验证要求（40352）；需要人工在浏览器完成验证，本适配器不会自动绕过',
    hint: '请在可执行浏览器的环境由人工完成验证后重试；不把仍未验证的状态当作登录失效或空结果',
  },
  40353: {
    code: 'login_required',
    message: '知乎要求登录后读取该入口（40353）',
    hint: '需要知乎专用账号人工登录；本结果不代表知乎所有内容都必须登录',
  },
  10003: {
    code: 'unsupported',
    message: '知乎要求客户端参数/升级（10003）；该客户端路径未取证',
    hint: '不以逆向签名或伪造客户端参数作为默认路径',
  },
});

function observed(category: ObservedCategory): AppError {
  return new AppError(category.code, category.message, { hint: category.hint });
}

function redirectCategory(location: string | undefined): ObservedCategory | null {
  if (!location) return null;
  let pathname: string;
  try { pathname = new URL(location, 'https://www.zhihu.com').pathname; } catch { return null; }
  if (pathname === '/account/unhuman') {
    return { code: 'risk_control', message: '知乎重定向到人机验证页（/account/unhuman）', hint: '需要人工在浏览器完成验证；不自动答题、不换号、不重复请求' };
  }
  if (pathname === '/signin') {
    return { code: 'login_required', message: '知乎重定向到登录页（/signin）', hint: '需要知乎专用账号人工登录；匿名可见范围仍未建立' };
  }
  return null;
}

/** True only for the observed zse-ck interstitial shape, never for ordinary HTML content. */
export function isZhihuChallengePage(failure: Pick<ZhihuObservedFailure, 'status' | 'contentType' | 'body'>): boolean {
  const body = failure.body;
  if (!body || !body.includes('zh-zse-ck')) return false;
  if (failure.status !== 403 && failure.status !== 200) return false;
  const html = !failure.contentType || failure.contentType.toLowerCase().includes('html');
  return html && body.length < 20_000;
}

/**
 * Returns a classified AppError, or null when the response is not a failure this
 * adapter can identify. Unknown 403 bodies deliberately stay network_error with
 * the HTTP fact preserved: no login/risk/deletion claim is inferred from status alone.
 */
function withZhihuRisk(error: AppError, status: number): AppError {
  const classified = classifyRuntimeFailure('zhihu', error, {
    operation: 'zhihu-response',
    httpStatus: Number.isSafeInteger(status) && status >= 100 && status <= 599 ? status : undefined,
    identity: 'managed',
    recordTicket: false,
  });
  if (!classified) return error;
  return new AppError(error.code, error.message, {
    ...(error.hint ? { hint: error.hint } : {}),
    ...(error.retryAfterMs !== undefined ? { retryAfterMs: error.retryAfterMs } : {}),
    risk: toRiskSummary(classified),
  });
}

export function classifyZhihuFailure(failure: ZhihuObservedFailure): AppError | null {
  if (!failure || typeof failure.status !== 'number' || !Number.isFinite(failure.status)) {
    return new AppError('internal', '知乎响应状态不可判定');
  }
  const redirect = redirectCategory(failure.location);
  if (redirect) return withZhihuRisk(observed(redirect), failure.status);
  const envelope = zhihuErrorEnvelope(failure.body);
  if (envelope) {
    const known = OBSERVED_CODES[envelope.code];
    if (known) return withZhihuRisk(observed(known), failure.status);
    // need_login with an unobserved code: keep the login fact, never borrow another code's text.
    if (envelope.needLogin && (failure.status === 401 || failure.status === 403)) {
      return withZhihuRisk(new AppError('login_required', '知乎返回需要登录的响应（未识别的错误码 ' + envelope.code + '）', { hint: '需要知乎专用账号人工登录；未取证入口的可见范围保持未知' }), failure.status);
    }
  }
  if (isZhihuChallengePage(failure)) {
    return withZhihuRisk(new AppError('risk_control', '知乎返回需要浏览器执行的验证页（zse-ck）', { hint: '该验证依赖页面 JS/WASM；不以纯 HTTP 复算或脚本绕过作为适配器路径' }), failure.status);
  }
  if (failure.status === 429) return withZhihuRisk(new AppError('rate_limited', '知乎请求受限流（HTTP 429）'), failure.status);
  if (failure.status === 401) return withZhihuRisk(new AppError('login_required', '知乎返回 HTTP 401（未认证）'), failure.status);
  if (failure.status === 404) return new AppError('not_found', '知乎返回 HTTP 404（不推断删除或权限原因）');
  if (failure.status === 408 || failure.status === 504) return new AppError('timeout', '知乎请求超时（HTTP ' + failure.status + '）');
  if (failure.status >= 200 && failure.status < 300) return null;
  return withZhihuRisk(new AppError('network_error', '知乎返回 HTTP ' + failure.status + '，未观察到可判定的平台语义'), failure.status);
}
