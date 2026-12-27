import { existsSync } from 'node:fs';
import { AppError } from '../core/errors.js';
import { candidateBrowserExecutables } from './launcher.js';

export type BrowserTransportMode = 'auto' | 'research-chrome' | 'playwright';

export interface RoutingContext {
  platform: string;
  operation: string;
  identity?: string;
  hasCallerPage?: boolean;
  hasInjectedTestDouble?: boolean;
  mode?: BrowserTransportMode;
  hasSystemBrowser?: boolean;
}

export interface RoutingDecision {
  transport: 'research-chrome' | 'playwright';
  mode: BrowserTransportMode;
  reason: string;
}

const F09_MANAGED_OPERATIONS = new Set([
  'account_login',
  'login_status',
  'revoke_account',
  'account_binding_status',
  'handoff_resume',
]);

const RESEARCH_SUPPORTED_ENTRIES: Record<string, Set<string>> = {
  xiaohongshu: new Set(['list', 'detail', 'search']),
  douyin: new Set(['list', 'detail', 'search']),
  zhihu: new Set(['list', 'detail', 'search']),
  instagram: new Set(['detail']),
  youtube: new Set(['subtitles', 'video_subtitles']),
};

export function resolveBrowserTransportMode(
  raw = process.env.OMNI_BROWSER_TRANSPORT,
): BrowserTransportMode {
  const val = (raw ?? '').trim().toLowerCase();
  if (!val || val === 'auto') return 'auto';
  if (val === 'research-chrome' || val === 'playwright') return val;
  throw new AppError('invalid_argument', `无效的 OMNI_BROWSER_TRANSPORT=${raw}`, {
    hint: '仅支持 auto | research-chrome | playwright',
  });
}

export function hasAvailableSystemBrowser(): boolean {
  const explicit = process.env.OMNI_RESEARCH_CHROME_EXECUTABLE;
  if (explicit) return existsSync(explicit);
  return candidateBrowserExecutables().some((p) => existsSync(p));
}

export function isResearchSupportedEntry(platform: string, operation: string): boolean {
  return RESEARCH_SUPPORTED_ENTRIES[platform]?.has(operation) ?? false;
}

/**
 * Decision 2 (Option C) first-round routing gate:
 * - In `auto` mode, supported read-only entries route directly to `research-chrome`
 *   on the first round (0 Playwright launches, zero pre-probing).
 * - Never falls back from `research-chrome` to `playwright` on risk/login/parse errors,
 *   and never retries `playwright` errors on `research-chrome`.
 * - Preserves DI unit tests, F09 managed lifecycle, and explicit `playwright` override.
 */
export function shouldRouteToResearchChrome(ctx: RoutingContext): RoutingDecision {
  const mode = ctx.mode ?? resolveBrowserTransportMode();

  if (mode === 'playwright') {
    return { transport: 'playwright', mode, reason: 'explicit-playwright-env' };
  }

  if (ctx.hasInjectedTestDouble) {
    return { transport: 'playwright', mode, reason: 'injected-test-double' };
  }

  if (
    ctx.identity === 'managed' ||
    ctx.identity === 'managed/default' ||
    F09_MANAGED_OPERATIONS.has(ctx.operation)
  ) {
    return { transport: 'playwright', mode, reason: 'f09-managed-lifecycle' };
  }

  if (ctx.hasCallerPage) {
    return { transport: 'playwright', mode, reason: 'explicit-caller-page' };
  }

  if (!isResearchSupportedEntry(ctx.platform, ctx.operation)) {
    return { transport: 'playwright', mode, reason: 'unsupported-for-research-chrome' };
  }

  if (mode === 'research-chrome') {
    return { transport: 'research-chrome', mode, reason: 'explicit-research-chrome-env' };
  }

  const available = ctx.hasSystemBrowser ?? hasAvailableSystemBrowser();
  if (!available) {
    return { transport: 'playwright', mode, reason: 'no-system-browser-available' };
  }

  return { transport: 'research-chrome', mode, reason: 'auto-first-round-research-chrome' };
}
