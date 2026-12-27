import { AppError } from '../../core/errors.js';

/** Observed 2026-11-06: X served HTTP 403 at /account/access ("请稍候…") for the managed session.
 * This is an access/verification interstitial, not a login form, empty result or parse failure. */
export function isXAccessChallenge(value: string): boolean {
  try {
    const u = new URL(value);
    return u.origin === 'https://x.com' && u.pathname === '/account/access';
  } catch { return false; }
}

/** Fixed operational classification; never includes page text or credentials and is not retried automatically. */
export function xAccessChallengeError(): AppError {
  return new AppError('risk_control', 'X 返回访问验证/风控页面，请人工确认；不会自动绕过或重试', { hint: '可稍后在普通浏览器确认访问状态；不要自动答题、换号或重复请求' });
}
