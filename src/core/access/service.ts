import {openManagedBrowser,type ManagedBrowser} from '../managed-browser.js';
import {withOpsTask,opsExecution,opsBudget,opsCleanup} from '../ops-audit.js';
import {dispatchOperation,checkSharedCooldown,publishCooldown} from '../admission.js';
import {classifyRisk} from '../risk-policy.js';
import {Deadline} from '../deadline.js';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { chromium, type Browser, type BrowserContext, type Page, type Request as BrowserRequest } from 'playwright';
import { config } from '../config.js';
import { BindingStore } from './bindings.js';
import { ACCESS_VERSION, AccessError, commandSchema, limitsSchema, checkLimits, normalizePolicy, originOf, type AccessCommand, type AccessLimits, type AccessPolicy, type AccessStep } from './contract.js';
import { RawStore, sanitize, sanitizeText, sanitizeEnvelope, type RawSource } from './raw.js';

type Capture = ReturnType<RawStore['put']>;
type NetworkRecord = { requestRef: string; executionId: string | null; pageRef?: string; url: string; method: string; resourceType: string; startedAt: string; status?: number; failure?: string; requestBody?: Capture; responseBody?: Capture; headers?: unknown; bodyState: string; redirectedFrom?: string };
type Execution = { original?:Promise<unknown>;deadline?:Deadline; id: string; started: number; limits: AccessLimits; operations: number; requests: number; retainedBytes: number; abort: AbortController; script: boolean; pending: Set<Promise<void>>; routingFailure?: AccessError };
type Session = { ref: string; policy: AccessPolicy; revision: number; generation: string; engine: 'http' | 'browser'; owner?:ManagedBrowser; closing?:Promise<void>; closed: boolean; browser?: Browser; context?: BrowserContext; pages: Map<string, Page>; records: NetworkRecord[]; bindingRef?: string; bindingRevision?: string; unlock?: () => Promise<void>; active?: Execution; busy: boolean; secrets: Set<string>; createdAt: string; scriptNetworkBlocked?: boolean };
export interface AccessServiceOptions { dataDir?: string; raw?: RawStore; launch?: typeof chromium.launch }
const observationLimits = ['Browser HTTP(S) uses no-redirect route.fetch/fulfill; browser automatic redirects stop with status/location for explicit caller continuation; TLS/client behavior can differ', 'Browser routing observes HTTP(S) requests only; service workers, media requests and downloads are disabled', 'WebSockets are blocked; browser-internal/DNS traffic and all transferred bytes are not bounded', 'Response capture is retained-data limited; browser response.body may buffer before truncation', 'No platform login, ordering, comment ownership, search completion or semantic read-only guarantee is inferred', 'Request/raw/page/session references are process-local; no implicit retry, refetch or native pagination'];

export class AccessService {
  readonly raw: RawStore;
  private readonly bindings: BindingStore;
  private readonly sessions = new Map<string, Session>();
  private readonly launch: typeof chromium.launch;
  private readonly dataDir:string;
  private readonly ownedLaunch:boolean;
  constructor(options: AccessServiceOptions = {}) {
    this.dataDir=options.dataDir??config.dataDir;this.ownedLaunch=!options.launch;
    this.raw = options.raw ?? new RawStore(); this.launch = options.launch ?? chromium.launch.bind(chromium);
    this.bindings = new BindingStore(path.join(options.dataDir ?? config.dataDir, 'access', 'bindings'));
  }
  capabilities() {
    return { accessContractVersion: ACCESS_VERSION, implementationVersion: '1.0.0', backends: [{ id: 'node-http', runtime: process.version, operations: ['request'], authentication: 'none' }, { id: 'playwright-chromium', operations: ['request', 'navigate', 'observe', 'click', 'fill', 'scroll', 'wait', 'script'], authentication: 'explicit-scoped-storage-binding', existingPlatformBridge: 'not-enabled' }],
      limits: { defaults: limitsSchema.parse({}), rawTtlMs: this.raw.ttlMs, maxSessions: 16, maxPagesPerSession: 16, networkRecordsPerSession: 2048, responseCapture: 'document/xhr/fetch text/json; other bodies metadata-only', hard: ['origin', 'operations', 'retainedBytes'], observed: ['routedRequests'], unsupported: ['readOnly', 'totalNetworkBytes', 'allBrowserTraffic'] },
      references: 'process-local; close/revoke invalidates; raw expires after ten minutes; no refetch', persistence: 'explicit binding.capture; data/access/bindings; credentials only, no content spool',
      guide: { uri: 'skill://omni-access/SKILL.md', delivery: 'resources/read and access_guide', skillsExtension: false, activation: 'host-dependent; resource read is not skill activation' }, limitations: observationLimits };
  }
  call(input:unknown,signal?:AbortSignal):Promise<Record<string,unknown>> {return withOpsTask({platform:'access',operation:typeof (input as any)?.operation==='string'?(input as any).operation:'validation',dataDir:this.dataDir,independent:true},()=>this.callOwned(input,signal));}
  private async callOwned(input: unknown, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const started = Date.now(); const executionId = 'exec.' + randomUUID();opsExecution(executionId);let command: AccessCommand | undefined;
    try {
      const parsed = commandSchema.safeParse(input);
      if (!parsed.success) throw new AccessError('invalid_argument', 'Invalid access command', { issues: parsed.error.issues.map(issue => ({ path: issue.path.join('.'), message: issue.message })) });
      command = parsed.data;
      if (signal?.aborted) throw new AccessError('cancelled', 'Cancelled before execution');
      let budget:Deadline|undefined;
      const execute=()=>this.dispatch(command!,executionId,signal,budget);
      const limits=command.operation==='execute'?limitsSchema.parse(command.limits??{}):undefined;
      budget=limits?new Deadline(limits.timeoutMs):undefined;if(limits)opsBudget(limits.timeoutMs);
      if(command.operation==='execute'){const selected=await this.session(command.sessionRef);for(const step of command.steps){const url='url' in step?step.url:'pageRef' in step?selected.pages.get(step.pageRef)?.url():undefined;if(url&&url!=='about:blank')await checkSharedCooldown(this.dataDir,'access',originOf(url));}}
      const result=limits?await dispatchOperation('access',command.operation,budget,signal,execute):await execute();
      return sanitizeEnvelope({ accessContractVersion: ACCESS_VERSION, executionId, startedAt: new Date(started).toISOString(), completedAt: new Date().toISOString(), operation: command.operation, ok: true, ...result, limitations: observationLimits }, this.allSecrets()) as Record<string, unknown>;
    } catch (error) {
      const access=error instanceof AccessError?error:(error as any)?.code==='timeout'?new AccessError(signal?.aborted?'cancelled':'timeout','Shared admission/execution budget exhausted'):(error as any)?.code==='rate_limited'?new AccessError('budget_exhausted','Shared cooldown prevents new network activity',{rateLimited:true,retryAfterMs:(error as any).retryAfterMs}):new AccessError('runtime_error','Execution backend failed');
      return sanitizeEnvelope({ accessContractVersion: ACCESS_VERSION, executionId, startedAt: new Date(started).toISOString(), completedAt: new Date().toISOString(), operation: command?.operation, sessionRef: command && 'sessionRef' in command ? command.sessionRef : undefined, ok: false, error: { code: access.code, message: access.message, stage: command?.operation ?? 'validation', ...access.facts }, limitations: observationLimits }, this.allSecrets()) as Record<string, unknown>;
    }
  }
  private *allSecrets() { for (const session of this.sessions.values()) yield* session.secrets; }
  private async session(ref: string) {
    const session = this.sessions.get(ref);
    if (!session || session.closed) throw new AccessError('reference_expired', 'Session reference is closed, expired or belongs to another process');
    if (session.bindingRef) {
      const descriptor = await this.bindings.descriptor(session.bindingRef);
      if (descriptor.revoked || descriptor.revision !== session.bindingRevision) { await this.close(session); throw new AccessError('binding_changed', 'Authorized state changed or was revoked'); }
    }
    return session;
  }
  private assertUrl(session: Session, url: string, network = false) {
    const origin = originOf(url);
    if (!(network ? session.policy.networkOrigins! : session.policy.origins).includes(origin)) throw new AccessError('scope_mismatch', 'Target is outside the current origin scope', { url });
    return origin;
  }
  private page(session: Session, ref: string) {
    const page = session.pages.get(ref);
    if (!page || page.isClosed()) throw new AccessError('reference_expired', 'Page reference is unavailable');
    if (page.url() !== 'about:blank') this.assertUrl(session, page.url());
    return page;
  }
  private pageRef(session: Session, page: Page) {
    for (const [ref, value] of session.pages) if (value === page) return ref;
    if (session.pages.size >= 16) throw new AccessError('budget_exhausted', 'Page limit reached');
    const ref = 'page.' + randomUUID(); session.pages.set(ref, page); return ref;
  }
  private receipt(session: Session, execution?: Execution) {
    return { task: session.policy.task, policyRevision: session.revision, sessionRef: session.ref, identity: session.bindingRef ? { mode: 'authorized-binding', bindingRef: session.bindingRef, authentication: 'unverified' } : { mode: 'anonymous' },
      effective: session.policy, limits: execution?.limits, hard: ['origin', 'operations', 'retainedBytes'], observed: ['routedRequests'], unsupported: ['readOnly', 'totalNetworkBytes', 'allBrowserTraffic'], scriptEnvironment: 'page JavaScript; no host bindings exposed; DOM/cookie/storage can be affected; business effects not inferred' };
  }
  private async dispatch(command: AccessCommand, executionId: string, signal?: AbortSignal,budget?:Deadline): Promise<Record<string, unknown>> {
    if (command.operation === 'binding.create') {
      const policy = normalizePolicy({ task: 'binding creation', origins: command.origins, actions: ['request'], scriptNetwork: 'blocked' });
      return this.bindings.create(policy.origins);
    }
    if (command.operation === 'session.open') return this.open(command,signal,budget);
    if (command.operation === 'binding.revoke') {
      for (const session of this.sessions.values()) if (session.bindingRef === command.bindingRef && !session.closed) await this.close(session);
      const limits = limitsSchema.parse(command.limits ?? {}); checkLimits(limits);
      const unlock = await this.bindings.lock(command.bindingRef, limits.timeoutMs);
      try { if (signal?.aborted) throw new AccessError('cancelled', 'Cancelled before binding revocation'); return await this.bindings.revoke(command.bindingRef); } finally { await unlock(); }
    }
    const session = await this.session(command.sessionRef);
    if (command.operation === 'session.close') { if (session.active) session.active.abort.abort(); await this.close(session); return { sessionRef: session.ref, closed: true }; }
    if (session.busy) throw new AccessError('unsupported', 'Another operation is active in this session; close or cancel it before changing policy');
    session.busy = true;
    try {
      switch (command.operation) {
        case 'session.status': return { sessionRef: session.ref, engine: session.engine, createdAt: session.createdAt, pages: [...session.pages.keys()], constraints: this.receipt(session), authentication: 'unverified', persisted: !!session.bindingRef };
        case 'session.policy': {
          const policy = normalizePolicy(command.policy);
          if (session.bindingRef) { const descriptor = await this.bindings.descriptor(session.bindingRef); if (policy.origins.some(origin => !descriptor.origins.includes(origin))) throw new AccessError('scope_mismatch', 'Binding scope cannot be expanded'); }
          if (signal?.aborted) throw new AccessError('cancelled', 'Cancelled before policy replacement');
          session.policy = policy; session.revision++;
          for (const [ref, page] of session.pages) if (page.url() !== 'about:blank' && !policy.origins.includes(originOf(page.url()))) { await page.close(); session.pages.delete(ref); }
          return { sessionRef: session.ref, constraints: this.receipt(session) };
        }
        case 'binding.capture': {
          if (!session.bindingRef || !session.context) throw new AccessError('unsupported', 'Capture requires an explicitly bound browser session');
          const storage = await session.context.storageState({ indexedDB: true });
          if (signal?.aborted) throw new AccessError('cancelled', 'Cancelled before credential capture');
          const result = await this.bindings.capture(session.bindingRef, storage, () => { if (signal?.aborted) throw new AccessError('cancelled', 'Cancelled before credential commit'); });
          await this.close(session); return { ...result, sessionClosed: true, hint: 'Open a new session explicitly; old execution references were invalidated' };
        }
        case 'raw.read': return { sessionRef: session.ref, ...this.raw.read(session.ref, session.generation, command.rawRef, session.policy.networkOrigins!, command.offset, command.length) };
        case 'raw.release': this.raw.release(session.ref, command.rawRef); return { sessionRef: session.ref, released: true };
        case 'network.list': {
          if (command.pageRef) this.page(session, command.pageRef);
          const records = session.records.filter(record => (!command.pageRef || record.pageRef === command.pageRef) && session.policy.networkOrigins!.includes(originOf(record.url)));
          return { sessionRef: session.ref, offset: command.offset, totalObserved: records.length, records: sanitize(records.slice(command.offset, command.offset + command.limit), session.secrets).value, remainingObserved: Math.max(0, records.length - command.offset - command.limit) };
        }
        case 'network.read': {
          const record = session.records.find(item => item.requestRef === command.requestRef);
          if (!record) throw new AccessError('reference_expired', 'Request reference is unavailable in this session');
          this.assertUrl(session, record.url, true); return { sessionRef: session.ref, record: sanitize(record, session.secrets).value };
        }
        case 'execute': return await this.execute(session,command.steps,limitsSchema.parse(command.limits??{}),executionId,signal,budget);
      }
    } finally { session.busy = false; }
  }
  private async open(command: Extract<AccessCommand, { operation: 'session.open' }>, signal?: AbortSignal,budget?:Deadline) {
    const policy = normalizePolicy(command.policy); const limits = limitsSchema.parse(command.limits ?? {}); checkLimits(limits);
    if ([...this.sessions.values()].filter(value => !value.closed).length >= 16) throw new AccessError('budget_exhausted', 'Session capacity reached');
    if (command.bindingRef && command.engine !== 'browser') throw new AccessError('unsupported', 'Authorized state requires a browser session; independent HTTP never borrows credentials');
    const session: Session = { ref: 'session.' + randomUUID(), policy, revision: 1, generation: randomUUID(), engine: command.engine, closed: false, pages: new Map(), records: [], busy: true, secrets: new Set(), createdAt: new Date().toISOString() };
    this.sessions.set(session.ref, session);
    const started = Date.now();
    let stoppedCode: 'timeout' | 'cancelled' | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let cancel: (() => void) | undefined;
    const check = () => {
      if (signal?.aborted) stoppedCode = 'cancelled';try{budget?.remaining();}catch{stoppedCode='timeout';}
      if (!stoppedCode && Date.now() - started >= limits.timeoutMs) stoppedCode = 'timeout';
      if (stoppedCode) throw new AccessError(stoppedCode, 'Session open stopped; partial resources are being closed');
    };
    const stopped = new Promise<never>((_resolve, reject) => {
      const stop = (code: 'timeout' | 'cancelled') => { stoppedCode = code; reject(new AccessError(code, 'Session open stopped')); };
      timer = setTimeout(() => stop('timeout'), Math.min(limits.timeoutMs,budget?.remaining()??limits.timeoutMs));
      cancel = () => stop('cancelled'); signal?.addEventListener('abort', cancel, { once: true });
      if (signal?.aborted) cancel();
    });
    const work = (async () => {
      let storage: Awaited<ReturnType<BindingStore['restore']>> | undefined;
      if (command.bindingRef) {
        session.unlock = await this.bindings.lock(command.bindingRef, limits.timeoutMs); session.bindingRef = command.bindingRef;
        check();
        storage = await this.bindings.restore(command.bindingRef, policy.origins); session.bindingRevision = storage.descriptor.revision;
      }
      check();
      if (command.engine === 'browser') {
        const remaining = Math.min(limits.timeoutMs - (Date.now() - started),budget?.remaining()??Infinity);
        if (remaining <= 0) throw new AccessError('timeout', 'Session open budget exhausted while waiting for lock');
        if(this.ownedLaunch){session.owner=await openManagedBrowser(undefined,{headless:!command.headed,timeout:remaining},{acceptDownloads:false,serviceWorkers:'block',...(storage?.storage?{storageState:storage.storage}:{})});session.browser=session.owner.browser;session.context=session.owner.context;}
        else{session.browser=await this.launch({headless:!command.headed,timeout:remaining});check();session.context=await session.browser.newContext({acceptDownloads:false,serviceWorkers:'block',...(storage?.storage?{storageState:storage.storage}:{})});}
        check(); await this.wire(session); check(); await this.refreshSecrets(session); check();
      }
      session.busy = false;
      return { sessionRef: session.ref, engine: session.engine, authentication: 'unverified', storageRestored: !!storage?.storage, constraints: this.receipt(session) };
    })();
    try { return await Promise.race([work, stopped]); }
    catch (error) { stoppedCode ??= error instanceof AccessError && error.code === 'cancelled' ? 'cancelled' : 'timeout'; await work.catch(() => undefined); await this.close(session).catch(()=>{}); throw error; }
    finally { if (timer) clearTimeout(timer); if (cancel) signal?.removeEventListener('abort', cancel); }
  }
  private async refreshSecrets(session: Session) {
    if (!session.context) return;
    for (const cookie of await session.context.cookies()) if (cookie.value) session.secrets.add(cookie.value);
    const state = await session.context.storageState();
    for (const origin of state.origins) for (const item of origin.localStorage) if (/token|secret|csrf|auth|password|credential|api.?key/i.test(item.name) && item.value) session.secrets.add(item.value);
  }
  private retain(session: Session, execution: Execution, input: Buffer | string | unknown, source: RawSource, contentType: string, complete = true): Capture {
    const binary = Buffer.isBuffer(input) && !/json|text|javascript|xml|html|svg/.test(contentType);
    let bytes: Buffer; let redactions: string[];
    if (binary) {
      bytes = Buffer.from(input as Buffer); redactions = [];
      for (const secret of session.secrets) {
        const needle = Buffer.from(secret); if (!needle.length) continue;
        const pieces: Buffer[] = []; let offset = 0; let index: number;
        while ((index = bytes.indexOf(needle, offset)) !== -1) { pieces.push(bytes.subarray(offset, index), Buffer.from('[REDACTED]')); offset = index + needle.length; }
        if (offset) { pieces.push(bytes.subarray(offset)); bytes = Buffer.concat(pieces); redactions.push('known-credential-bytes'); }
      }
      const remaining = Math.max(0, execution.limits.maxRawBytes - execution.retainedBytes);
      if (bytes.length > remaining) { bytes = bytes.subarray(0, remaining); complete = false; }
      execution.retainedBytes += bytes.length;
      return this.raw.put(session.ref, session.generation, bytes, source, contentType, complete, redactions);
    }
    const originalEncoding = /charset\s*=\s*["']?([^;\s"']+)/i.exec(contentType)?.[1] ?? 'utf-8';
    let value: unknown = input;
    if (Buffer.isBuffer(input)) {
      try { const decoder = new TextDecoder(originalEncoding, { fatal: true, ignoreBOM: true }); value = decoder.decode(input, { stream: !complete }); }
      catch { throw new AccessError('unsupported', 'Text encoding is unsupported or malformed; no lossy raw reference was published', { contentType, originalEncoding }); }
    }
    const safe = typeof value === 'string' ? sanitizeText(value, session.secrets) : sanitize(value, session.secrets); redactions = safe.redactions;
    bytes = Buffer.from(typeof safe.value === 'string' ? safe.value : JSON.stringify(safe.value) ?? 'null', 'utf8');
    const remaining = Math.max(0, execution.limits.maxRawBytes - execution.retainedBytes);
    if (bytes.length > remaining) { bytes = bytes.subarray(0, remaining); complete = false; }
    execution.retainedBytes += bytes.length;
    return this.raw.put(session.ref, session.generation, bytes, source, contentType, complete, redactions, { originalEncoding, textEncoding: 'utf-8', transformations: !/^utf-?8$/i.test(originalEncoding) ? ['charset-transcoded-to-utf8'] : [] });
  }
  private source(execution: Execution, url: string, kind: string, extras: Partial<RawSource> = {}): RawSource { return { executionId: execution.id, url, kind, capturedAt: new Date().toISOString(), ...extras }; }
  private async close(session: Session) {
    if(session.closing)return session.closing;if(session.closed)return;
    session.closing=(async()=>{let uncertain=false,timer:NodeJS.Timeout|undefined;const deadline=new Deadline(10000);
      const original=(async()=>{session.closed=true;session.active?.abort.abort();this.raw.releaseOwner(session.ref);
        if(session.owner)await session.owner.close();else if(session.browser){let contextFailed=false;try{await session.context?.close?.();}catch{contextFailed=true;}await session.browser.close();if(contextFailed)throw Error('context close rejected');}
        await session.active?.original?.catch(()=>{});if(uncertain)throw Error('late original settlement');
        if(session.unlock){await session.unlock();session.unlock=undefined;}session.pages.clear();session.records=[];
      })();void original.catch(()=>{});
      try{await Promise.race([original,new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(Error('resource close deadline')),deadline.remaining());})]);opsCleanup('confirmed');}
      catch{uncertain=true;opsCleanup('uncertain');throw new AccessError('runtime_error','Original task/context/process close unconfirmed; binding lock retained',{cleanup:'uncertain'});}
      finally{if(timer)clearTimeout(timer);}
    })();return session.closing;
  }
  async closeAll() { await Promise.all([...this.sessions.values()].map(session => this.close(session))); }

  // Browser instrumentation and execution are below; no platform rules are used.
  private async wire(session: Session) {
    const context = session.context!; const requestRecords = new WeakMap<BrowserRequest, NetworkRecord>();
    context.on('page', page => { try { this.pageRef(session, page); } catch { void page.close(); } page.on('dialog', dialog => void dialog.dismiss()); page.on('download', download => void download.cancel()); });
    context.on('request', request => {
      const execution = session.active; let pageRef: string | undefined;
      try { pageRef = this.pageRef(session, request.frame().page()); } catch { /* worker request */ }
      const record: NetworkRecord = { requestRef: 'request.' + randomUUID(), executionId: execution?.id ?? null, ...(pageRef ? { pageRef } : {}), url: request.url(), method: request.method(), resourceType: request.resourceType(), startedAt: new Date().toISOString(), bodyState: 'pending' };
      const previous = request.redirectedFrom(); if (previous) record.redirectedFrom = requestRecords.get(previous)?.requestRef;
      requestRecords.set(request, record);
      if (session.records.length < 2048) session.records.push(record);
      if (execution && request.postData() !== null) { try { record.requestBody = this.retain(session, execution, request.postData()!, this.source(execution, request.url(), 'browser-request-body', { pageRef, requestRef: record.requestRef }), request.headers()['content-type'] ?? 'text/plain'); } catch { record.bodyState = 'request-body-unavailable'; } }
    });
    context.on('requestfailed', request => { const record = requestRecords.get(request); if (record) { record.failure ??= request.failure()?.errorText ?? 'request failed'; if (record.bodyState !== 'blocked') record.bodyState = 'unavailable'; } });
    context.on('response', response => {
      const record = requestRecords.get(response.request()); const execution = session.active;
      if (!record) return;
      record.status = response.status(); record.headers = sanitize(response.headers(), session.secrets).value;
      if (!execution || record.executionId !== execution.id || !['document', 'xhr', 'fetch'].includes(record.resourceType)) { record.bodyState = 'not-captured'; return; }
      const capture = (async () => {
        try {
          const type = response.headers()['content-type'] ?? 'application/octet-stream';
          if (!/json|text|javascript|xml|html/.test(type) || /event-stream/.test(type)) { record.bodyState = 'unsupported-type-or-stream'; return; }
          await response.finished();
          if (execution.abort.signal.aborted || session.closed) { record.bodyState = 'cancelled'; return; }
          await this.refreshSecrets(session);
          record.responseBody = this.retain(session, execution, await response.body(), this.source(execution, response.url(), 'browser-response-body', { pageRef: record.pageRef, requestRef: record.requestRef }), type);
          record.bodyState = record.responseBody.complete ? 'captured' : 'partial-budget';
        } catch { record.bodyState = 'unavailable'; }
      })();
      execution.pending.add(capture); void capture.finally(() => execution.pending.delete(capture));
    });
    await context.route('**/*', async route => {
      const execution = session.active; const request = route.request();
      try {
        if (!execution || execution.abort.signal.aborted || session.closed) return await route.abort('blockedbyclient');
        if (request.resourceType() === 'media') throw new AccessError('unsupported', 'Media transfer is disabled; video downloading belongs to F11');
        this.assertUrl(session, request.url(), true);
        if (request.isNavigationRequest()) this.assertUrl(session, request.url());
        if (session.scriptNetworkBlocked && session.policy.scriptNetwork === 'blocked') throw new AccessError('scope_mismatch', 'Script network is blocked until an explicit scoped-network policy change');
        if (++execution.requests > execution.limits.maxRequests || session.records.length >= 2048) throw new AccessError('budget_exhausted', 'Routed request budget exhausted');
        const headers = { ...request.headers() };
        if (!session.policy.origins.includes(originOf(request.url()))) {
          // Chromium does not permit overriding Cookie with route.continue. Fail closed
          // when a cross-scope request would carry cookies or known authentication.
          const credentials = await context.cookies(request.url());
          const payload = request.url() + (request.postData() ?? '') + JSON.stringify(headers);
          if (credentials.length || Object.keys(headers).some(key => /cookie|authorization|csrf|token|api.?key/i.test(key)) || [...session.secrets].some(secret => secret && payload.includes(secret))) {
            throw new AccessError('scope_mismatch', 'Credential-bearing request to network-only origin blocked');
          }
        }
        // route.continue only intercepts the first redirect hop. Fetch without
        // following redirects, and stop redirects before Chromium can propagate
        // credentials to an unchecked destination. Caller may navigate explicitly.
        await checkSharedCooldown(this.dataDir,'access',originOf(request.url()));
        const response = await route.fetch({ headers, maxRedirects: 0, maxRetries: 0, timeout: this.remaining(execution) });
        await this.observe429(request.url(),response.status(),response.headers());
        if ([301, 302, 303, 307, 308].includes(response.status()) && response.headers().location) {
          const location = new URL(response.headers().location!, request.url()).href;
          const record = requestRecords.get(request);
          if (record) { record.status = response.status(); record.headers = sanitize(response.headers(), session.secrets).value; }
          await response.dispose();
          const inScope = session.policy.origins.includes(originOf(location));
          throw new AccessError(inScope ? 'unsupported' : 'scope_mismatch', 'Browser automatic redirect stopped before following; explicitly choose the next URL', { redirect: { url: request.url(), status: record?.status, location } });
        }
        try { await route.fulfill({ response }); } finally { await response.dispose(); }
      } catch (error) {
        if (execution && error instanceof AccessError) execution.routingFailure = error;
        const record = requestRecords.get(request); if (record) { record.failure = error instanceof AccessError ? error.code : 'routing-failed'; record.bodyState = 'blocked'; }
        await route.abort('blockedbyclient').catch(() => undefined);
      }
    });
    await context.routeWebSocket(/.*/, socket => socket.close());
  }
  private async observe429(url:string,status:number,headers:Record<string,string>){if(status!==429)return;const wait=classifyRisk({platform:'youtube',httpStatus:429,observedAt:new Date().toISOString(),...headers['retry-after']?{retryAfter:{value:headers['retry-after'],source:'http-retry-after',unit:/^\d+$/.test(headers['retry-after'].trim())?'seconds':'http-date'}}:{}} as any).wait;await publishCooldown(this.dataDir,'access',wait,{quotaScope:'entry-family',family:originOf(url)});}
  private async execute(session: Session, steps: AccessStep[], limits: AccessLimits, id: string, signal?: AbortSignal,budget?:Deadline): Promise<Record<string, unknown>> {
    checkLimits(limits);
    // Preflight the complete explicit sequence before the first side effect.
    for (const step of steps) {
      if (!session.policy.actions.includes(step.action)) throw new AccessError('scope_mismatch', 'Action is excluded by the current policy', { action: step.action });
      if ('url' in step) this.assertUrl(session, step.url);
      if (step.action !== 'request' && !session.context) throw new AccessError('unsupported', 'Page operations require a browser session');
      if (step.action === 'request' && step.context !== 'http' && !session.context) throw new AccessError('unsupported', 'Selected request context requires a browser session');
      if (step.action === 'request' && step.headers && Object.keys(step.headers).some(key => /cookie|authorization|csrf|token|api.?key/i.test(key))) throw new AccessError('invalid_argument', 'Authentication headers must be managed through a binding, never supplied in tool arguments');
    }
    const execution: Execution = { deadline:budget,id, started: Date.now(), limits, operations: 0, requests: 0, retainedBytes: 0, abort: new AbortController(), script: false, pending: new Set() };
    session.active = execution;
    const results: unknown[] = []; let timer: ReturnType<typeof setTimeout> | undefined;
    let cancel: (() => void) | undefined;
    const stopped = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => { execution.abort.abort(); reject(new AccessError('timeout', 'Shared execution time budget exhausted')); }, Math.min(limits.timeoutMs,budget?.remaining()??limits.timeoutMs));
      cancel = () => { execution.abort.abort(); reject(new AccessError('cancelled', 'Execution was cancelled')); };
      signal?.addEventListener('abort', cancel, { once: true }); if (signal?.aborted) cancel();
    });
    const work = async () => {
      for (const step of steps) {
        if (execution.abort.signal.aborted || session.closed) throw new AccessError('cancelled', 'Execution stopped');
        if (++execution.operations > limits.maxOperations) throw new AccessError('budget_exhausted', 'Shared operation budget exhausted');
        results.push(await this.step(session, execution, step));
        await this.refreshSecrets(session);
      }
      while (execution.pending.size) await Promise.all([...execution.pending]);
      return { sessionRef: session.ref, engine: session.engine, results, ...(execution.routingFailure ? { networkStop: { code: execution.routingFailure.code, message: execution.routingFailure.message, ...execution.routingFailure.facts } } : {}), stats: { operations: execution.operations, routedOrExplicitRequests: execution.requests, retainedBytes: execution.retainedBytes, elapsedMs: Date.now() - execution.started }, constraints: this.receipt(session, execution) };
    };
    const original=work();execution.original=original;void original.catch(()=>{});
    try { return await Promise.race([original, stopped]); }
    catch (error) {
      const access = error instanceof AccessError ? error : execution.routingFailure ?? new AccessError(execution.abort.signal.aborted ? 'cancelled' : /net::|Failed to fetch|ECONN|ENOTFOUND/i.test(String(error)) ? 'network_error' : /Timeout/i.test(String(error)) ? 'timeout' : 'runtime_error', 'Step failed', { cause: String(error).slice(0, 1000) });
      execution.abort.abort();
      let closeConfirmed = false;
      try { await this.close(session); closeConfirmed = true; } catch { /* retained lock is required if closing is uncertain */ }
      throw new AccessError(access.code, access.message, { ...access.facts, completedSteps: results, uncertain: true, closeConfirmed, constraints: this.receipt(session, execution), stats: { operations: execution.operations, requests: execution.requests, retainedBytes: execution.retainedBytes } });
    } finally { if (timer) clearTimeout(timer); if (cancel) signal?.removeEventListener('abort', cancel); session.active = undefined; }
  }
  private remaining(execution: Execution) {
    let ms:number;try{ms=Math.min(execution.limits.timeoutMs-(Date.now()-execution.started),execution.deadline?.remaining()??Infinity);}catch{throw new AccessError('timeout','Shared execution budget exhausted');}
    if (ms <= 0 || execution.abort.signal.aborted) throw new AccessError('timeout', 'Shared execution budget exhausted');
    return ms;
  }
  private async step(session: Session, execution: Execution, step: AccessStep): Promise<unknown> {
    if (step.action === 'request') return this.request(session, execution, step);
    if (step.action === 'navigate') {
      const page = step.pageRef ? this.page(session, step.pageRef) : await session.context!.newPage(); const pageRef = this.pageRef(session, page);
      await checkSharedCooldown(this.dataDir,'access',originOf(step.url));
      const response = await page.goto(step.url, { waitUntil: 'domcontentloaded', timeout: this.remaining(execution) });
      this.assertUrl(session, page.url());
      return { action: step.action, pageRef, requestedUrl: step.url, finalUrl: page.url(), status: response?.status() ?? null, observedAt: new Date().toISOString() };
    }
    const page = this.page(session, step.pageRef); const url = page.url();
    switch (step.action) {
      case 'observe': {
        const value = step.format === 'dom' ? await page.content() : await page.locator('body').ariaSnapshot({ timeout: this.remaining(execution) });
        await this.refreshSecrets(session);
        return { action: step.action, pageRef: step.pageRef, finalUrl: page.url(), raw: this.retain(session, execution, value, this.source(execution, url, step.format, { pageRef: step.pageRef }), 'text/plain; charset=utf-8') };
      }
      case 'click': await page.locator(step.selector).click({ timeout: this.remaining(execution) }); break;
      case 'fill': await page.locator(step.selector).fill(step.value, { timeout: this.remaining(execution) }); break;
      case 'scroll': await page.mouse.wheel(step.x, step.y); break;
      case 'wait': if (step.selector) await page.locator(step.selector).waitFor({ timeout: this.remaining(execution) }); else if (step.ms !== undefined) await page.waitForTimeout(Math.min(step.ms, this.remaining(execution))); else throw new AccessError('invalid_argument', 'wait requires selector or ms'); break;
      case 'script': {
        execution.script = true;
        if (session.policy.scriptNetwork === 'blocked') session.scriptNetworkBlocked = true;
        try {
          const value = await page.evaluate(step.expression);
          await this.refreshSecrets(session);
          const serialized = JSON.stringify(value) ?? 'null';
          if (Buffer.byteLength(serialized) > execution.limits.maxOutputBytes) throw new AccessError('budget_exhausted', 'Script output exceeds the declared output budget');
          return { action: step.action, pageRef: step.pageRef, finalUrl: page.url(), raw: this.retain(session, execution, serialized, this.source(execution, url, 'page-script', { pageRef: step.pageRef }), 'application/json'), constraints: this.receipt(session, execution) };
        } finally { execution.script = false; }
      }
    }
    if (page.url() !== 'about:blank') this.assertUrl(session, page.url());
    return { action: step.action, pageRef: step.pageRef, finalUrl: page.url(), observedAt: new Date().toISOString() };
  }
  private async request(session: Session, execution: Execution, step: Extract<AccessStep, { action: 'request' }>) {
    await checkSharedCooldown(this.dataDir,'access',originOf(step.url));
    let url = step.url; let method = step.method; let body = step.body; const redirects: Array<{ url: string; status: number; location: string }> = [];
    const requestRef = 'request.' + randomUUID();
    const record: NetworkRecord = { requestRef, executionId: execution.id, url, method, resourceType: step.context + '-request', startedAt: new Date().toISOString(), bodyState: 'pending' };
    if (session.records.length >= 2048) throw new AccessError('budget_exhausted', 'Network record capacity exhausted');
    session.records.push(record);
    if (body !== undefined) record.requestBody = this.retain(session, execution, body, this.source(execution, url, 'request-body', { requestRef }), step.headers?.['content-type'] ?? 'text/plain');
    if (step.context === 'page') {
      if (!step.pageRef) throw new AccessError('invalid_argument', 'Page request requires pageRef');
      const page = this.page(session, step.pageRef); record.pageRef = step.pageRef;
      const result = await page.evaluate(async args => {
        const response = await fetch(args.url, { method: args.method, headers: args.headers, body: args.body, redirect: 'error' });
        const headers: Record<string, string> = {}; response.headers.forEach((value, key) => { headers[key] = value; });
        return { url: response.url, status: response.status, headers, body: await response.text() };
      }, { url, method, headers: step.headers, body });
      await this.refreshSecrets(session); record.status = result.status; record.headers = sanitize(result.headers, session.secrets).value;
      record.responseBody = this.retain(session, execution, result.body, this.source(execution, result.url, 'page-fetch', { requestRef, pageRef: step.pageRef }), result.headers['content-type'] ?? 'text/plain'); record.bodyState = record.responseBody.complete ? 'captured' : 'partial-budget';
      return { action: 'request', context: step.context, requestRef, finalUrl: result.url, status: result.status, headers: record.headers, raw: record.responseBody, redirects };
    }
    for (let count = 0; count <= 10; count++) {
      this.assertUrl(session, url);
      if (++execution.requests > execution.limits.maxRequests) throw new AccessError('budget_exhausted', 'Explicit request budget exhausted');
      let status: number; let headers: Record<string, string>; let bytes: Buffer; let complete = true;
      if (step.context === 'session') {
        const response = await session.context!.request.fetch(url, { method, headers: step.headers, data: body, maxRedirects: 0, maxRetries: 0, timeout: this.remaining(execution), failOnStatusCode: false });
        status = response.status(); headers = response.headers();
        if ([301, 302, 303, 307, 308].includes(status) && headers.location) bytes = Buffer.alloc(0);
        else bytes = await response.body();
        await response.dispose(); await this.refreshSecrets(session);
      } else {
        let response: Response;
        try { response = await fetch(url, { method, headers: step.headers, body, redirect: 'manual', signal: execution.abort.signal }); }
        catch (error) { throw new AccessError(execution.abort.signal.aborted ? 'timeout' : 'network_error', 'HTTP request failed', { url, cause: String(error).slice(0, 700) }); }
        status = response.status; headers = {}; response.headers.forEach((value, key) => { headers[key] = value; });
        if ([301, 302, 303, 307, 308].includes(status) && headers.location) { await response.body?.cancel(); bytes = Buffer.alloc(0); }
        else {
          const chunks: Buffer[] = []; let size = 0; const remaining = Math.max(0, execution.limits.maxRawBytes - execution.retainedBytes); const reader = response.body?.getReader();
          if (reader) try { for (;;) { const next = await reader.read(); if (next.done) break; const chunk = Buffer.from(next.value); if (size + chunk.length > remaining) { chunks.push(chunk.subarray(0, Math.max(0, remaining - size))); complete = false; await reader.cancel(); break; } chunks.push(chunk); size += chunk.length; } } finally { reader.releaseLock(); }
          bytes = Buffer.concat(chunks);
        }
      }
      if (headers['set-cookie']) for (const match of headers['set-cookie'].matchAll(/(?:^|,\s*)([^=;,\s]+)=([^;,]*)/g)) if (match[2]) session.secrets.add(match[2]);
      await this.observe429(url,status,headers);
      record.status = status; record.headers = sanitize(headers, session.secrets).value;
      if ([301, 302, 303, 307, 308].includes(status) && headers.location) {
        const next = new URL(headers.location, url).href; redirects.push({ url, status, location: next });
        this.assertUrl(session, next);
        if (originOf(next) !== originOf(url) && session.bindingRef) throw new AccessError('scope_mismatch', 'Authenticated cross-origin redirect stopped; issue an explicit request to the new origin', { redirects });
        if (status === 303 || ([301, 302].includes(status) && method === 'POST')) { method = 'GET'; body = undefined; }
        url = next; continue;
      }
      record.responseBody = this.retain(session, execution, bytes, this.source(execution, url, step.context + '-response', { requestRef }), headers['content-type'] ?? 'text/plain', complete);
      record.bodyState = record.responseBody.complete ? 'captured' : 'partial-budget';
      return { action: 'request', context: step.context, requestRef, requestedUrl: step.url, finalUrl: url, status, headers: record.headers, redirects, raw: record.responseBody };
    }
    throw new AccessError('budget_exhausted', 'Redirect limit exhausted', { redirects });
  }
}

export const accessService = new AccessService();
