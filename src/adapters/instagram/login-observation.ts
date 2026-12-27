import { AppError } from '../../core/errors.js';

const observed = new WeakSet<AppError>();
/** Internal positive platform fact, never constructed from a public error code. */
export function observedInstagramLoginRequired(): AppError {
  const error = new AppError('login_required', 'Instagram 当前入口明确要求重新登录', { hint: '需要使用专用账户人工重新授权；不会自动登录或换身份。' });
  observed.add(error); return error;
}
export function isObservedInstagramLoginRequired(error: unknown): error is AppError { return error instanceof AppError && observed.has(error); }

/** Only an observed server redirect from the owned task document qualifies.
 * A 403, a login link, another frame or a blocked client navigation is unknown. */
export function instagramLoginRedirect(documentUrl: string, sourceUrl: string, targetUrl: string, status: number, location: string): AppError | undefined {
  try {
    const source = new URL(sourceUrl), target = new URL(targetUrl), declared = new URL(location, source);
    if (source.href !== new URL(documentUrl).href || source.origin !== 'https://www.instagram.com' ||
        target.origin !== source.origin || target.href !== declared.href || ![301, 302, 303, 307, 308].includes(status) ||
        !(target.pathname === '/accounts/login' || target.pathname.startsWith('/accounts/login/'))) return undefined;
    return observedInstagramLoginRequired();
  } catch { return undefined; }
}
