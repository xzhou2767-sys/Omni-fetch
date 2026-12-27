import type { Cookie } from 'playwright';
import {
  authenticationStatesEqual,
  normalizeAuthenticationMaterial,
  type AuthenticationBindingInspector,
  type AuthenticationStrategy,
} from '../../core/authentication.js';
import { AppError } from '../../core/errors.js';

/**
 * Reddit web (shreddit) authentication cookies on `.reddit.com`.
 *
 * Verified 2026-11-22 in fresh isolated Chrome (`channel: 'chrome'`, headed):
 * - Restoring BOTH `reddit_session` and `token_v2` with `origins: []` passes
 *   positive `<shreddit-app user-logged-in="true" logged-in-user-id="t2_...">`
 *   probing while keeping both cookies' complete metadata unchanged (`equal: true`).
 * - Restoring `token_v2` alone fails (`probeRes: false`, `token_v2` mutated).
 * Never capture rotating/tracking cookies (`loid`, `edgebucket`, `csv`, etc.).
 */
const REQUIRED_COOKIES = ['reddit_session', 'token_v2'] as const;
const ALLOWED_COOKIES = REQUIRED_COOKIES;
const COOKIE_KEYS = ['name', 'value', 'domain', 'path', 'expires', 'httpOnly', 'secure', 'sameSite', 'partitionKey'] as const;

export interface RedditAuthenticationState {
  cookies: Cookie[];
  origins: [];
}

/** Internal only. The factory owns fresh isolation and complete resource cleanup. */
export interface RedditAuthenticationSession {
  context: {
    storageState(): Promise<unknown>;
    setStorageState(state: RedditAuthenticationState): Promise<void>;
  };
}

export interface RedditAuthenticationDependencies<S extends RedditAuthenticationSession> {
  openVerification(): Promise<S>;
  closeVerification(session: S): Promise<void>;
  /** Trusted, independently measured platform login evidence; never local Cookie presence. */
  probe(session: S): Promise<boolean>;
  probePrincipal?(session:S):Promise<string|null>;
}

function isRedditCookieDomain(domain: unknown): domain is string {
  return domain === '.reddit.com' || domain === 'www.reddit.com';
}

export function selectRedditAuthState(raw: unknown): RedditAuthenticationState {
  const state = normalizeAuthenticationMaterial(raw).state;
  const matched = new Map<string, Cookie>();
  for (const item of state.cookies as unknown[]) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('invalid cookie');
    const c = item as Record<string, unknown>;
    if (typeof c.name !== 'string' || !ALLOWED_COOKIES.includes(c.name as (typeof ALLOWED_COOKIES)[number])) continue;
    if (!isRedditCookieDomain(c.domain) || c.path !== '/') continue;
    const projected = Object.fromEntries(
      COOKIE_KEYS.filter(key => c[key] !== undefined).map(key => [key, c[key]]),
    ) as unknown as Cookie;
    // Prefer root `.reddit.com` over `www.reddit.com` when both exist.
    const existing = matched.get(c.name);
    if (!existing || (existing.domain !== '.reddit.com' && projected.domain === '.reddit.com')) {
      matched.set(c.name, projected);
    }
  }
  const cookies = [...matched.values()].sort((a, b) => a.name.localeCompare(b.name));
  return { cookies, origins: [] };
}

export const redditAuthenticationInspector: AuthenticationBindingInspector = {
  bindingDomain: 'reddit.cookies.v1',
  inspect(material) {
    const state = normalizeAuthenticationMaterial(material.state).state;
    if (Object.keys(state).some(key => !['cookies', 'origins'].includes(key)) || (state.origins as unknown[]).length !== 0) {
      return { valid: false, bindingMaterial: null };
    }
    const cookies = state.cookies as unknown as Cookie[];
    if (cookies.length < REQUIRED_COOKIES.length || cookies.length > ALLOWED_COOKIES.length) {
      return { valid: false, bindingMaterial: null };
    }
    const seen = new Set<string>();
    for (const c of cookies) {
      if (!c || typeof c !== 'object' || Array.isArray(c)) return { valid: false, bindingMaterial: null };
      if (!ALLOWED_COOKIES.includes(c.name as (typeof ALLOWED_COOKIES)[number]) || seen.has(c.name)) {
        return { valid: false, bindingMaterial: null };
      }
      seen.add(c.name);
      if (
        !isRedditCookieDomain(c.domain)
        || c.path !== '/'
        || typeof c.value !== 'string'
        || c.value.trim().length === 0
        || typeof c.expires !== 'number'
        || !Number.isFinite(c.expires)
        || (c.expires !== -1 && (c.expires <= 0 || c.expires * 1000 <= Date.now()))
        || typeof c.httpOnly !== 'boolean'
        || typeof c.secure !== 'boolean'
        || !['Strict', 'Lax', 'None'].includes(c.sameSite)
        || Object.keys(c).some(key => !COOKIE_KEYS.includes(key as (typeof COOKIE_KEYS)[number]))
        || c.partitionKey !== undefined
      ) {
        return { valid: false, bindingMaterial: null };
      }
    }
    for (const required of REQUIRED_COOKIES) {
      if (!seen.has(required)) return { valid: false, bindingMaterial: null };
    }
    const sorted = [...cookies].sort((a, b) => a.name.localeCompare(b.name));
    return {
      valid: true,
      bindingMaterial: sorted.map(c => ({ name: c.name, value: c.value, domain: c.domain, path: c.path })),
    };
  },
};

async function safe<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError('internal', 'Reddit 认证操作失败');
  }
}

export function createRedditAuthenticationStrategy<S extends RedditAuthenticationSession>(
  dependencies: RedditAuthenticationDependencies<S>,
): AuthenticationStrategy<S> {
  return {
    inspector: redditAuthenticationInspector,
    ...(dependencies.probePrincipal?{probePrincipal:dependencies.probePrincipal}:{}),
    capture: session => safe(async () => selectRedditAuthState(await session.context.storageState())),
    restore: (session, material) => safe(async () => {
      const normalized = normalizeAuthenticationMaterial(material.state);
      if (!(await redditAuthenticationInspector.inspect(normalized)).valid) throw new Error('invalid material');
      const state = selectRedditAuthState(normalized.state);
      // setStorageState replaces cookies and origin storage; never addCookies/merge.
      await session.context.setStorageState(state);
      const observed = await session.context.storageState();
      if (!authenticationStatesEqual(state, observed)) throw new Error('restore mismatch');
    }),
    openVerification: () => safe(() => dependencies.openVerification()),
    closeVerification: session => safe(() => dependencies.closeVerification(session)),
    probe: async session => {
      try {
        const result = await dependencies.probe(session);
        if (typeof result !== 'boolean') throw new Error('invalid probe result');
        return result;
      } catch (error) {
        if (error instanceof AppError && ['network_error', 'rate_limited', 'risk_control', 'timeout', 'parse_failed'].includes(error.code)) {
          const retryAfterMs = typeof error.retryAfterMs === 'number' && Number.isFinite(error.retryAfterMs) && error.retryAfterMs >= 0
            ? error.retryAfterMs
            : undefined;
          throw new AppError(error.code, 'Reddit 认证平台探测失败', { retryAfterMs });
        }
        throw new AppError('internal', 'Reddit 认证平台探测失败');
      }
    },
  };
}
