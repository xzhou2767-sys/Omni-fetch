import type { BrowserContext } from 'playwright';
import { normalizeAuthenticationMaterial } from '../core/authentication.js';
import type { ZhihuPrincipalObservation, ZhihuTrustedAuthenticationExecutor } from './zhihu-authentication.js';

/** Code-only caller session. It is never accepted from a semantic tool request. */
export interface ZhihuPlaywrightSession {
  readonly context: BrowserContext;
}

/** Browser creation, platform observation and actual resource closure remain the caller's responsibility. */
export interface ZhihuPlaywrightAuthenticationHooks<S extends ZhihuPlaywrightSession> {
  openFresh(): Promise<S>;
  observePrincipal(session: S): Promise<ZhihuPrincipalObservation>;
  close(session: S): Promise<void>;
  closure(session: S): Promise<{ pageClosed: boolean; contextClosed: boolean; browserClosed: boolean; originalTasksSettled: boolean }>;
}

type PlaywrightStorageState = Exclude<Parameters<BrowserContext['setStorageState']>[0], string>;

/**
 * Connect the existing caller-local authentication strategy to actual Playwright storage operations.
 * This does not launch a browser, decide a platform path, attest an identity, or register a runtime.
 * Hooks must own the isolated browser and prove all original resources ended before publication.
 * A rejected alias is not owned by this executor and is never closed by it. The hook must
 * dispose of any other resources it created without closing the source or a previous target.
 */
export function createZhihuPlaywrightAuthenticationExecutor<S extends ZhihuPlaywrightSession>(
  source: S,
  hooks: ZhihuPlaywrightAuthenticationHooks<S>,
): ZhihuTrustedAuthenticationExecutor<S> {
  const sourceContext = source.context;
  const contexts = new WeakSet<BrowserContext>([sourceContext]);
  const sessions = new WeakMap<S, BrowserContext>([[source, sourceContext]]);
  const contextFor = (session: S, targetOnly = false): BrowserContext => {
    const context = sessions.get(session);
    if (!context || (targetOnly && session === source) || session.context !== context) {
      throw new Error('caller browser session is not owned or has changed');
    }
    return context;
  };
  return {
    captureState: session => contextFor(session).storageState({ indexedDB: true }),
    replaceState: async (session, state) => {
      // Always pass an in-memory data object, never the SDK's alternative path argument.
      const detached = JSON.parse(JSON.stringify(normalizeAuthenticationMaterial(state).state)) as PlaywrightStorageState;
      await contextFor(session, true).setStorageState(detached);
    },
    openFresh: async () => {
      const target = await hooks.openFresh();
      if (!target || typeof target !== 'object') throw new Error('caller browser session is not fresh');
      const context = target.context;
      if (!context || typeof context !== 'object' || sessions.has(target) || contexts.has(context)) {
        throw new Error('caller browser session is not fresh');
      }
      sessions.set(target, context);
      contexts.add(context);
      return target;
    },
    observePrincipal: session => { contextFor(session); return hooks.observePrincipal(session); },
    close: session => { contextFor(session, true); return hooks.close(session); },
    closure: session => { contextFor(session, true); return hooks.closure(session); },
  };
}
