import type { AuthenticationBindingInspector } from '../../core/authentication.js';

/** Platform-owned interpretation of local authentication material. Values must never be logged. */
export interface AuthCookie { name: string; value: string; domain: string; path: string; expires?: number }
export interface AuthenticationEvidence { valid: boolean; bindingMaterial: unknown }
/** For active or persisted Playwright state; malformed records fail closed, not logout. */
export const bilibiliAuthenticationInspector: AuthenticationBindingInspector = {
  bindingDomain: 'bilibili.cookies.v1',
  inspect(material) {
    const cookies = material.state.cookies;
    if (!Array.isArray(cookies)) throw new Error('invalid cookies');
    const parsed: AuthCookie[] = cookies.map(cookie => {
      if (!cookie || Array.isArray(cookie) || typeof cookie !== 'object' ||
          typeof cookie.name !== 'string' || typeof cookie.value !== 'string' ||
          typeof cookie.domain !== 'string' || typeof cookie.path !== 'string' ||
          (cookie.expires !== undefined && (typeof cookie.expires !== 'number' || !Number.isFinite(cookie.expires)))) throw new Error('invalid cookie');
      return { name: cookie.name, value: cookie.value, domain: cookie.domain, path: cookie.path, ...(cookie.expires === undefined ? {} : { expires: cookie.expires }) };
    });
    return bilibiliAuthentication(parsed);
  }
};

export function bilibiliAuthentication(cookies: AuthCookie[]): AuthenticationEvidence {
  const auth = cookies.filter(c => ['SESSDATA', 'DedeUserID'].includes(c.name) && /(^|\.)bilibili\.com$/.test(c.domain.replace(/^\./, '')))
    .map(c => ({ name: c.name, value: c.value, domain: c.domain, path: c.path, expires: c.expires }))
    .sort((a, b) => (a.name + a.domain + a.path).localeCompare(b.name + b.domain + b.path));
  const session = auth.find(c => c.name === 'SESSDATA');
  const valid = Boolean(session?.value && (session.expires === undefined || session.expires <= 0 || session.expires * 1000 > Date.now()));
  return { valid, bindingMaterial: auth.map(({ expires: _expires, ...rest }) => rest) };
}
