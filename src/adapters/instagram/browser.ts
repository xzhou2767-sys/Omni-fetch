import { chromium, errors, type Browser, type BrowserContext, type Page } from 'playwright';
import { Deadline } from '../../core/deadline.js';
import { AppError } from '../../core/errors.js';
import { keywordParseFailed } from './search-diagnostics.js';
import { anonymousPostMediaPk, parseManagedCommentResponse, type CapturedGraphql, type InstagramCapture } from './page-state.js';
import { InstagramTaskPolicy, type InstagramTaskDescriptor } from './task-scope.js';
import { assertCommentQueryDefinition, type CommentQueryVerifier } from './comment-query.js';
import { instagramLoginRedirect, observedInstagramLoginRequired } from './login-observation.js';

const GRAPHQL_URL = new RegExp('^https://www[.]instagram[.]com/(?:api/graphql|graphql/query)/?(?:[?].*)?$');
/** Exact relay-internal booleans observed on the logged-in comment transport.
 * A new provider needs a fresh bounded observation before it may be replayed. */
const COMMENT_RELAY_PROVIDERS = Object.freeze([
  '__relay_internal__pv__PolarisIsMobileWebrelayprovider',
  '__relay_internal__pv__PolarisIsLoggedInrelayprovider',
  '__relay_internal__pv__PolarisThreadsStyleCommentsEnabledrelayprovider',
  '__relay_internal__pv__PolarisPinnedCommentsEnabledrelayprovider',
  '__relay_internal__pv__PolarisLikedByAuthorBadgeEnabledrelayprovider',
]);
const DEFAULT_TIMEOUT_MS = 30_000;

interface Observation extends CapturedGraphql {
  postData: string;
  headers: Record<string, string>;
}

/** Trusted, code-only test seam. No profile or storageState is accepted. */
export interface InstagramBrowserDeps {
  launchBrowser?: typeof chromium.launch;
  /** Trusted acquisition seam, never public profile input. The factory must create
   * a quiescent context with serviceWorkers blocked, and must not navigate, fetch
   * task data or capture network bodies before returning. The helper checks the
   * silent state and installs context/page HTTP+WS policy before task navigation.
   * This is a trusted-code contract, not a sandbox for arbitrary factory effects. */
  launchContext?: (timeoutMs: number) => Promise<BrowserContext>;
  /** Code-only borrowed-context task: owns its page; external actual owner must close after capture. */
  borrowedContext?: { context: BrowserContext; abortOwner(): Promise<void>; ownRouteDrain(drain: () => Promise<void>): void };
  /** Required before a trusted ContextFactory is invoked. Not public caller input. */
  task?: InstagramTaskDescriptor;
  signal?: AbortSignal;
  onUncertain?: () => void;
  /** One shared finite grace for resource closure AND original operation settlement. */
  closeTimeoutMs?: number;
}

function safeHeaders(raw: Record<string, string>): Record<string, string> {
  const blocked = new Set(['cookie', 'authorization', 'content-length', 'host', 'connection', 'accept-encoding', 'origin', 'referer']);
  return Object.fromEntries(Object.entries(raw).filter(([key]) => !key.startsWith(':') && !blocked.has(key.toLowerCase())));
}

/** A known task-origin/CDN 429 always stops the owned browser task. */
export function instagramObservedRateLimit(response: { status(): number; url(): string }): boolean {
  let status: number;
  try { status = response.status(); } catch { return false; }
  if (status !== 429) return false;
  try {
    const url = new URL(response.url());
    return url.protocol === 'https:' && (url.origin === 'https://www.instagram.com' || url.hostname === 'static.cdninstagram.com' || url.hostname.endsWith('.cdninstagram.com') || url.hostname.endsWith('.fbcdn.net'));
  } catch { return true; }
}

function validManagedCommentVariables(name: string, input: unknown, policy: InstagramTaskPolicy): boolean {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return false;
  const value = input as Record<string, unknown>;
  const providers = COMMENT_RELAY_PROVIDERS;
  const root = name === 'PolarisPostCommentsPaginationQuery';
  const allowed = root ? ['after', 'first', 'is_mobile_web', 'liked_by_author_badge_enabled', 'media_id', 'sort_order', ...providers] : ['after', 'before', 'first', 'last', 'parent_comment_id', ...providers];
  if (Object.keys(value).some(key => !allowed.includes(key)) || providers.some(key => key in value && typeof value[key] !== 'boolean') ||
      ('liked_by_author_badge_enabled' in value && typeof value.liked_by_author_badge_enabled !== 'boolean') ||
      !Number.isSafeInteger(value.first) || (value.first as number) < 1 || (value.first as number) > 50) return false;
  if (root) return typeof value.after === 'string' && !!value.after && value.after.length <= 65536 && policy.hasObservedRootContinuation(value.after) &&
    value.is_mobile_web === false && value.sort_order === 'popular';
  if (value.before !== null || value.last !== null || typeof value.parent_comment_id !== 'string') return false;
  if (value.after === null) return true;
  return typeof value.after === 'string' && !!value.after && value.after.length <= 65536 && policy.hasObservedParentContinuation(value.parent_comment_id, value.after);
}

function freezeParsedJson(value: unknown): unknown {
  const pending = [value], seen = new Set<object>();
  while (pending.length) {
    const current = pending.pop();
    if (!current || typeof current !== 'object' || seen.has(current)) continue;
    seen.add(current);
    for (const item of Object.values(current)) if (item && typeof item === 'object') pending.push(item);
    Object.freeze(current);
  }
  return value;
}

/** One fresh anonymous page. Page-generated GraphQL is observed as a template,
 * but aborted BEFORE dispatch. Only one explicit replay may reach the platform. */
export class InstagramPageSession {
  private templates: Observation[] = [];
  private graphql: CapturedGraphql[] = [];
  private documentHtml = '';
  private navigationStatus: number | null = null;
  private collectedAt = '';
  private stopped = false;
  private replayUsed = false;
  private observedLoginFailure?: AppError;
  private permit: { body: string; url: string; frame?: object } | undefined;
  private readonly routeTasks = new Set<Promise<unknown>>();
  private routeRevision = 0;
  private routeFailed = false;
  private ownRoute<T>(original: Promise<T>): Promise<T> {
    this.routeRevision++;
    this.routeTasks.add(original);
    void original.then(() => this.routeTasks.delete(original), () => { this.routeFailed = true; this.routeTasks.delete(original); });
    return original;
  }
  /** Called only after stopping and closing the actual page/context owner. */
  routeFailureObserved(): boolean { return this.routeFailed; }
  async drainRoutes(): Promise<void> {
    if (typeof this.page.unrouteAll === 'function' && !(typeof this.page.isClosed === 'function' && this.page.isClosed())) {
      await this.ownRoute(this.page.unrouteAll({ behavior: 'wait' }));
    }
    for (;;) {
      await Promise.allSettled([...this.routeTasks]);
      const revision = this.routeRevision;
      await new Promise<void>(resolve => setImmediate(resolve));
      if (this.routeTasks.size || revision !== this.routeRevision) continue;
      return;
    }
  }
  private observation = { graphqlDispatches: 0, blockedGraphqlRequests: 0, blockedAncillaryRequests: 0, cleanupConfirmed: false };

  constructor(readonly page: Page, private readonly deadline = new Deadline(DEFAULT_TIMEOUT_MS), private readonly signal?: AbortSignal, readonly policy = new InstagramTaskPolicy(), private readonly scopeContext?: BrowserContext, private readonly commentVerifier: CommentQueryVerifier = assertCommentQueryDefinition) {}

  stop(): void { this.stopped = true; this.permit = undefined; }
  private async observeLoginRedirect(request: any): Promise<void> {
    try {
      if (request.resourceType() !== 'document' || !request.isNavigationRequest() || request.frame() !== this.page.mainFrame()) return;
      const previous = request.redirectedFrom?.();
      if (!previous || !this.policy.ownsDocumentRequest(previous) || previous.url() !== this.policy.scope?.documentUrl) return;
      const response = await previous.response();
      if (!response) return;
      const error = instagramLoginRedirect(this.policy.scope!.documentUrl, previous.url(), request.url(), response.status(), response.headers()['location'] ?? '');
      if (error) this.observedLoginFailure = error;
    } catch { /* Unknown is not a login failure. No extra request is sent. */ }
  }
  confirmClosed(): void { this.observation.cleanupConfirmed = true; }
  private check(): number {
    if (this.stopped || this.signal?.aborted) throw new AppError('timeout', 'Instagram 调用已取消或超时');
    return this.deadline.remaining();
  }
  async pause(ms: number): Promise<void> {
    await this.page.waitForTimeout(Math.min(ms, this.check()));
    this.check();
  }

  async initialize(): Promise<void> {
    if (typeof this.page.mainFrame === 'function') this.policy.bindDocumentFrame(this.page.mainFrame());
    if (this.scopeContext && typeof this.scopeContext.route === 'function') {
      await this.scopeContext.route('**/*', route => this.ownRoute((async () => {
        const request = route.request();
        let allowed = false; try { this.check(); allowed = this.policy.general(request.url(), request.method(), request.resourceType(), request); } catch { /* stopped/expired */ }
        if (allowed) await this.ownRoute(route.continue());
        else { this.observation.blockedAncillaryRequests++; await this.ownRoute(route.abort()).catch(() => {}); }
      })()));
      await this.scopeContext.routeWebSocket('**/*', socket => this.ownRoute((async () => { await this.ownRoute(socket.close()).catch(() => {}); })()));
    }
    // Metadata reading never downloads images, fonts or full video files. Blocking
    // service workers in newContext ensures the GraphQL gate cannot be bypassed.
    await this.page.route('**/*', route => this.ownRoute((async () => {
      const request = route.request();
      // Non-GraphQL POSTs and task-irrelevant media/IM traffic are not needed by
      // the observed anonymous page-state path. This is a boundary, not a claim
      // that arbitrary GETs are semantically read-only.
      let allowed = false; try { this.check(); allowed = this.policy.general(request.url(), request.method(), request.resourceType(), request); } catch { /* stopped/expired */ }
      if (!allowed) {
        await this.observeLoginRedirect(request);
        this.observation.blockedAncillaryRequests++;
        await this.ownRoute(route.abort()).catch(() => {}); return;
      }
      await this.ownRoute(route.fallback());
    })()));
    await this.page.route(GRAPHQL_URL, route => this.ownRoute((async () => {
      const request = route.request();
      if (request.method() !== 'POST' || !this.policy.scope) { this.observation.blockedGraphqlRequests++; await this.ownRoute(route.abort()).catch(() => {}); return; }
      if (typeof this.page.mainFrame === 'function') {
        let matches = false; try { matches = request.frame() === this.page.mainFrame(); } catch { /* unknown frame fails closed */ }
        if (!matches) { this.observation.blockedGraphqlRequests++; await this.ownRoute(route.abort()).catch(() => {}); return; }
      }
      const postData = request.postData() ?? '';
      try {
        this.check();
        const permit = this.permit;
        let ownerFrame = true;
        if (permit?.frame) { try { ownerFrame = request.frame() === permit.frame; } catch { ownerFrame = false; } }
        if (permit !== undefined && postData === permit.body && request.url() === permit.url && ownerFrame && this.policy.scope) {
          this.permit = undefined; // Consume synchronously: a duplicate request cannot pass.
          this.observation.graphqlDispatches++;
          await this.ownRoute(route.continue()); return;
        }
        const params = new URLSearchParams(postData);
        const requestName = params.get('fb_api_req_friendly_name');
        // A friendly name alone cannot authorize a persisted GraphQL document.
        // Unverified bootstrap requests remain blocked with the other unknowns.
        let variables: unknown;
        try { variables = JSON.parse(params.get('variables') ?? 'null'); } catch { /* unknown */ }
        if (requestName && this.policy.graphql(requestName, variables) && !this.templates.some(item => item.requestName === requestName)) {
          // allHeaders may wait for post-dispatch CDP metadata while this route
          // is paused. The synchronous pre-dispatch header set is sufficient:
          // credentials are never copied; the page owns its anonymous cookie jar.
          const headers = safeHeaders(request.headers());
          this.check();
          this.templates.push(Object.freeze({ url: request.url(), requestName, variables: freezeParsedJson(variables), data: undefined, at: new Date().toISOString(), postData, headers: Object.freeze(headers) }));
        }
      } catch { /* A cancelled page must not dispatch a late request. */ }
      this.observation.blockedGraphqlRequests++;
      await this.ownRoute(route.abort()).catch(() => {});
    })()));
  }

  get url(): string { return this.page.url(); }

  async navigate(url: string, _deadline?: Deadline): Promise<{ status: number | null; finalUrl: string; documentHtml: string }> {
    this.policy.bind(url);
    let target: URL;
    try { target = new URL(url); } catch { throw new AppError('invalid_argument', 'Instagram 页面地址无效'); }
    if (target.origin !== 'https://www.instagram.com') throw new AppError('invalid_argument', 'Instagram 导航必须使用已授权的平台 origin');
    let response;
    try { response = await this.page.goto(url, { waitUntil: 'domcontentloaded', timeout: this.check() }); }
    catch (error) {
      if (this.observedLoginFailure) throw this.observedLoginFailure;
      this.check();
      if (error instanceof errors.TimeoutError) throw new AppError('timeout', 'Instagram 页面导航超时');
      throw new AppError('network_error', 'Instagram 页面导航失败');
    }
    this.navigationStatus = response?.status() ?? null;
    if (this.navigationStatus === 429) throw new AppError('rate_limited', 'Instagram 页面请求被限流（HTTP 429）');
    if (this.navigationStatus !== null && this.navigationStatus >= 500) throw new AppError('network_error', 'Instagram 页面返回 ' + this.navigationStatus);
    const declaredLength = typeof response?.headers === 'function' ? response.headers()['content-length'] : undefined;
    if (this.policy.scope?.readFamily === 'post-state' && declaredLength && /^\d+$/.test(declaredLength) && Number(declaredLength) > 4 * 1024 * 1024) throw new AppError('parse_failed', 'Instagram 帖子页面超过解析预算');
    this.documentHtml = response ? await response.text() : '';
    if (this.policy.scope?.readFamily === 'post-state' && Buffer.byteLength(this.documentHtml, 'utf8') > 4 * 1024 * 1024) throw new AppError('parse_failed', 'Instagram 帖子页面超过解析预算');
    await this.pause(1_500);
    const finalUrl = this.page.url();
    const final = new URL(finalUrl);
    if (final.origin !== target.origin) throw new AppError('unsupported', 'Instagram 页面重定向超出平台 origin；未继续读取');
    if (final.pathname === '/accounts/login' || final.pathname.startsWith('/accounts/login/')) throw observedInstagramLoginRequired();
    if (['/challenge', '/checkpoint'].some(prefix => final.pathname === prefix || final.pathname.startsWith(prefix + '/'))) throw new AppError('risk_control', 'Instagram 返回挑战/验证页面', { hint: '停止自动重试；需要人工处理' });
    this.collectedAt = new Date().toISOString();
    if (this.policy.scope?.readFamily === 'post-state') {
      const code = this.policy.scope.code;
      const mediaPk = code && anonymousPostMediaPk({ pageUrl: url, finalUrl, status: this.navigationStatus, documentHtml: this.documentHtml, collectedAt: this.collectedAt, graphql: [] }, code);
      if (mediaPk) this.policy.scope.mediaPk = mediaPk;
    }
    return { status: this.navigationStatus, finalUrl, documentHtml: this.documentHtml };
  }

  async dismissDialogs(): Promise<void> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      this.check();
      const dialog = this.page.locator('[role="dialog"]').first();
      if (!(await dialog.count())) return;
      let clicked = false;
      for (const candidate of [dialog.locator('[aria-label="Close"]').first(), dialog.getByRole('button', { name: /^close$/i }).first()]) {
        try {
          if (await candidate.count()) { await candidate.click({ timeout: Math.min(2_500, this.check()) }); clicked = true; break; }
        } catch { this.check(); }
      }
      if (!clicked) await this.page.keyboard.press('Escape');
      await this.pause(700);
    }
  }

  async scroll(steps: number, _deadline?: Deadline): Promise<void> {
    for (let index = 0; index < steps; index += 1) {
      this.check();
      await this.page.mouse.wheel(0, 1_400);
      await this.pause(1_200);
    }
  }

  async firstGraphql(name: string): Promise<Observation | undefined> {
    this.check(); return this.templates.find(item => item.requestName === name);
  }
  async waitForGraphql(name: string, _deadline?: Deadline): Promise<Observation> {
    for (;;) {
      this.check();
      const found = this.templates.find(item => item.requestName === name);
      if (found) return found;
      await this.pause(100);
    }
  }

  /** Method/production seam for one comment batch from a keyword document. The
   * current transport stays page-local; the target/after must already be bound
   * from a verified snapshot, and the complete loaded query is pinned below. */
  async replayClientDefinedComments(reference: Observation, name: 'PolarisPostCommentsPaginationQuery' | 'PolarisPostChildCommentsQuery', variables: unknown): Promise<unknown> {
    this.check();
    if (this.replayUsed) throw new AppError('unsupported', 'Instagram 每次调用最多读取一个新的原生批次');
    if (!this.templates.includes(reference) || reference.requestName !== 'PolarisKeywordSearchExplorePageRelayQuery' || this.policy.scope?.readFamily !== 'keyword-serp') throw new AppError('invalid_argument', 'Instagram 评论缺少当前关键词页传输与同帖快照证据');
    let copied: Record<string, unknown>;
    try { copied = JSON.parse(JSON.stringify(variables)); } catch { throw new AppError('invalid_argument', 'Instagram 评论变量不是JSON'); }
    if (!copied || typeof copied !== 'object' || Array.isArray(copied) || !this.policy.graphql(name, copied) || !validManagedCommentVariables(name, copied, this.policy)) throw new AppError('invalid_argument', 'Instagram 评论请求不属于已绑定快照范围');
    const currentUrl = this.url;
    const definition = await this.page.evaluate(({ name, allowed, explicitDesktop }) => {
      try {
        let q = (globalThis as any).require?.(name + '.graphql'); q = q?.default ?? q;
        if (q?.params?.operationKind !== 'query' || q.params.name !== name || typeof q.params.id !== 'string') return { failed: 'client-module' as const };
        const providers: Record<string, boolean> = {};
        const observedProviders = new Map<any, boolean>();
        for (const [key, module] of Object.entries(q.params.providedVariables ?? {})) {
          if (!allowed.includes(key)) return { failed: 'provider-key' as const };
          // Relay artifacts normally hold the provider object itself. A module
          // name is also resolved within this same loaded client, never input JSON.
          let provider = typeof module === 'string' ? (globalThis as any).require?.(module) : module as any;
          provider = provider?.default ?? provider;
          // The observed desktop root request explicitly supplies false for both
          // aliases of this provider. Its getter throws in the desktop keyword
          // shell; preserve that proven explicit context instead of invoking the
          // unavailable client getter or inventing a new value. Both aliases must
          // still refer to the same actual object in this pinned client artifact.
          if (name === 'PolarisPostCommentsPaginationQuery' && explicitDesktop &&
              (key === 'is_mobile_web' || key === '__relay_internal__pv__PolarisIsMobileWebrelayprovider')) {
            const original = q.params.providedVariables?.is_mobile_web;
            const mobile = original?.default ?? original;
            if (!provider || provider !== mobile) return { failed: 'mobile-provider-alias' as const };
            providers[key] = false; continue;
          }
          const value = observedProviders.has(provider) ? observedProviders.get(provider) : provider?.get?.(); if (typeof value !== 'boolean') return { failed: 'provider-value' as const };
          observedProviders.set(provider, value);
          providers[key] = value;
        }
        return { doc: q.params.id, providers };
      } catch { return { failed: 'client-provider' as const }; }
    }, { name, allowed: [...COMMENT_RELAY_PROVIDERS, ...(name === 'PolarisPostCommentsPaginationQuery' ? ['is_mobile_web', 'liked_by_author_badge_enabled'] : [])], explicitDesktop: name === 'PolarisPostCommentsPaginationQuery' && copied.is_mobile_web === false });
    this.check();
    if (!definition || 'failed' in definition || !definition.doc || definition.doc.length > 256 || this.url !== currentUrl) throw new AppError('unsupported', 'Instagram 当前评论模块或只读provider未能核验', { hint: 'instagram.comment-readiness.stage=' + (definition && 'failed' in definition ? definition.failed : 'page-or-document') });
    if (Object.entries(definition.providers).some(([key, value]) => Object.hasOwn(copied, key) && copied[key] !== value)) throw new AppError('unsupported', 'Instagram 当前provider与明确的评论读取条件不一致，未发送请求');
    copied = { ...copied, ...definition.providers };
    const params = new URLSearchParams(reference.postData);
    params.set('fb_api_req_friendly_name', name); params.set('doc_id', definition.doc);
    const headers = { ...reference.headers };
    for (const key of Object.keys(headers)) if (key.toLowerCase() === 'x-fb-friendly-name') headers[key] = name;
    const derived: Observation = Object.freeze({ url: reference.url, requestName: name, variables: freezeParsedJson(copied), data: undefined, at: new Date().toISOString(), postData: params.toString(), headers: Object.freeze(headers) });
    this.templates.push(derived);
    return this.replayGraphql(derived, copied);
  }

  /** Private method-discovery seam: derive the logged-in root query document
   * from this same page, reusing only a captured same-page reply transport. It
   * remains subject to the normal scope, definition and one-batch checks below. */
  async replayClientDefinedRootComments(reference: Observation, variables: unknown): Promise<unknown> {
    this.check();
    if (this.replayUsed) throw new AppError('unsupported', 'Instagram 每次调用最多读取一个新的原生批次');
    if (!this.templates.includes(reference) || reference.requestName !== 'PolarisPostChildCommentsQuery') throw new AppError('invalid_argument', 'Instagram 缺少当前页面的回复读取模板');
    const { url, postData } = reference;
    const headers = { ...reference.headers };
    const pageUrl = this.url;
    let copied: unknown;
    try {
      const encoded = JSON.stringify(variables);
      if (typeof encoded !== 'string') throw new Error('not-json');
      copied = JSON.parse(encoded);
    } catch { throw new AppError('invalid_argument', 'Instagram 评论续取变量不是有效 JSON'); }
    const value = copied && typeof copied === 'object' && !Array.isArray(copied) ? copied as Record<string, unknown> : undefined;
    const providers = COMMENT_RELAY_PROVIDERS;
    if (!value || Object.keys(value).some(key => !['after', 'first', 'is_mobile_web', 'media_id', 'sort_order', ...providers].includes(key)) ||
        typeof value.after !== 'string' || !value.after || value.after.length > 65536 || !this.policy.hasObservedRootContinuation(value.after) ||
        !Number.isSafeInteger(value.first) || (value.first as number) < 1 || (value.first as number) > 50 ||
        value.is_mobile_web !== false || value.sort_order !== 'popular' ||
        providers.some(key => key in value && typeof value[key] !== 'boolean') ||
        new URL(url).origin !== new URL(pageUrl).origin || !this.policy.graphql('PolarisPostCommentsPaginationQuery', copied)) throw new AppError('invalid_argument', 'Instagram 根评论请求不属于当前帖子或参数超出范围');
    await this.commentVerifier(this.page, reference.requestName, postData);
    this.check();
    const name = 'PolarisPostCommentsPaginationQuery';
    const doc = await this.page.evaluate(name => {
      let query: any;
      try { query = (globalThis as any).require?.(name + '.graphql'); } catch { return null; }
      query = query?.default ?? query;
      return query?.params?.name === name && query.params.operationKind === 'query' && typeof query.params.id === 'string' ? query.params.id : null;
    }, name);
    this.check();
    if (this.url !== pageUrl || typeof doc !== 'string' || !doc.trim() || doc.length > 256 || !this.policy.graphql(name, copied) || !this.policy.hasObservedRootContinuation(value.after)) throw new AppError('unsupported', 'Instagram 当前页面没有可验证的根评论查询定义');
    const params = new URLSearchParams(postData);
    params.set('fb_api_req_friendly_name', name);
    params.set('doc_id', doc);
    const derived: Observation = Object.freeze({ url, requestName: name, variables: freezeParsedJson(copied), data: undefined, at: new Date().toISOString(), postData: params.toString(), headers: Object.freeze(headers) });
    this.templates.push(derived);
    return this.replayGraphql(derived, copied);
  }

  /** No cached credential headers or templates leave this page. The template came
   * from this same document and was blocked before dispatch, not fetched and dropped. */
  async replayGraphql(template: Observation, variables: unknown, _deadline?: Deadline): Promise<unknown> {
    this.check();
    if (!this.templates.includes(template)) throw new AppError('invalid_argument', 'Instagram 续取模板不属于当前页面');
    // Freeze the exact material used by the policy, definition check and send.
    // The caller can retain both template and variables while verification awaits.
    const { url, requestName, postData } = template;
    const headers = { ...template.headers };
    const pageUrl = this.url;
    let encoded: string, scopedVariables: unknown;
    try {
      const serialized = JSON.stringify(variables);
      if (typeof serialized !== 'string') throw new Error('not-json');
      encoded = serialized;
      scopedVariables = JSON.parse(serialized);
    } catch { throw new AppError('invalid_argument', 'Instagram 续取变量不是有效 JSON'); }
    if (new URL(url).origin !== new URL(pageUrl).origin) throw new AppError('invalid_argument', 'Instagram 续取模板不属于当前页面');
    if (!this.policy.graphql(requestName, scopedVariables)) throw new AppError('invalid_argument', 'Instagram 原生读取不属于已绑定任务document/读族');
    if ((requestName === 'PolarisPostCommentsPaginationQuery' || requestName === 'PolarisPostChildCommentsQuery') && !validManagedCommentVariables(requestName, scopedVariables, this.policy)) {
      throw new AppError('invalid_argument', 'Instagram 评论续取参数超出已观察范围');
    }
    if (this.replayUsed) throw new AppError('unsupported', 'Instagram 每次调用最多读取一个新的原生批次');
    // Reserve synchronously before definition verification awaits; a concurrent
    // replay cannot spend the same one-batch allowance. Failed checks do not retry.
    this.replayUsed = true;
    if (requestName === 'PolarisPostCommentsPaginationQuery' || requestName === 'PolarisPostChildCommentsQuery') {
      await this.commentVerifier(this.page, requestName, postData);
      this.check();
      if (this.url !== pageUrl || !this.policy.graphql(requestName, scopedVariables)) throw new AppError('invalid_argument', 'Instagram 页面或任务范围已变化，未发送续取请求');
    }
    const params = new URLSearchParams(postData);
    params.set('variables', encoded);
    const body = params.toString();
    this.permit = { body, url, ...(typeof this.page.mainFrame === 'function' ? { frame: this.page.mainFrame() } : {}) };
    let result: { status: number; text: string };
    try {
      result = await this.page.evaluate(async ({ body, headers, url, ms, managedComment }) => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), ms);
        try {
          const response = await fetch(url, { method: 'POST', headers, body, credentials: 'same-origin', mode: 'same-origin', redirect: 'error', signal: controller.signal });
          // Preserve the actual HTTP classification even when an error body is
          // oversized, malformed, or never finishes; no error body is needed.
          if (response.status !== 200) { controller.abort(); return { status: response.status, text: '' }; }
          if (!managedComment) return { status: response.status, text: await response.text() };
          const reader = response.body?.getReader();
          if (!reader) return { status: response.status, text: '' };
          const decoder = new TextDecoder('utf-8', { fatal: true });
          const parts: string[] = []; let bytes = 0;
          try {
            for (;;) {
              const part = await reader.read();
              if (part.done) break;
              bytes += part.value.byteLength;
              if (bytes > 4 * 1024 * 1024) { controller.abort(); throw new Error('comment-response-budget'); }
              parts.push(decoder.decode(part.value, { stream: true }));
            }
            parts.push(decoder.decode());
            return { status: response.status, text: parts.join('') };
          } finally { reader.releaseLock(); }
        } finally { clearTimeout(timer); }
      }, { body, headers, url, ms: this.check(), managedComment: requestName === 'PolarisPostCommentsPaginationQuery' || requestName === 'PolarisPostChildCommentsQuery' });
    } catch {
      this.check();
      throw new AppError('network_error', 'Instagram 页面内续取请求失败');
    } finally { this.permit = undefined; }
    this.check();
    if (result.status === 429) throw new AppError('rate_limited', 'Instagram 续取请求被限流（HTTP 429）');
    if (result.status !== 200) throw new AppError('network_error', 'Instagram 续取请求返回 ' + result.status);
    let data: unknown;
    try {
      const text = result.text.startsWith('for (;;);') ? result.text.slice(9) : result.text;
      data = requestName === 'PolarisPostCommentsPaginationQuery' || requestName === 'PolarisPostChildCommentsQuery'
        ? parseManagedCommentResponse(text) : JSON.parse(text);
    }
    catch { throw keywordParseFailed('response-json', 'Instagram 续取响应不是合法 JSON'); }
    if (data && typeof data === 'object' && !Array.isArray(data) && Array.isArray((data as { errors?: unknown }).errors) && (data as { errors: unknown[] }).errors.length) {
      // Platform error messages may echo tokens or submitted values. Never concatenate them.
      throw keywordParseFailed('response-graphql', 'Instagram 续取响应包含 GraphQL 错误；未伪装为空列表');
    }
    this.collectedAt = new Date().toISOString();
    this.graphql.push({ url, requestName, variables: scopedVariables, data, at: this.collectedAt });
    return data;
  }

  async capture(pageUrl: string): Promise<InstagramCapture> {
    this.check();
    return { pageUrl, finalUrl: this.page.url(), status: this.navigationStatus, documentHtml: this.documentHtml,
      collectedAt: this.collectedAt || new Date().toISOString(), graphql: [...this.graphql], observation: this.observation };
  }
  async bodyText(): Promise<string> { this.check(); return this.page.locator('body').innerText({ timeout: this.check() }); }
}

/** Own a fresh non-persistent context: never open the dedicated account profile,
 * even when one exists or OMNI_HEADLESS=0. Expiry/cancellation closes the owned
 * browser, then reports failure; cleanup is drained under the caller's lease. */
export async function withInstagramPage<T>(provided: Deadline | undefined, task: (session: InstagramPageSession) => Promise<T>, deps: InstagramBrowserDeps = {}): Promise<T> {
  const deadline = provided ?? new Deadline(DEFAULT_TIMEOUT_MS);
  let interrupted: AppError | undefined;
  let operationSucceeded = false;
  let observedRateLimit = false;
  const check = () => { if (interrupted) throw interrupted; if (deps.signal?.aborted) throw new AppError('timeout', 'Instagram 调用已取消'); return deadline.remaining(); };
  check();
  const launch = deps.launchBrowser ?? chromium.launch.bind(chromium);
  const policy = new InstagramTaskPolicy(deps.task);
  if (deps.borrowedContext && typeof deps.borrowedContext.ownRouteDrain !== 'function') throw new AppError('unsupported', 'Instagram borrowed context必须向真实外部owner登记route drain');
  if ((deps.launchContext || deps.borrowedContext) && !deps.task) throw new AppError('unsupported', 'Instagram ContextFactory 必须预声明code-only任务document/必要读族；不作授权默认');
  let browser: Browser | undefined;
  let context: BrowserContext | undefined;
  let ownedPage: Page | undefined;
  let borrowedAbort: Promise<void> | undefined;
  let session: InstagramPageSession | undefined;
  let closing: Promise<void> | undefined;
  let operation: Promise<T> | undefined;
  let rateListener: ((response: { status(): number; url(): string }) => void) | undefined;
  const close = () => {
    // Do not memoize an empty acquisition: a late actual SDK owner still needs closing.
    const owner = deps.borrowedContext ? ownedPage ? () => ownedPage!.close() : undefined : browser ? () => browser!.close() : context ? () => context!.close() : undefined;
    if (!owner) return Promise.resolve();
    if (closing) return closing;
    // Publish the original close promise before entering SDK code: close can
    // synchronously trigger a 429/cancellation callback which re-enters here.
    let resolve!: (value: void | PromiseLike<void>) => void, reject!: (error: unknown) => void;
    closing = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
    try { resolve(owner()); } catch (error) { reject(error); }
    return closing;
  };
  let stop: (error: AppError) => void = () => {};
  let timer: NodeJS.Timeout | undefined;
  const abort = () => stop(new AppError('timeout', 'Instagram 调用已取消'));
  try {
    const cancelled = new Promise<never>((_, reject) => { stop = error => { if (interrupted) return; interrupted = error; session?.stop(); if (deps.borrowedContext) { borrowedAbort ??= deps.borrowedContext.abortOwner(); void borrowedAbort.catch(() => {}); } void close().catch(() => {}); reject(error); }; });
    timer = setTimeout(() => stop(new AppError('timeout', 'Instagram 调用预算已耗尽')), check());
    deps.signal?.addEventListener('abort', abort, { once: true });
    if (deps.signal?.aborted) abort();
    operation = (async () => {
      check();
      if (deps.borrowedContext) {
        context = deps.borrowedContext.context;
        if (typeof context.route !== 'function' || typeof context.routeWebSocket !== 'function' || typeof context.pages !== 'function' || typeof context.serviceWorkers !== 'function') throw new AppError('unsupported', 'Instagram borrowed context无法确认任务scope');
        if (context.pages().some(page => page.url() !== 'about:blank') || context.serviceWorkers().length) throw new AppError('unsupported', 'Instagram borrowed context必须静默且无活动worker');
      } else if (deps.launchContext) {
        context = await deps.launchContext(check());
        if (typeof context.route !== 'function' || typeof context.routeWebSocket !== 'function' || typeof context.pages !== 'function' || typeof context.serviceWorkers !== 'function') throw new AppError('unsupported', 'Instagram ContextFactory无法安装/确认任务范围');
        if (context.pages().some(page => page.url() !== 'about:blank') || typeof context.serviceWorkers === 'function' && context.serviceWorkers().length) throw new AppError('unsupported', 'Instagram ContextFactory必须返回未导航/无活动worker的静默上下文');
      } else {
        try { browser = await launch({ headless: true, channel: 'chrome', timeout: check() }); }
        catch (error) {
          check();
          if (error instanceof errors.TimeoutError) throw new AppError('timeout', 'Instagram 浏览器启动超时');
          throw new AppError('unsupported', '无法启动 Instagram 匿名浏览器', { hint: '需要已安装的 Chrome（channel: chrome）；不会读取专用账号或其他平台 profile' });
        }
        check();
        context = await browser.newContext({ locale: 'en-US', viewport: { width: 1280, height: 900 }, serviceWorkers: 'block' });
      }
      check();
      if (typeof context.on === 'function') {
        if (typeof context.off !== 'function') throw new AppError('unsupported', 'Instagram 任务响应监听无法安全移除');
        rateListener = response => { if (instagramObservedRateLimit(response)) { observedRateLimit = true; stop(new AppError('rate_limited', 'Instagram 任务响应被限流（HTTP 429）')); } };
        context.on('response', rateListener);
      }
      const page = await context.newPage();
      ownedPage = page;
      check();
      session = new InstagramPageSession(page, deadline, deps.signal, policy, context);
      deps.borrowedContext?.ownRouteDrain(() => session!.drainRoutes());
      await session.initialize();
      check();
      return task(session);
    })();
    const value = await Promise.race([operation, cancelled]);
    check(); // A synchronous task can finish after the timer should have fired.
    operationSucceeded = true;
    return value;
  } finally {
    if (timer) clearTimeout(timer);
    deps.signal?.removeEventListener('abort', abort);
    session?.stop();
    try { if (browser || context || operation) {
      let cleanupTimer: NodeJS.Timeout | undefined;
      try {
        // Closing a browser does not prove the original task/finally or a pending
        // context stage has settled. Drain both under ONE cleanup allowance.
        const settled = operation ? operation.then(() => {}, () => {}) : Promise.resolve();
        const drain = (async () => { await close(); await settled; await session?.drainRoutes(); await close(); if (borrowedAbort) await borrowedAbort; })();
        await Promise.race([drain, new Promise<never>((_, reject) => { cleanupTimer = setTimeout(() => reject(new Error('cleanup-unconfirmed')), deps.closeTimeoutMs ?? 5_000); })]);
        session?.confirmClosed();
      } catch {
        deps.onUncertain?.();
        throw new AppError('internal', 'Instagram 浏览器或原始操作清理状态不确定；不报告成功');
      } finally { if (cleanupTimer) clearTimeout(cleanupTimer); }
      // A rejected SDK route operation is an error, but a settled failure plus
      // confirmed resource/task shutdown is not an unconfirmed owner.
      if (operationSucceeded && session?.routeFailureObserved()) throw new AppError('internal', 'Instagram 原始路由操作失败但已结束，资源关闭已确认');
    } } finally {
      if (rateListener && typeof context?.off === 'function') {
        try { context.off('response', rateListener); }
        catch { deps.onUncertain?.(); throw new AppError('internal', 'Instagram 任务响应监听清理未确认'); }
      }
    }
    if (observedRateLimit) throw new AppError('rate_limited', 'Instagram 任务响应被限流（HTTP 429）');
    if (operationSucceeded) check(); // Include cleanup and late cancellation in the original budget.
  }
}
