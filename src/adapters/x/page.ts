import type { Page, Request, Response, Route } from 'playwright';
import type { NativeCursor } from '../contract.js';
import { Deadline } from '../../core/deadline.js';
import { AppError } from '../../core/errors.js';
import { retryAfterHeader } from '../../core/risk-policy.js';
import { isXAccessChallenge, xAccessChallengeError } from './access.js';

type ObjectValue = Record<string, unknown>;
export type XNativeKind = 'search' | 'home' | 'detail' | 'comments';
export interface XNativeRequest {
  kind: XNativeKind; pageUrl: string; keyword?: string; focusId?: string;
  rankingMode?: string; continuation?: NativeCursor;
  /** Internal cancellation seam; not part of continuation identity. */
  signal?: AbortSignal;
}
export interface XNativeScope { keyword: string | null; focusId: string | null; rankingMode: string | null }
export interface XNativeContinuation {
  version: 1; kind: XNativeKind; pageUrl: string; scope: XNativeScope; cursor: string;
  seed: { json: NativeCursor; capturedAt: string };
}
const object = (x: unknown): x is ObjectValue => !!x && typeof x === 'object' && !Array.isArray(x);
const fail = (message = 'X 原生游标或请求范围无效'): never => { throw new AppError('invalid_argument', message); };
const cursorValid = (x: unknown): x is string => typeof x === 'string' && x.length > 0 && x.length <= 32768 && !/[\x00-\x20\x7f]/.test(x);
const scopeOf = (r: XNativeRequest): XNativeScope => ({ keyword: r.keyword ?? null, focusId: r.focusId ?? null, rankingMode: r.rankingMode ?? (r.kind === 'detail' || r.kind === 'comments' ? 'Relevance' : null) });
function validateRequest(r: XNativeRequest): void {
  let u: URL; try { u = new URL(r.pageUrl); } catch { return fail(); }
  if (u.origin !== 'https://x.com' || u.username || u.password || u.hash) fail();
  if (r.kind === 'search') {
    if (!r.keyword?.trim() || r.focusId !== undefined || r.rankingMode !== undefined || u.pathname !== '/search' || u.searchParams.get('q') !== r.keyword || u.searchParams.get('f') !== 'live') fail();
  } else if (r.kind === 'home') {
    if (u.pathname !== '/home' || u.search || r.keyword !== undefined || r.focusId !== undefined || r.rankingMode !== undefined || r.continuation !== undefined) fail();
  } else if (r.kind === 'detail' || r.kind === 'comments') {
    if (!r.focusId || !/^\d+$/.test(r.focusId) || !new RegExp('^/[^/]+/status/' + r.focusId + '$').test(u.pathname) || u.search || r.keyword !== undefined || (r.rankingMode !== undefined && r.rankingMode !== 'Relevance')) fail();
  } else fail();
}
function instructions(json: unknown, kind: XNativeKind): unknown[] {
  const j = json as any;
  const value: unknown = kind === 'search' ? j?.data?.search_by_raw_query?.search_timeline?.timeline?.instructions
    : kind === 'home' ? j?.data?.home?.home_timeline_urt?.instructions
      : j?.data?.threaded_conversation_with_injections_v2?.instructions;
  if (!Array.isArray(value) || value.length === 0 || !value.every(i => object(i) && typeof i.type === 'string')) throw new AppError('parse_failed', 'X 目标批次缺少有效 instructions');
  return value;
}
function bottoms(json: unknown, kind: XNativeKind): ObjectValue[] {
  const result: ObjectValue[] = [];
  for (const instruction of instructions(json, kind)) {
    const i = instruction as ObjectValue;
    const entries = Array.isArray(i.entries) ? i.entries : object(i.entry) ? [i.entry] : [];
    for (const entry of entries) if (object(entry) && object(entry.content) && entry.content.cursorType === 'Bottom') result.push(entry.content);
  }
  return result;
}
/** Facts only: service decides hasMore; absence/repeated cursors are not termination. */
export function extractXNativeFacts(json: unknown, kind: XNativeKind) {
  const ins = instructions(json, kind);
  const bs = bottoms(json, kind);
  return {
    instructions: ins.map(i => { const v = i as ObjectValue; return { type: typeof v.type === 'string' ? v.type : null, direction: typeof v.direction === 'string' ? v.direction : null }; }),
    bottom: bs.length === 1 && cursorValid(bs[0]!.value) ? bs[0]!.value as string : null,
    bottomCount: bs.length,
    terminate: ins.filter(i => (i as ObjectValue).type === 'TimelineTerminateTimeline').map(i => ({ ...(i as ObjectValue) })),
  };
}
/** Clone the historical seed, changing only its unique observed Bottom value. */
export function patchXBootstrapBottom(json: NativeCursor, kind: XNativeKind, observedCursor: string): NativeCursor {
  if (!cursorValid(observedCursor)) fail();
  const clone = structuredClone(json);
  const bs = bottoms(clone, kind);
  if (bs.length !== 1 || !cursorValid(bs[0]!.value)) fail('X 历史 seed 缺少唯一可靠 Bottom');
  bs[0]!.value = observedCursor;
  return clone;
}
export function validateXContinuation(value: NativeCursor, request: XNativeRequest): XNativeContinuation {
  validateRequest({ ...request, continuation: undefined });
  if (!object(value) || value.version !== 1 || value.kind !== request.kind || value.pageUrl !== request.pageUrl || request.kind === 'home' || !object(value.scope) || !cursorValid(value.cursor) || !object(value.seed)) return fail();
  const expected = scopeOf(request);
  const actualScope = value.scope;
  if (Object.keys(actualScope).length !== 3 || Object.entries(expected).some(([k, v]) => actualScope[k] !== v)) fail();
  if (typeof value.seed.capturedAt !== 'string' || !Number.isFinite(Date.parse(value.seed.capturedAt)) || !object(value.seed.json)) fail();
  try { patchXBootstrapBottom(value.seed.json as NativeCursor, request.kind, value.cursor); if (!renderableSeed(value.seed.json, request)) fail(); } catch { fail(); }
  return structuredClone(value) as unknown as XNativeContinuation;
}
/** Only top-level timeline items and module items count, never quoted tweets. */
function renderableSeed(json: unknown, request: XNativeRequest): boolean {
  const ids: string[] = [];
  const inspectItem = (item: unknown) => {
    if (!object(item) || !object(item.tweet_results)) return;
    let result = item.tweet_results.result;
    if (!object(result)) return;
    if (result.__typename === 'TweetWithVisibilityResults') result = result.tweet;
    if (object(result) && typeof result.rest_id === 'string' && /^\d+$/.test(result.rest_id) && object(result.legacy)) ids.push(result.rest_id);
  };
  for (const raw of instructions(json, request.kind)) {
    const i = raw as ObjectValue;
    const entries = Array.isArray(i.entries) ? i.entries : object(i.entry) ? [i.entry] : [];
    for (const entry of entries) {
      if (!object(entry) || !object(entry.content)) continue;
      inspectItem(entry.content.itemContent);
      if (Array.isArray(entry.content.items)) for (const moduleItem of entry.content.items) {
        if (object(moduleItem) && object(moduleItem.item)) inspectItem(moduleItem.item.itemContent);
      }
    }
  }
  return request.kind === 'detail' || request.kind === 'comments' ? ids.includes(request.focusId!) : ids.length > 0;
}
function matches(v: ObjectValue, r: XNativeRequest): boolean {
  return r.kind === 'search' ? v.rawQuery === r.keyword && v.product === 'Latest'
    : r.kind === 'home' ? true : v.focalTweetId === r.focusId && v.rankingMode === scopeOf(r).rankingMode;
}
const operationOf = (k: XNativeKind) => k === 'search' ? 'SearchTimeline' : k === 'home' ? 'HomeTimeline' : 'TweetDetail';
export interface XAncillaryFocusResponse {
  collectedAt: string;
  /** Null means the allowed request had no observed response before close. */
  status: number | null;
  json?: NativeCursor;
  unavailable?: true;
}
export interface XNativeBatch {
  json: NativeCursor; variables: Record<string, unknown>;
  source: { type: 'page-native-graphql'; pageUrl: string; operation: string; capturedAt: string; ancillaryFocus: { requests: number; mayContainPostContent: true; bodyCaptured: boolean; includedInNativeBatches: false }; bootstrap: null | { historical: true; capturedAt: string; platformReads: 0; bottomPatched: boolean } };
  observation: {
    freshBatches: number; nativeBatches: number; allowed: number; blocked: number; historicalBootstraps: number;
    staticAllowed: number; documentAllowed: number; blockedOther: number;
    /** Native loader wheel actions only; hard-capped at 32 per continuation. */
    scrollSteps?: number;
    metadataAllowed: number; focusMetadataAllowed: number; blockedApi: number; blockedMedia: number;
    dom: 'not-observed'; native: ReturnType<typeof extractXNativeFacts>; limitations: string[];
    cleanup: { pageClosed: boolean; routesDrained: boolean };
  };
  continuation?: NativeCursor;
  ancillaryFocusResponses?: XAncillaryFocusResponse[];
}
// Deliberately narrow, observed metadata only. Unknown APIs are NOT static assets.
const STATIC_ORIGINS = new Set(['https://x.com', 'https://abs.twimg.com', 'https://pbs.twimg.com', 'https://ton.twimg.com']);
const STATIC_TYPES = new Set(['script', 'font', 'stylesheet', 'image', 'manifest']);
function officialLoginUrl(value: string): boolean {
  try {
    const u = new URL(value);
    return u.origin === 'https://x.com' && (u.pathname === '/i/flow/login' || (u.pathname === '/i/jf/onboarding/web' && u.searchParams.get('mode') === 'login'));
  } catch { return false; }
}
function permittedDocument(u: URL, request: XNativeRequest): boolean {
  if (u.href === new URL(request.pageUrl).href || officialLoginUrl(u.href)) return true;
  return u.origin === 'https://x.com' && !u.search && !u.hash && !!request.focusId
    && new RegExp('^/(?:i/web|[^/]+)/status/' + request.focusId + '$').test(u.pathname);
}
const METADATA_OPERATIONS = new Set(['DataSaverMode', 'ViewerBadgeCounts', 'CreatorStudioTabBarItemQuery']);
const METADATA_PATHS = new Set([
  'POST https://x.com/i/api/1.1/graphql/viewer_context.json',
  'GET https://x.com/i/api/1.1/hashflags.json',
  'GET https://api.x.com/1.1/account/settings.json',
]);
/** Owns the supplied NEW Page; keeps gate installed through bounded close/drain.
 * Cleanup failure is internal/resource-uncertain: driver MUST close the context.
 * No browser launch or cursor injection. F03 signs the outer account/session scope.
 * request.signal is an internal seam, not evidence of upstream MCP cancellation wiring. */
export async function readXNativeBatch(page: Page, request: XNativeRequest, deadline = new Deadline(30_000)): Promise<XNativeBatch> {
  validateRequest(request);
  const continuation = request.continuation === undefined ? undefined : validateXContinuation(request.continuation, request);
  const operation = operationOf(request.kind);
  const seed = continuation ? patchXBootstrapBottom(continuation.seed.json, request.kind, continuation.cursor) : undefined;
  let active = true, allowed = 0, blocked = 0, bootstraps = 0, scrollArmed = false;
  let metadataAllowed = 0, focusMetadataAllowed = 0, blockedApi = 0, blockedMedia = 0;
  let staticAllowed = 0, documentAllowed = 0, blockedOther = 0;
  let accepted: Request | undefined, failure: AppError | undefined;
  let focusRequest: Request | undefined, focusResponseSeen = false, captureOpen = true;
  const ancillaryFocusResponses: XAncillaryFocusResponse[] = [];
  const ancillaryPending = new Set<Promise<unknown>>();
  let resolveFocusArrival!: () => void;
  const focusArrival = new Promise<void>(resolve => { resolveFocusArrival = resolve; });
  let result: XNativeBatch | undefined;
  let scrollSteps = 0;
  let resolveAccepted!: () => void;
  const acceptedPromise = new Promise<void>(resolve => { resolveAccepted = resolve; });
  let resolveResponse!: (r: Response) => void;
  const responsePromise = new Promise<Response>(resolve => { resolveResponse = resolve; });
  let rejectFailure!: (e: AppError) => void;
  const failurePromise = new Promise<never>((_, reject) => { rejectFailure = reject; });
  void failurePromise.catch(() => undefined);
  const stop = (e: AppError) => { if (!failure) { failure = e; active = false; rejectFailure(e); } };
  let resolveBootstrap!: () => void;
  const bootstrapPromise = new Promise<void>(resolve => { resolveBootstrap = resolve; });
  const pending = new Set<Promise<unknown>>();
  let routeFailure = false;
  const track = (p: Promise<unknown>) => {
    pending.add(p);
    void p.then(() => { pending.delete(p); }, () => {
      pending.delete(p); routeFailure = true;
      stop(new AppError('network_error', 'X 页面请求门控失败'));
    });
  };
  const onAbort = () => stop(new AppError('timeout', 'X 页面读取已取消'));
  const check = () => {
    if (request.signal?.aborted) onAbort();
    if (failure) throw failure;
    if (!active) throw new AppError('timeout', 'X 页面读取已停止');
    return deadline.remaining();
  };
  // Thunks ensure no next action starts after failure/cancellation/deadline.
  async function budget<T>(start: () => Promise<T>): Promise<T> {
    const ms = check();
    const p = Promise.resolve().then(() => { check(); return start(); });
    void p.catch(() => undefined);
    const timer = setTimeout(() => stop(new AppError('timeout', 'X 页面读取超时')), ms);
    try { return await Promise.race([p, failurePromise]); }
    finally { clearTimeout(timer); }
  }
  // This is the already-allowed focus request, not a new fetch or target-batch input.
  const captureFocusResponse = (response: Response) => {
    focusResponseSeen = true;
    const record = ancillaryFocusResponses[0]!;
    record.collectedAt = new Date().toISOString(); record.status = response.status();
    const task = (async () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const ms = Math.min(500, check());
        const body = Promise.resolve().then(() => { check(); return response.json(); });
        void body.catch(() => undefined);
        const observed = await Promise.race([
          body.then(json => ({ json })), failurePromise,
          new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), ms); }),
        ]);
        if (observed && captureOpen && active) { record.json = observed.json as NativeCursor; delete record.unavailable; }
      } catch { /* The ancillary body remains explicitly unavailable, with no raw error. */ }
      finally { if (timer) clearTimeout(timer); }
    })();
    ancillaryPending.add(task);
    void task.then(() => ancillaryPending.delete(task), () => ancillaryPending.delete(task));
    resolveFocusArrival();
  };
  const onResponse = (response: Response) => {
    if (!active) return;
    if (response.request() === focusRequest && !focusResponseSeen) { captureFocusResponse(response); return; }
    if (response.request() !== accepted) return;
    if (response.status() === 429) stop(new AppError('rate_limited', 'X 请求受到限流', retryAfterHeader(response.headers?.()['retry-after'])));
    else if (response.status() < 200 || response.status() >= 300) stop(new AppError('network_error', 'X 目标请求未成功'));
    else resolveResponse(response);
  };
  const onFailed = (r: Request) => { if (active && r === accepted) stop(new AppError('network_error', 'X 目标请求失败')); };
  const onClose = () => { if (active) stop(new AppError('network_error', 'X 页面提前关闭')); };
  const loginFailure = () => stop(new AppError('login_required', 'X 页面已观察到登录失效，请人工重新登录'));
  const challengeFailure = () => stop(xAccessChallengeError());
  const onFrameNavigated = (frame: ReturnType<Page['mainFrame']>) => {
    if (active && frame === page.mainFrame() && officialLoginUrl(frame.url())) loginFailure();
    if (active && frame === page.mainFrame() && isXAccessChallenge(frame.url())) challengeFailure();
  };
  const assertNoLogin = async () => {
    check();
    if (isXAccessChallenge(page.url())) { challengeFailure(); check(); }
    if (officialLoginUrl(page.url())) { loginFailure(); check(); }
    // Presence/visibility only; no input values or page text are read.
    const form = await budget(() => page.locator('input[autocomplete="username"]:visible, input[name="username"]:visible, input[type="password"]:visible').first().isVisible());
    if (form && !await budget(() => page.locator('[data-testid="SideNav_AccountSwitcher_Button"]:visible').first().isVisible())) { loginFailure(); check(); }
  };
  const handler = (route: Route) => {
    const work = async () => {
      const r = route.request();
      const deny = async (reason: 'api' | 'media' | 'other') => {
        blocked++; if (reason === 'api') blockedApi++; if (reason === 'media') blockedMedia++; if (reason === 'other') blockedOther++;
        await route.abort();
      };
      if (!active || request.signal?.aborted) { await deny('other'); return; }
      let u: URL; try { u = new URL(r.url()); } catch { await deny('other'); return; }
      const resource = r.resourceType();
      const apiHost = u.hostname === 'x.com' || u.hostname === 'api.x.com';
      const apiPath = /^\/(?:i\/api|1\.1|2|graphql)(?:\/|$)/.test(u.pathname);
      const api = apiHost && (apiPath || resource === 'xhr' || resource === 'fetch');
      const gql = /^\/i\/api\/graphql\/[^/]+\/([^/]+)$/.exec(u.pathname);
      if (resource === 'media' || u.hostname === 'video.twimg.com' || /\.(?:m3u8|mp4|m4s|ts)$/i.test(u.pathname)) { await deny('media'); return; }
      if (!api && !gql) {
        let mainDocument = false; try { mainDocument = r.frame() === page.mainFrame(); } catch { /* worker */ }
        const transport = u.protocol === 'https:' && !u.username && !u.password && r.method() === 'GET';
        if (transport && resource === 'document' && r.isNavigationRequest() && mainDocument && permittedDocument(u, request)) {
          check(); documentAllowed++; await route.continue();
        } else if (transport && STATIC_ORIGINS.has(u.origin) && STATIC_TYPES.has(resource)) {
          check(); staticAllowed++; await route.continue();
        } else await deny('other');
        return;
      }
      let v: unknown; try { v = JSON.parse(u.searchParams.get('variables') ?? 'null'); } catch { /* deny malformed */ }
      let mainFrame = false; try { mainFrame = r.frame() === page.mainFrame(); } catch { /* worker */ }
      const metadataTransport = u.protocol === 'https:' && !u.username && !u.password && apiHost && mainFrame && (resource === 'xhr' || resource === 'fetch');
      const safeApi = metadataTransport && r.method() === 'GET';
      if (metadataTransport && ((safeApi && u.origin === 'https://x.com' && gql && METADATA_OPERATIONS.has(gql[1]!)) || METADATA_PATHS.has(r.method() + ' ' + u.origin + u.pathname))) {
        check(); metadataAllowed++; await route.continue(); return;
      }
      if (safeApi && u.origin === 'https://x.com' && gql?.[1] === 'TweetResultByRestId' && (request.kind === 'detail' || request.kind === 'comments') && object(v) && v.tweetId === request.focusId && focusMetadataAllowed === 0) {
        check(); focusMetadataAllowed++; focusRequest = r;
        ancillaryFocusResponses.push({ collectedAt: new Date().toISOString(), status: null, unavailable: true });
        await route.continue(); return;
      }
      if (!safeApi || u.origin !== 'https://x.com' || !gql || gql[1] !== operation || !object(v) || !matches(v, request)) { await deny('api'); return; }
      check();
      if (continuation && bootstraps === 0 && !Object.hasOwn(v, 'cursor')) {
        bootstraps++; await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(seed) });
        if (active) resolveBootstrap(); return;
      }
      if (allowed === 0 && (continuation ? scrollArmed && bootstraps === 1 && v.cursor === continuation.cursor : !Object.hasOwn(v, 'cursor'))) {
        allowed++; accepted = r; resolveAccepted(); await route.continue(); return;
      }
      await deny('api');
    };
    const p = work(); track(p); return p.catch(() => undefined);
  };
  request.signal?.addEventListener('abort', onAbort, { once: true });
  try {
    check();
    page.on('response', onResponse); page.on('requestfailed', onFailed); page.on('close', onClose); page.on('framenavigated', onFrameNavigated);
    await budget(() => page.route('**/*', handler));
    await budget(() => page.goto(request.pageUrl, { waitUntil: 'domcontentloaded', timeout: check() }));
    await assertNoLogin();
    if (isXAccessChallenge(page.url())) { challengeFailure(); check(); }
    if (continuation) {
      await budget(() => bootstrapPromise);
      await budget(() => page.locator('article').first().waitFor({ state: 'visible', timeout: check() }));
      await assertNoLogin();
      check(); scrollArmed = true;
      // The historical batch can be much taller than a single viewport. Advance the
      // native loader in bounded small steps, never manufacture/inject a request.
      // Acceptance, not response/body completion, immediately stops further wheels.
      for (; scrollSteps < 32 && !accepted;) {
        check(); await assertNoLogin(); check();
        if (accepted) break;
        await budget(() => {
          check();
          if (accepted) return Promise.resolve();
          scrollSteps++;
          return Promise.race([page.mouse.wheel(0, 1800), acceptedPromise]);
        });
        if (accepted) break;
        let settleTimer: ReturnType<typeof setTimeout> | undefined;
        try {
          await budget(() => Promise.race([
            acceptedPromise, responsePromise.then(() => undefined),
            new Promise<void>(resolve => { settleTimer = setTimeout(resolve, 500); }),
          ]));
        } finally { if (settleTimer) clearTimeout(settleTimer); }
      }
      check();
      if (!accepted) throw new AppError('parse_failed', 'X 原生续批在32步滚动安全上限内未发出预期游标请求');
    }
    const response = await budget(() => responsePromise);
    await assertNoLogin();
    let json: NativeCursor;
    try { json = await budget(() => response.json()) as NativeCursor; }
    catch (e) { if (e instanceof AppError) throw e; throw new AppError('parse_failed', 'X 目标响应不是有效 JSON'); }
    check();
    const native = extractXNativeFacts(json, request.kind);
    const capturedAt = new Date().toISOString();
    if (focusRequest) {
      // A finite observation window for an already issued ancillary request; never fetch/retry.
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        if (!focusResponseSeen) await budget(() => Promise.race([focusArrival, new Promise<void>(resolve => { timer = setTimeout(resolve, Math.min(500, check())); })]));
        if (ancillaryPending.size) await budget(() => Promise.allSettled([...ancillaryPending]));
      } finally { if (timer) clearTimeout(timer); }
      check();
    }
    const focusBodyCaptured = ancillaryFocusResponses.some(r => Object.hasOwn(r, 'json'));
    const variables = JSON.parse(new URL(accepted!.url()).searchParams.get('variables')!) as ObjectValue;
    const nextSeed = continuation?.seed ?? { json, capturedAt };
    const executableSeed = renderableSeed(nextSeed.json, request) && bottoms(nextSeed.json, request.kind).length === 1;
    const next: XNativeContinuation | undefined = request.kind !== 'home' && native.bottom && executableSeed
      ? { version: 1, kind: request.kind, pageUrl: request.pageUrl, scope: scopeOf(request), cursor: native.bottom, seed: nextSeed } : undefined;
    result = {
      json, variables,
      source: { type: 'page-native-graphql', pageUrl: request.pageUrl, operation, capturedAt, ancillaryFocus: { requests: focusMetadataAllowed, mayContainPostContent: true, bodyCaptured: focusBodyCaptured, includedInNativeBatches: false }, bootstrap: continuation ? { historical: true, capturedAt: continuation.seed.capturedAt, platformReads: 0, bottomPatched: extractXNativeFacts(continuation.seed.json, request.kind).bottom !== continuation.cursor } : null },
      observation: {
        freshBatches: allowed, nativeBatches: allowed, allowed, blocked, historicalBootstraps: bootstraps, metadataAllowed, focusMetadataAllowed, blockedApi, blockedMedia, staticAllowed, documentAllowed, blockedOther, scrollSteps,
        dom: 'not-observed', native,
        limitations: ['unknown APIs blocked by narrow metadata allowlist; online sufficiency not established', ...(focusRequest && !focusBodyCaptured ? ['allowed same-focus ancillary business response body unavailable; raw is incomplete for that request'] : []), ...(native.bottom && request.kind !== 'home' && !executableSeed ? ['Bottom observed but no renderable historical bootstrap seed; continuation unavailable; end unknown'] : [])],
        cleanup: { pageClosed: false, routesDrained: false },
      },
      ...(next ? { continuation: next as unknown as NativeCursor } : {}),
      ...(focusRequest ? { ancillaryFocusResponses } : {}),
    };
    return result;
  } catch (e) {
    if (e instanceof AppError) throw e;
    let timedOut = false; try { deadline.remaining(); } catch { timedOut = true; }
    throw new AppError(timedOut || (e instanceof Error && e.name === 'TimeoutError') ? 'timeout' : 'network_error', 'X 页面读取未完成');
  } finally {
    active = false; captureOpen = false;
    request.signal?.removeEventListener('abort', onAbort);
    // Fixed finite finalization allowance, separate from (possibly exhausted) read budget.
    // Never unroute; a failed/hanging close leaves the deny gate installed for driver cleanup.
    const cleanupEnd = Date.now() + 1000;
    const bounded = async (p: Promise<unknown>): Promise<boolean> => {
      void p.catch(() => undefined);
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([p.then(() => true, () => false), new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), Math.max(0, cleanupEnd - Date.now())); })]);
      } finally { if (timer) clearTimeout(timer); }
    };
    const closed = await bounded(Promise.resolve().then(() => page.close()));
    const drained = await bounded(Promise.allSettled([...pending, ...ancillaryPending]));
    page.off('response', onResponse); page.off('requestfailed', onFailed); page.off('close', onClose); page.off('framenavigated', onFrameNavigated);
    if (!closed || !drained || routeFailure) throw new AppError('internal', 'X 页面资源清理不确定；调用方必须最终关闭 context', { hint: 'Page close or route drain failed/timed out; request gate remains installed.' });
    if (result) {
      result.source.ancillaryFocus.requests = focusMetadataAllowed;
      result.source.ancillaryFocus.bodyCaptured = ancillaryFocusResponses.some(r => Object.hasOwn(r, 'json'));
      Object.assign(result.observation, { blocked, metadataAllowed, focusMetadataAllowed, blockedApi, blockedMedia, staticAllowed, documentAllowed, blockedOther, cleanup: { pageClosed: true, routesDrained: true } });
    }
  }
}
