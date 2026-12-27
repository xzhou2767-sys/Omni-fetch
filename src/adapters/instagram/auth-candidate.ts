import type { Cookie } from 'playwright';
import { authenticationStatesEqual, normalizeAuthenticationMaterial, type AuthenticationBindingInspector, type AuthenticationStrategy } from '../../core/authentication.js';
import { AppError } from '../../core/errors.js';

/** Development candidate only: not installed as production authentication until
 * fresh replacement/probe/unchanged-state/cleanup is actually verified. The
 * observed three-cookie method is not itself a published F03 generation. */
export const INSTAGRAM_CANDIDATE_COOKIE_NAMES = ['sessionid', 'csrftoken', 'ds_user_id'] as const;
const properties = ['name', 'value', 'domain', 'path', 'expires', 'httpOnly', 'secure', 'sameSite', 'partitionKey'];
export interface InstagramCandidateState { cookies: Cookie[]; origins: [] }
export interface InstagramCandidateSession {
  context: { cookies(urls?: string | string[]): Promise<Cookie[]>; setStorageState(state: InstagramCandidateState): Promise<void> };
}
export interface InstagramCandidateDependencies<S extends InstagramCandidateSession> {
  openVerification(): Promise<S>;
  closeVerification(session: S): Promise<void>;
  /** Real platform evidence, never Cookie presence. A content read must reuse
   * the SAME current complete q/cursor native-response promise for identity, not
   * run an unrequested identity SERP first. Explicit identity-only operations
   * may have their own separately bounded probe. */
  probe(session: S): Promise<boolean>;
}
export function selectInstagramCandidateCookies(cookies: Cookie[]): InstagramCandidateState {
  if (!Array.isArray(cookies)) throw new AppError('internal', 'Instagram 候选认证材料结构无效');
  const selected = cookies.filter(cookie => cookie && INSTAGRAM_CANDIDATE_COOKIE_NAMES.includes(cookie.name as typeof INSTAGRAM_CANDIDATE_COOKIE_NAMES[number]) && ['.instagram.com', 'www.instagram.com', 'instagram.com'].includes(cookie.domain))
    .map(cookie => Object.fromEntries(properties.filter(key => cookie[key as keyof Cookie] !== undefined).map(key => [key, cookie[key as keyof Cookie]])) as unknown as Cookie)
    .sort((a, b) => a.name.localeCompare(b.name));
  return { cookies: selected, origins: [] };
}
export const instagramCandidateInspector: AuthenticationBindingInspector = {
  bindingDomain: 'instagram.cookie-candidate.v1',
  inspect(material) {
    const state = normalizeAuthenticationMaterial(material.state).state;
    if (Object.keys(state).some(key => !['cookies', 'origins'].includes(key)) || (state.origins as unknown[]).length) return { valid: false, bindingMaterial: null };
    const cookies = state.cookies as unknown as Cookie[];
    if (cookies.length !== INSTAGRAM_CANDIDATE_COOKIE_NAMES.length) return { valid: false, bindingMaterial: null };
    for (const name of INSTAGRAM_CANDIDATE_COOKIE_NAMES) {
      const found = cookies.filter(cookie => cookie.name === name);
      if (found.length !== 1) return { valid: false, bindingMaterial: null };
      const cookie = found[0]!;
      if (!['.instagram.com', 'www.instagram.com', 'instagram.com'].includes(cookie.domain) || cookie.path !== '/' || typeof cookie.value !== 'string' || !cookie.value ||
        typeof cookie.expires !== 'number' || !Number.isFinite(cookie.expires) || (cookie.expires !== -1 && cookie.expires * 1000 <= Date.now()) ||
        typeof cookie.secure !== 'boolean' || typeof cookie.httpOnly !== 'boolean' || !['Strict', 'Lax', 'None'].includes(cookie.sameSite) || cookie.partitionKey !== undefined || Object.keys(cookie).some(key => !properties.includes(key))) return { valid: false, bindingMaterial: null };
    }
    // Local material binding only, NOT a platform login claim.
    return { valid: true, bindingMaterial: cookies.map(cookie => ({ name: cookie.name, value: cookie.value, domain: cookie.domain, path: cookie.path })) };
  },
};
async function boundary<T>(operation: () => Promise<T>): Promise<T> { try { return await operation(); } catch { throw new AppError('internal', 'Instagram 候选认证操作失败，未输出材料'); } }
export function createInstagramCandidateStrategy<S extends InstagramCandidateSession>(dependencies: InstagramCandidateDependencies<S>): AuthenticationStrategy<S> {
  const closes = new WeakMap<S, Promise<void>>();
  return {
    inspector: instagramCandidateInspector,
    capture: session => boundary(async () => selectInstagramCandidateCookies(await session.context.cookies('https://www.instagram.com'))),
    restore: (session, material) => boundary(async () => {
      if (!(await instagramCandidateInspector.inspect(normalizeAuthenticationMaterial(material.state))).valid) throw Error('invalid candidate');
      const state = selectInstagramCandidateCookies((material.state.cookies as unknown) as Cookie[]);
      await session.context.setStorageState(state); // Actual SDK replacement; never add/merge.
      if (!authenticationStatesEqual(state, selectInstagramCandidateCookies(await session.context.cookies('https://www.instagram.com')))) throw Error('replacement mismatch');
    }),
    openVerification: () => boundary(() => dependencies.openVerification()),
    closeVerification: session => {
      let closing = closes.get(session);
      if (!closing) { closing = boundary(() => dependencies.closeVerification(session)); closes.set(session, closing); }
      return closing; // Same original close outcome; never retry an uncertain SDK close.
    },
    probe: async session => {
      try { const evidence = await dependencies.probe(session); if (typeof evidence !== 'boolean') throw Error('invalid evidence'); return evidence; }
      catch (error) { if (error instanceof AppError && ['timeout', 'risk_control', 'rate_limited', 'network_error'].includes(error.code)) throw new AppError(error.code, 'Instagram 候选身份平台验证未通过'); throw new AppError('internal', 'Instagram 候选身份平台验证未通过'); }
    },
  };
}
