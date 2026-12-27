import {opsIdentity} from '../../core/ops-audit.js';
import {dispatchOperation} from '../../core/admission.js';
import {loginSignal} from '../../core/login-control.js';
/** F07A content adapter. Anonymous note/media/home paths remain isolated.
 * Dedicated default authentication is F03-managed: explicit headless adoption
 * of an already human-authorized profile, independent platform verification,
 * generation publication/restoration and local revocation. Native search/comment
 * wiring is staged separately after restricted live method evidence. */
import { createHash } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import path from 'node:path';
import type { ContentAdapter, AdapterSearchOptions, AdapterListOptions, AdapterCommentOptions, AdapterPage } from '../contract.js';
import type { ContentRef, DetailV2, MediaV2, ListV2, SearchV2, CommentsV2, SourceV2 } from '../../core/contract-v2.js';
import type { CallOptions } from '../../core/types.js';
import { AppError } from '../../core/errors.js';
import { Deadline } from '../../core/deadline.js';
import { browserProfileDir, presets } from '../../core/config.js';
import { withSessionLease, sessionLeaseDeadline, leaseOperation, type SessionLease } from '../../core/session.js';
import { assertOperationSupported, createPlatformRuntime, type GuardedOperation, type PlatformRuntime } from '../runtime.js';
import { strategyAccountBindingStatus, revokeStrategyAccount } from '../../core/session.js';
import { recordAccountObservation } from '../../core/accounts.js';
import { createXhsAuthenticationStrategy, probeXhsLogin } from './authentication.js';
import { createXhsBrowserDriver, type XhsBrowserSession } from './browser.js';
import { xhsCapabilities } from './capabilities.js';
import { xhsNoteUrl, normalizeXhsRef, classifyXhsInput } from './refs.js';
import { readXhsNativeBatch, type XhsNativeRequest, type XhsNativeBatch } from './native.js';
import { parseXhsSearch, parseXhsComments, normalizeXhsParent } from './pages.js';
import { xhsLocators, xhsLocatorUrl, type XhsLocatorStore, type XhsAccessLocator } from './access.js';
import { xhsThreads, type XhsThreadStore } from './threads.js';
import { observeXhsOperation, closeXhsPage, waitXhsPageClose, type XhsBusinessObserver, type XhsBusinessObservation } from './owned.js';
import { parseNoteDetail, parseFeedPage, type XhsLimitation } from './content.js';
import { acquireNoteState, acquireFeedState, noteTargetFromInput, withXhsBrowser, publicPageUrl, installXhsSsrReadBoundary } from './acquire.js';

const PLATFORM = 'xiaohongshu';
const baseRoots = () => ({ [PLATFORM]: browserProfileDir(PLATFORM, 'default') });
const accountRoots = () => ({ [PLATFORM]: browserProfileDir(PLATFORM) });
/**
 * Explicit anonymous namespace for never-published accounts only. Managed or
 * revoked generations never downgrade into this namespace.
 */
const ANONYMOUS_BINDING = createHash('sha256').update('authentication-binding-v1:' + PLATFORM + ':anonymous-browser').digest('hex');

function timeout(options: CallOptions = {}): number {
  if (options.timeoutMs !== undefined) {
    if (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0) throw new AppError('invalid_argument', 'timeoutMs 必须为有限正数');
    return options.timeoutMs;
  }
  if (options.preset !== undefined && !Object.hasOwn(presets.timeoutMs, options.preset)) throw new AppError('invalid_argument', '未知时间预算 preset');
  return presets.timeoutMs[options.preset ?? 'patient'];
}
function budget(lease: SessionLease, options: CallOptions = {}, provided?: Deadline): Deadline {
  return sessionLeaseDeadline(lease, PLATFORM) ?? provided ?? new Deadline(timeout(options));
}
function limitationText(limitations: readonly XhsLimitation[]): string[] {
  return limitations.map(item => item.code + '@' + item.path + (item.count !== undefined ? '#' + item.count : ''));
}
function unsupported(operation: string, detail: string): AppError {
  return new AppError('unsupported', '小红书' + operation + detail);
}
function referenceInput(ref: ContentRef): string {
  if (!ref || typeof ref !== 'object' || Array.isArray(ref)) throw new AppError('invalid_argument', '需要小红书内容引用');
  if (ref.platform !== PLATFORM) throw new AppError('invalid_argument', '内容引用平台必须是 xiaohongshu');
  if (typeof ref.id !== 'string' || !ref.id.trim()) throw new AppError('invalid_argument', '小红书内容 ID 不能为空');
  return ref.id.trim();
}
function source(acquired: { pageUrl: string; collectedAt: string; loginForm: boolean }, tab: string, limitations: string[]): SourceV2 {
  return {
    method: 'page_state',
    pageUrl: publicPageUrl(acquired.pageUrl),
    tab,
    collectedAt: acquired.collectedAt,
    limitations: [...limitations, ...(acquired.loginForm ? ['login_prompt_observed'] : [])],
  };
}

async function detailWithLease(ref: ContentRef, options: CallOptions, lease: SessionLease, navigationTarget = noteTargetFromInput(referenceInput(ref))): Promise<DetailV2> {
  const deadline = budget(lease, options);
  const acquired = await withXhsBrowser(page => acquireNoteState(page, navigationTarget, { deadline }), { deadline, signal: options.signal, lease });
  return detailResult(acquired, 'anonymous');
}
function detailResult(acquired: Awaited<ReturnType<typeof acquireNoteState>>, identity: string): DetailV2 {
  const parsed = parseNoteDetail(acquired.state, acquired.noteId);
  if (parsed.kind === 'error') throw new AppError(parsed.error.code, parsed.error.message);
  if (parsed.kind === 'unknown') throw new AppError('parse_failed', '已取得页面状态但无法映射请求的笔记', { hint: '保留的观察事实: ' + limitationText(parsed.limitations).join(', ') });
  const item = { ...parsed.content, url: xhsNoteUrl(parsed.content.ref) };
  return {
    contractVersion: 2,
    operation: 'detail',
    item,
    source: source(acquired, 'note page state', limitationText(parsed.limitations)),
    raw: {
      note: parsed.content.raw,
      acquisition: { pageUrl: publicPageUrl(acquired.pageUrl), collectedAt: acquired.collectedAt, loginForm: acquired.loginForm, identity },
      limitations: parsed.limitations,
    },
  };
}

function mediaResult(detail: DetailV2): MediaV2 {
  const attachments = detail.item.attachments ?? [];
  if (attachments.length === 0) throw new AppError('unsupported', '该笔记的页面状态没有可返回的图片或视频候选；详情仍可独立读取');
  return {
    contractVersion: 2,
    operation: 'resolve_media',
    ref: detail.item.ref,
    attachments,
    source: detail.source,
    raw: {
      ...(detail.raw && typeof detail.raw === 'object' ? detail.raw as Record<string, unknown> : {}),
      mediaAttachmentOrder: attachments.map((attachment, index) => ({ index, type: attachment.type, ...(attachment.ref !== undefined ? { ref: attachment.ref } : {}) })),
      selection: 'none; every observed image and video stream candidate is returned in its native order, no stream is chosen',
    },
  };
}

export function validateXhsList(options: AdapterListOptions): void {
  if (!options || options.surface !== 'home/recommend') throw new AppError('unsupported', '小红书列表当前只交付 home/recommend（匿名首页推荐）');
  if (options.parameters !== undefined && (options.parameters === null || typeof options.parameters !== 'object' || Array.isArray(options.parameters) || Object.keys(options.parameters).length > 0)) {
    throw new AppError('unsupported', 'home/recommend 不接受额外栏目参数');
  }
  timeout(options);
}

async function listBatchWithLease(options: AdapterListOptions, lease: SessionLease, provided?: Deadline): Promise<AdapterPage<ListV2>> {
  validateXhsList(options);
  const deadline = budget(lease, options, provided);
  if (options.cursor !== undefined) throw new AppError('unsupported', '小红书首页推荐原生跨批未验证；已观察批次的余项由核心按快照交付');
  const acquired = await withXhsBrowser(page => acquireFeedState(page, { deadline }), { deadline, signal: options.signal, lease });
  const feed = acquired.feed as {feeds?: Array<{id?: unknown; xsecToken?: unknown}>};
  const locators: XhsAccessLocator[] = (feed.feeds ?? []).filter(x => typeof x.id === 'string' && /^[0-9a-f]{24}$/.test(x.id) && typeof x.xsecToken === 'string' && x.xsecToken.length > 0).map(x => ({id: x.id as string, token: x.xsecToken as string, source: 'pc_feed', origin: 'https://www.rednote.com'}));
  if(locators.length)await xhsLocators.remember(lease, {kind: 'anonymous', binding: ANONYMOUS_BINDING}, locators, deadline);
  const parsed = parseFeedPage(acquired.feed, options.surface);
  if (parsed.kind === 'unknown') throw new AppError('parse_failed', '已取得首页页面状态但没有 feed.feeds', { hint: '观察事实: ' + limitationText(parsed.limitations).join(', ') });
  if (parsed.kind === 'error') throw new AppError(parsed.error.code, parsed.error.message);
  return {
    contractVersion: 2,
    operation: 'list',
    surface: options.surface,
    positions: parsed.page.positions,
    source: source(acquired, 'home/recommend', [...limitationText(parsed.page.limitations), 'first_ssr_batch_only', 'native_continuation_unverified']),
    hasMore: null,
    raw: {
      batch: parsed.page.metadata,
      positions: parsed.page.positions.map((position, index) => position.kind === 'content'
        ? { index, kind: 'content', ref: position.item.ref, raw: position.item.raw }
        : { index, kind: position.kind, raw: position.raw }),
      limitations: parsed.page.limitations,
    },
  };
}

export function validateXhsSearch(options:AdapterSearchOptions):void {
  if(!options||typeof options.keyword!=='string'||!options.keyword.trim()||options.keyword.length>4096)throw new AppError('invalid_argument','小红书搜索需要非空关键词（最多4096字符）');
  if(options.paginationMode!=='cursor'||options.page!==undefined)throw new AppError('unsupported','小红书搜索需要内容v2与显式cursor单批模式，不接受page');
  if(options.filters!==undefined&&(!options.filters||typeof options.filters!=='object'||Array.isArray(options.filters)||Object.keys(options.filters).length))throw new AppError('unsupported','只验证综合/全部搜索，不会猜过滤或排序');
  if(options.limit!==undefined&&(!Number.isSafeInteger(options.limit)||options.limit<1||options.limit>1000))throw new AppError('invalid_argument','limit必须为1..1000');
  timeout(options);
}
export interface XhsRuntimeDependencies {
  driverFactory?: typeof createXhsBrowserDriver;
  browser?: Parameters<typeof createXhsBrowserDriver>[1];
  probe?: (session: XhsBrowserSession) => Promise<boolean>;
  readBatch?: typeof readXhsNativeBatch;
  locators?: XhsLocatorStore;
  threads?: XhsThreadStore;
}
/** F03 owns generation publication, restore, root leases and revocation. */
export function createXhsRuntime(dependencies: XhsRuntimeDependencies = {}) {
  let managed: ReturnType<typeof createPlatformRuntime<XhsBrowserSession>>;
  const driver = (dependencies.driverFactory ?? createXhsBrowserDriver)(() => managed, dependencies.browser);
  const authentication = createXhsAuthenticationStrategy<XhsBrowserSession>({openVerification: driver.openVerification, closeVerification: driver.closeVerification, probe: dependencies.probe ?? probeXhsLogin});
  const transaction = <T>(task: (lease: SessionLease) => Promise<T>, deadline?: Deadline) => withSessionLease(PLATFORM, task, deadline, baseRoots());
  const locators = dependencies.locators ?? xhsLocators, threads = dependencies.threads ?? xhsThreads;
  async function authorized<T>(lease: SessionLease, deadline: Deadline, signal: AbortSignal | undefined, task: (page: import('playwright').Page, session:XhsBrowserSession,observeBusiness:XhsBusinessObserver) => Promise<T>): Promise<T> {
    if(signal?.aborted)throw new AppError('timeout','小红书调用已取消');
    await managed.binding(lease);
    const control:{restored:boolean;observations:XhsBusinessObservation[];authentication?:XhsBusinessObservation;business?:{ok:true;value:T}|{ok:false;error:AppError};cleanup:{kind:'not_started'|'running'|'complete'}|{kind:'failed';error:unknown}}={restored:false,observations:[],cleanup:{kind:'not_started'}};
    const observeBusiness:XhsBusinessObserver=observation=>{if(!control.restored)return;control.observations.push(observation);if(observation.code==='login_required')control.authentication??=observation;};
    let operationOutcome:{ok:true;result:{ok:true;value:T}|{ok:false;error:AppError}}|{ok:false;error:unknown};
    try {
      const result=await driver.withLease(lease,deadline,async session=>{
        control.restored=true; // The driver has restored AND adopted this default session.
        if(signal?.aborted)throw new AppError('timeout','小红书调用已取消');
        const owner=session.pendingReads??(session.pendingReads=new Set());
        const page=await observeXhsOperation(owner,()=>session.context.newPage());
        const cancel=()=>{void closeXhsPage(page,owner).catch(()=>{});};signal?.addEventListener('abort',cancel,{once:true});
        try {
          try {
            if(signal?.aborted){cancel();throw new AppError('timeout','小红书调用已取消');}
            await installXhsSsrReadBoundary(page,()=>{try{deadline.remaining();return signal?.aborted??false;}catch{return true;}},owner);
            control.business={ok:true,value:await managed.completeRead(lease,session,()=>task(page,session,observeBusiness),signal)};
          }catch(error){
            const businessError=signal?.aborted?new AppError('timeout','小红书调用已取消'):error instanceof AppError?error:new AppError('internal','小红书读取失败');
            control.business={ok:false,error:businessError};
            observeBusiness({kind:'classified_failure',code:businessError.code,source:'registered_reader'});
          }
          // Cleanup is a separate outcome. It cannot erase a trusted classification
          // already received from inside the native/acquire reader's own finally.
          control.cleanup={kind:'running'};
          try{await waitXhsPageClose(page,owner);control.cleanup={kind:'complete'};}
          catch(error){control.cleanup={kind:'failed',error};}
          if(control.cleanup.kind==='failed')throw control.cleanup.error;
          if(signal?.aborted&&control.business.ok)control.business={ok:false,error:new AppError('timeout','小红书调用已取消')};
          return control.business;
        }finally{signal?.removeEventListener('abort',cancel);}
      });
      operationOutcome={ok:true,result};
    }catch(error){
      if(control.restored&&error instanceof AppError&&error.code==='login_required')observeBusiness({kind:'classified_failure',code:error.code,source:'owned_session'});
      operationOutcome={ok:false,error};
    }
    // Apply trusted observations regardless of whether the final operation threw,
    // returned an error envelope, or returned data after a conflicting outcome.
    // Cleanup remains primary when it failed. The framework may prioritize its
    // binding/uncertainty state, while an observed login failure never returns data.
    if(!operationOutcome.ok)throw operationOutcome.error;

    if(!operationOutcome.result.ok)throw operationOutcome.result.error;
    return operationOutcome.result.value;
  }
  const nativeSource = (batch:XhsNativeBatch,tab:string,limitations:string[]=[]):SourceV2=>({method:'xhr',pageUrl:publicPageUrl(batch.pageUrl),tab,collectedAt:batch.collectedAt,limitations:['access_locator_tokens_and_viewer_identity_redacted','one_fresh_target_batch_maximum','history_im_unknown_writes_and_media_blocked_before_navigation',...limitations,...(batch.historical?['historical_bootstrap_not_new_platform_data']:[])]});
  const nativeRaw=(b:XhsNativeBatch)=>({response:b.json,request:{endpoint:b.endpoint,parameters:b.parameters},observation:b.observation,identity:'dedicated_default_F03_managed',...(b.historical?{historicalBootstrap:b.historical}:{})});
  async function searchBatch(options:AdapterSearchOptions,lease:SessionLease,provided?:Deadline):Promise<AdapterPage<SearchV2>> {
    validateXhsSearch(options);const deadline=budget(lease,options,provided),binding=(await managed.principalBinding(lease))??await managed.binding(lease);
    return authorized(lease,deadline,options.signal,async(page,session,observeBusiness)=>{const batch=await (dependencies.readBatch??readXhsNativeBatch)(page,{observeBusiness,ownedOperations:session.pendingReads??(session.pendingReads=new Set()),kind:'search',keyword:options.keyword,...(options.cursor!==undefined?{continuation:options.cursor}:{}),...(options.signal?{signal:options.signal}:{})},deadline);
    const parsed=parseXhsSearch(batch.json);
    if(batch.locators.length)await locators.remember(lease,{kind:'authorized',binding},batch.locators,deadline);
    return {contractVersion:2,operation:'search',keyword:options.keyword,positions:parsed.positions,source:nativeSource(batch,'search/general/all'),hasMore:parsed.hasMore===false?false:batch.continuation?true:null,...(batch.continuation?{nextCursor:batch.continuation}:{}),raw:nativeRaw(batch)};
    });
  }
  async function commentsBatch(input:ContentRef,options:AdapterCommentOptions,lease:SessionLease,provided?:Deadline):Promise<AdapterPage<CommentsV2>> {
    const ref=normalizeXhsRef(input),parent=options.parent?normalizeXhsParent(options.parent,ref):undefined;const deadline=budget(lease,options,provided);
    if(parent&&options.cursor!==undefined)throw new AppError('unsupported','指定父回复只交付首批和快照余项，原生跨批尚未验证');
    const binding=(await managed.principalBinding(lease))??await managed.binding(lease),target=await locators.lookup(lease,{kind:'authorized',binding},ref.id,deadline);
    let targetUrl=target?xhsLocatorUrl(target):'https://www.xiaohongshu.com/explore/'+ref.id;
    if(!target&&input.id.startsWith('https://')){const u=new URL(input.id);if(u.origin==='https://www.xiaohongshu.com'&&u.searchParams.get('xsec_token')){targetUrl='https://www.xiaohongshu.com/explore/'+ref.id+'?'+new URLSearchParams({xsec_token:u.searchParams.get('xsec_token')!,xsec_source:u.searchParams.get('xsec_source')==='pc_feed'?'pc_feed':'pc_search'});}}
    const context=parent?await threads.get(lease,binding,ref.id,parent.id,deadline):undefined;
    return authorized(lease,deadline,options.signal,async(page,session,observeBusiness)=>{const batch=await (dependencies.readBatch??readXhsNativeBatch)(page,{observeBusiness,ownedOperations:session.pendingReads??(session.pendingReads=new Set()),kind:'comments',noteId:ref.id,targetUrl,...(context?{parent:context}:{}),...(options.cursor!==undefined?{continuation:options.cursor}:{}),...(options.signal?{signal:options.signal}:{})},deadline);
    const root=context?.root as {sub_comments?:unknown[]}|undefined,previews=parent&&Array.isArray(root?.sub_comments)?root.sub_comments:[];
    const parsed=parseXhsComments(batch.json,ref,parent,previews);
    if(!parent)await threads.remember(lease,binding,ref.id,batch.json,batch.collectedAt,deadline);
    return {contractVersion:2,operation:'comments',content:ref,comments:parsed.comments,source:nativeSource(batch,parent?'observed top-level parent thread':'note top-level comments',parent?['parent_context_and_preview_keep_original_collection_time_in_raw','ref_parent_follows_native_target_comment_not_at_users','specified_parent_native_continuation_unverified']:[]),hasMore:parsed.nativeHasMore===false?false:!parent&&batch.continuation?true:null,...(!parent&&batch.continuation?{nextCursor:batch.continuation}:{}),raw:{...nativeRaw(batch),nativePagination:{hasMore:parsed.nativeHasMore,cursor:parsed.cursor??null},...(context?{parentContext:{root:context.root,collectedAt:context.collectedAt,previewCount:previews.length}}:{})}};
    });
  }
  async function detail<T=DetailV2>(input:ContentRef,options:CallOptions,lease:SessionLease,finish:(d:DetailV2)=>T=d=>d as unknown as T):Promise<T>{
    const navigation=noteTargetFromInput(referenceInput(input));const deadline=budget(lease,options);
    if(navigation.expectedNoteId){
      const status=await strategyAccountBindingStatus(lease,PLATFORM,authentication);
      if(status.status==='valid'){
        const binding=(await managed.principalBinding(lease))??await managed.binding(lease),target=await locators.lookup(lease,{kind:'authorized',binding},navigation.expectedNoteId,deadline);
        if(target)return authorized(lease,deadline,options.signal,async(page,_session,observeBusiness)=>finish(detailResult(await acquireNoteState(page,{url:xhsLocatorUrl(target),expectedNoteId:target.id},{deadline,observeBusiness}),'dedicated_default_F03_managed')));
      }
      const target=await locators.lookup(lease,{kind:'anonymous',binding:ANONYMOUS_BINDING},navigation.expectedNoteId,deadline);
      if(target)return finish(await detailWithLease(input,options,lease,{url:xhsLocatorUrl(target),expectedNoteId:target.id}));
    }
    return finish(await detailWithLease(input,options,lease,navigation));
  }
  const adapter: ContentAdapter = {
    platform: PLATFORM,
    search: options => runtime.read('search', (_a, lease) => searchBatch(options, lease), new Deadline(timeout(options))),
    list: options => runtime.read('list', (_a, lease) => listBatchWithLease(options, lease), new Deadline(timeout(options))),
    detail: (ref, options = {}, lease) => lease ? detail(ref, options, lease) : runtime.read('detail', (_a, owned) => detail(ref, options, owned), new Deadline(timeout(options))),
    resolveMedia: (ref, options = {}, lease) => lease ? detail(ref, options, lease,mediaResult) : runtime.read('resolveMedia', (_a, owned) => detail(ref, options, owned,mediaResult), new Deadline(timeout(options))),
    comments: (ref, options = {}) => runtime.read('comments', (_a, lease) => commentsBatch(ref, options, lease), new Deadline(timeout(options))),
  };
  managed = createPlatformRuntime({adapter, authentication, capabilities: xhsCapabilities,
    anonymousBatchOperations: ['list'],
    interactiveLogin: driver.interactiveLogin, closeCandidate: driver.closeCandidate,
    activeSession: driver.activeSession, closeActiveSession: driver.closeActiveSession,
    searchBatch, listBatch: listBatchWithLease, commentsBatch,
  });
  const binding = async (lease: SessionLease): Promise<string> => {
    const status = await strategyAccountBindingStatus(lease, PLATFORM, authentication);
    if (status.status === 'missing') {
      // Only never-published accounts may use the original anonymous namespace.
      // Invalid/expired/corrupt/revoked managed state never silently downgrades.
      try { await lstat(path.join(accountRoots()[PLATFORM], 'omni-generation-ever-published')); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return ANONYMOUS_BINDING; throw new AppError('internal', '无法安全确认小红书身份状态'); }
    }
    return managed.binding(lease);
  };
  const runtime: PlatformRuntime = Object.freeze({
    ...managed, binding,
    read: <T>(kind: GuardedOperation, operation: (adapter: ContentAdapter, lease: SessionLease) => Promise<T>, deadline?: Deadline) => {
      assertOperationSupported(xhsCapabilities, kind);
      return transaction(async lease => {
        const before = await binding(lease), epoch=await managed.principalBinding(lease);
        opsIdentity(kind === 'detail' || kind === 'resolveMedia' ? (before === ANONYMOUS_BINDING ? 'anonymous' : 'managed') : managed.batchIdentity(kind));
        const outcome = await leaseOperation(lease, PLATFORM, async () => { try { return {ok: true as const, value: await dispatchOperation(PLATFORM,kind,deadline,loginSignal(),()=>operation(managed.adapter, lease))}; } catch(error) { return {ok: false as const, error}; } });
        if (before !== await binding(lease)&&(!epoch||epoch!==await managed.principalBinding(lease))) throw new AppError('login_required', '小红书身份代次已改变');
        if (!outcome.ok) throw outcome.error;
        return outcome.value;
      }, deadline);
    },
  });
  return runtime;
}
export const xhsRuntime = createXhsRuntime();
export const xhsContentAdapter = xhsRuntime.adapter;
