import type { Cookie } from 'playwright';
import { authenticationStatesEqual, normalizeAuthenticationMaterial, type AuthenticationBindingInspector, type AuthenticationStrategy } from '../../core/authentication.js';
import { AppError } from '../../core/errors.js';

const names = ['auth_token', 'ct0'] as const;
const cookieKeys = ['name', 'value', 'domain', 'path', 'expires', 'httpOnly', 'secure', 'sameSite', 'partitionKey'];
export interface XAuthenticationState { cookies: Cookie[]; origins: [] }
/** Internal only. The factory owns fresh isolation and complete resource cleanup. */
export interface XAuthenticationSession {
  context: {
    storageState(): Promise<unknown>;
    setStorageState(state: XAuthenticationState): Promise<void>;
  };
}
export interface XAuthenticationDependencies<S extends XAuthenticationSession> {
  openVerification(): Promise<S>;
  closeVerification(session: S): Promise<void>;
  /** Trusted, independently measured platform login evidence; not local Cookie presence. */
  probe(session: S): Promise<boolean>;
  probePrincipal?(session:S):Promise<string|null>;
}

function selectedState(raw: unknown): XAuthenticationState {
  const state = normalizeAuthenticationMaterial(raw).state;
  const cookies = (state.cookies as unknown[]).filter(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('invalid cookie');
    const c = item as Record<string, unknown>;
    return names.includes(c.name as typeof names[number]) && c.domain === '.x.com';
  }).map(item => {
    const source = item as Record<string, unknown>;
    return Object.fromEntries(cookieKeys.filter(key => source[key] !== undefined).map(key => [key, source[key]])) as unknown as Cookie;
  }).sort((a, b) => a.name.localeCompare(b.name));
  return { cookies, origins: [] };
}

/** Local material validation only. The 2026-11-05 isolated Latest-search experiment
 * restored only .x.com auth_token/ct0 with complete Cookie metadata unchanged after
 * the login probe. twid was rebuilt by the page and is not retained. This evidence
 * covers that tested path only, not all X storage or successful managed publication. */
export const xAuthenticationInspector: AuthenticationBindingInspector = {
  bindingDomain: 'x.cookies.v2',
  inspect(material) {
    const state = normalizeAuthenticationMaterial(material.state).state;
    if (Object.keys(state).some(key => !['cookies', 'origins'].includes(key)) ||
        (state.origins as unknown[]).length !== 0) return { valid: false, bindingMaterial: null };
    const cookies = state.cookies as unknown as Cookie[];
    if (cookies.length !== names.length) return { valid: false, bindingMaterial: null };
    for (const name of names) {
      const matches = cookies.filter(c => c && c.name === name);
      if (matches.length !== 1) return { valid: false, bindingMaterial: null };
      const c = matches[0]!;
      if (c.domain !== '.x.com' || c.path !== '/' || typeof c.value !== 'string' || c.value.trim().length === 0 ||
          typeof c.expires !== 'number' || !Number.isFinite(c.expires) || (c.expires !== -1 && (c.expires <= 0 || c.expires * 1000 <= Date.now())) ||
          typeof c.httpOnly !== 'boolean' || typeof c.secure !== 'boolean' || !['Strict', 'Lax', 'None'].includes(c.sameSite) ||
          Object.keys(c).some(key => !cookieKeys.includes(key)) || c.partitionKey !== undefined) return { valid: false, bindingMaterial: null };
    }
    return { valid: true, bindingMaterial: names.map(name => {
      const c = cookies.find(cookie => cookie.name === name)!;
      return { name, value: c.value, domain: c.domain, path: c.path };
    }) };
  },
};

async function safe<T>(operation: () => Promise<T>): Promise<T> {
  try { return await operation(); } catch {
    throw new AppError('internal', 'X 认证操作失败');
  }
}
export function createXAuthenticationStrategy<S extends XAuthenticationSession>(dependencies: XAuthenticationDependencies<S>): AuthenticationStrategy<S> {
  return {
    inspector: xAuthenticationInspector,
    ...(dependencies.probePrincipal?{probePrincipal:dependencies.probePrincipal}:{}),
    capture: session => safe(async () => selectedState(await session.context.storageState())),
    restore: (session, material) => safe(async () => {
      const normalized = normalizeAuthenticationMaterial(material.state);
      if (!(await xAuthenticationInspector.inspect(normalized)).valid) throw new Error('invalid material');
      const state = selectedState(normalized.state);
      // setStorageState replaces cookies and origin storage; never addCookies/merge.
      await session.context.setStorageState(state);
      if (!authenticationStatesEqual(state, await session.context.storageState())) throw new Error('restore mismatch');
    }),
    openVerification: () => safe(() => dependencies.openVerification()),
    closeVerification: session => safe(() => dependencies.closeVerification(session)),
    probe: async session => {
      try {
        const result = await dependencies.probe(session);
        if (typeof result !== 'boolean') throw new Error('invalid probe result');
        return result;
      } catch (error) {
        if (error instanceof AppError && ['network_error', 'rate_limited', 'risk_control', 'timeout'].includes(error.code)) {
          const retryAfterMs = typeof error.retryAfterMs === 'number' && Number.isFinite(error.retryAfterMs) && error.retryAfterMs >= 0 ? error.retryAfterMs : undefined;
          throw new AppError(error.code, 'X 认证平台探测失败', { retryAfterMs });
        }
        throw new AppError('internal', 'X 认证平台探测失败');
      }
    },
  };
}
