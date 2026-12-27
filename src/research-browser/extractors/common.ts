import { AppError } from '../../core/errors.js';

export type ResearchPlatform = 'xiaohongshu' | 'douyin' | 'zhihu' | 'instagram' | 'youtube';
export type ResearchOperation = 'list' | 'detail' | 'search' | 'subtitles';

export interface PageObservation {
  url: string;
  title?: string;
  bodyText?: string;
  httpStatus?: number;
}

/**
 * Classifies login walls, risk-control/CAPTCHA gates, rate limits, and empty shells
 * honestly per F12B R7. Never retries or attempts to bypass challenges.
 */
export function assertResearchPageHealthy(obs: PageObservation, platform: ResearchPlatform): void {
  const url = String(obs.url ?? '');
  const title = String(obs.title ?? '');
  const text = String(obs.bodyText ?? '');
  const status = obs.httpStatus ?? 200;

  if (status === 429) {
    throw new AppError('rate_limited', `${platform} 触发 HTTP 429 限流`, {
      hint: '已停止新增请求，请稍后重试或改用一键剪藏',
    });
  }

  if (
    /\/login|\/signin\b|passport\.|accounts\/login|website-login/i.test(url) ||
    (platform === 'instagram' && /log in|sign up/i.test(title) && text.trim().length < 80)
  ) {
    throw new AppError('login_required', `${platform} 当前页面需要登录才可继续读取`, {
      hint: '请在隔离研究浏览器中手动登录或使用一键剪藏，系统不会自动越权借用其他账号',
    });
  }

  if (
    /captcha|verify|security-check|web-login-captcha|\/403/i.test(url) ||
    /验证码|安全验证|滑块验证|人机验证|访问受限/.test(title) ||
    (/验证码|滑块|安全验证/.test(text) && text.trim().length < 400)
  ) {
    throw new AppError('risk_control', `${platform} 触发风控或人机验证`, {
      hint: '已立即停止自动化读取，绝不自动解验证码或静默重试',
    });
  }
}

export function cleanText(value: unknown, max = 20_000): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.replace(/\s+/g, ' ').trim();
  return trimmed ? trimmed.slice(0, max) : undefined;
}
