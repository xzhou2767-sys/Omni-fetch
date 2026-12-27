import { createHash } from 'node:crypto';
import { AppError } from '../../core/errors.js';
import { Deadline } from '../../core/deadline.js';
import { readPage } from '../../core/list.js';
import { defaultCursorStore, loadPageCursor, type CursorStore, type PageScope } from '../../core/cursor.js';
import type { CallerPageEvidenceV2, PositionV2, SearchV2 } from '../../core/contract-v2.js';
import type { AdapterPage, AdapterSearchOptions, NativeCursor } from '../contract.js';
import type { CallOptions } from '../../core/types.js';
import { boundedZhihuJson, parseZhihuCallerPage, zhihuCallerBinding, zhihuCallerSessionSchema, type ZhihuCallerSession } from './caller-input.js';
import { zhihuBudgetCheck, zhihuTimeoutMs } from './caller-page.js';
import { withZhihuCallerScope } from './caller-scope.js';
import { zhihuPublicOutput } from './redaction.js';
import { zhihuSearchBatch, zhihuSearchContinuationRequest, type ZhihuSearchContinuation } from './search.js';

export interface ZhihuCallerSearchOptions extends CallOptions {
  keyword: string; paginationMode?: string; filters?: Record<string, unknown>;
  callerSession?: unknown; callerPage?: unknown; cursor?: string; limit?: number;
}
const needsCaller = () => new AppError('unsupported', '知乎搜索下一原生批次需要调用方行动并提交新响应', { hint: '请在原调用方浏览器按其自行选择的正常动作取得下一批，再显式传回 cursor + callerPage；本服务不会访问平台或自动重抓' });
function checkQuery(keyword: unknown, mode: unknown, filters: unknown): void {
  if (typeof keyword !== 'string' || !keyword.trim() || keyword.length > 1024) throw new AppError('invalid_argument', '知乎 keyword 必须是1..1024字符的非空字符串');
  if (mode !== 'cursor') throw new AppError('unsupported', '知乎调用方搜索要求 paginationMode: cursor');
  if (filters !== undefined && (!filters || typeof filters !== 'object' || Array.isArray(filters) || Object.keys(filters).length)) throw new AppError('unsupported', '知乎调用方搜索只支持已取证的默认综合入口，不接收额外filters');
}
function session(value: unknown): ZhihuCallerSession {
  const result = zhihuCallerSessionSchema.safeParse(value);
  if (!result.success) throw new AppError('invalid_argument', '知乎搜索必须显式callerSession，仅允许kind/id/generation非凭据声明');
  return result.data;
}
function scope(keyword: string, declared: ZhihuCallerSession): PageScope {
  return { platform:'zhihu', account:'default', session:zhihuCallerBinding(declared), operation:'search', surface:'caller-ui/general', query:{
    keyword, filters:{}, nativeEntryVersion:1, nativeInitialQuery:{gk_version:'gz-gaokao',t:'general',q:keyword,correction:'1',offset:'0',limit:'20',filter_fields:'',lc_idx:'0',show_all_topics:'0',search_source:'Normal',zhida_source:'ai_search_general'},
  } };
}

export function zhihuCallerSearchBatch(options: AdapterSearchOptions, check = zhihuBudgetCheck(new Deadline(zhihuTimeoutMs(options)), options.signal)): AdapterPage<SearchV2> & { acquisition:'caller-supplied' } {
  check(); checkQuery(options.keyword, options.paginationMode, options.filters);
  const declared = session(boundedZhihuJson(options.callerSession, check));
  const page = parseZhihuCallerPage(options.callerPage, check);
  if (page.representation.kind !== 'page_response') throw new AppError('unsupported', '知乎搜索只消费已取证页面自身 page_response JSON');
  if(page.httpStatus===undefined)throw new AppError('invalid_argument','搜索响应必须有真实HTTP观察');
  const parsed = zhihuSearchBatch(page.representation.value, { keyword:options.keyword, pageUrl:page.pageUrl, responseUrl:page.representation.responseUrl, collectedAt:page.collectedAt, httpStatus:page.httpStatus }, options.cursor as unknown as ZhihuSearchContinuation | undefined, check);
  const evidence: CallerPageEvidenceV2 = {execution:'caller-local-browser',routeSelection:'caller',identityAuthority:'caller-declared-not-attested',identity:declared,actions:page.actions,representation:'page_response',responseUrl:page.representation.responseUrl,httpStatus:page.httpStatus,pageUrl:page.pageUrl,collectedAt:page.collectedAt,receivedAt:new Date().toISOString(),inputDigest:createHash('sha256').update(JSON.stringify(page)).digest('hex')};
  check();
  return zhihuPublicOutput({...parsed,acquisition:'caller-supplied',source:{...parsed.source,callerEvidence:evidence,limitations:[...(parsed.source.limitations??[]),'到达路径/浏览器/身份/动作/同次性由调用方声明，本服务接收不独立认证；执行0浏览器/0平台请求。','caller-input声明scope不是F03受管身份代次；页内余项原时间/零执行，原生边界新响应必须由调用方显式提交。','已知凭据在公开与持久化前脱敏；未知秘密不能保证识别；搜索raw不是完整详情验收。']}}) as AdapterPage<SearchV2> & {acquisition:'caller-supplied'};
}

/** Registered adapter entry obeys the same local data-domain barrier, without turning native cursors into signed ones. */
export async function scopedZhihuCallerSearchBatch(options: AdapterSearchOptions): Promise<AdapterPage<SearchV2>> {
  const deadline = new Deadline(zhihuTimeoutMs(options)), check = zhihuBudgetCheck(deadline, options.signal);
  const input = boundedZhihuJson({ keyword: options.keyword, paginationMode: options.paginationMode ?? null, ...(options.callerSession === undefined ? {} : { callerSession: options.callerSession }), ...(options.callerPage === undefined ? {} : { callerPage: options.callerPage }), ...(options.cursor === undefined ? {} : { cursor: options.cursor }), ...(options.filters === undefined ? {} : { filters: options.filters }), ...(options.limit === undefined ? {} : { limit: options.limit }) }, check) as unknown as AdapterSearchOptions;
  checkQuery(input.keyword, input.paginationMode, input.filters);
  const declared = session(input.callerSession);
  return withZhihuCallerScope({ session: declared, deadline, signal: options.signal, cursor: input.cursor !== undefined }, async () => zhihuCallerSearchBatch(input, check));
}

/** Signed immutable snapshots; no managed account transaction or hidden fetch. */
export async function readZhihuCallerSearch(options: ZhihuCallerSearchOptions, deps: {store?:CursorStore;deadline?:Deadline} = {}) {
  const deadline=deps.deadline??new Deadline(zhihuTimeoutMs(options)), check=zhihuBudgetCheck(deadline,options.signal);check();
  const input=boundedZhihuJson({keyword:options.keyword,paginationMode:options.paginationMode??null,...(options.filters===undefined?{}:{filters:options.filters}),...(options.callerSession===undefined?{}:{callerSession:options.callerSession}),...(options.callerPage===undefined?{}:{callerPage:options.callerPage}),...(options.cursor===undefined?{}:{cursor:options.cursor}),...(options.limit===undefined?{}:{limit:options.limit})},check) as unknown as ZhihuCallerSearchOptions;
  checkQuery(input.keyword,input.paginationMode,input.filters);
  if(input.limit!==undefined&&(!Number.isSafeInteger(input.limit)||input.limit<1||input.limit>1000))throw new AppError('invalid_argument','知乎limit必须是1..1000的安全整数');
  if(input.cursor!==undefined&&(typeof input.cursor!=='string'||!input.cursor.trim()))throw new AppError('invalid_argument','知乎cursor必须是非空字符串');
  const declared=session(input.callerSession), boundScope=scope(input.keyword,declared), store=deps.store??defaultCursorStore;
  if(input.cursor===undefined&&input.callerPage===undefined)throw new AppError('invalid_argument','知乎搜索首批必须显式callerPage，不会代调用方访问平台');
  return withZhihuCallerScope({session:declared,store,deadline,...(options.signal?{signal:options.signal}:{}),cursor:input.cursor!==undefined},async()=>{
  if(input.cursor!==undefined){
    const old=await loadPageCursor<PositionV2>(input.cursor,boundScope,store);check();
    const cached=old.offset<old.snapshot.page.positions.length||old.snapshot.page.hasMore===false;
    if(cached&&input.callerPage!==undefined)throw new AppError('invalid_argument','旧批余项未交完或已结束，不能用新callerPage替换快照');
    if(!cached&&old.snapshot.page.continuation===undefined)throw new AppError('unsupported','旧搜索快照没有已验证原生next；不接受替换原料');
    if(!cached) { zhihuSearchContinuationRequest(old.snapshot.page.continuation,input.keyword); check(); }
    if(!cached&&input.callerPage===undefined)throw needsCaller();
  }
  const result=await readPage<PositionV2>({...(input.cursor===undefined?{}:{cursor:input.cursor}),...(input.limit===undefined?{}:{limit:input.limit})},{store,scope:async()=>{check();return boundScope;},fetchPage:async native=>{
    check();if(input.callerPage===undefined)throw needsCaller();
    const {positions,hasMore,nextCursor,...metadata}=zhihuCallerSearchBatch({keyword:input.keyword,paginationMode:'cursor',...(input.filters===undefined?{}:{filters:input.filters}),callerSession:declared,callerPage:input.callerPage,...(native===undefined?{}:{cursor:native as NativeCursor}),signal:options.signal},check);
    check();return{positions,hasMore,...(nextCursor==null?{}:{continuation:nextCursor}),metadata};
  }});check();
  return{...(result.metadata as Omit<SearchV2,'positions'|'hasMore'|'nextCursor'>),positions:result.positions,hasMore:result.hasMore,nextCursor:result.nextCursor,cached:result.cached,delivery:result.delivery,execution:{browserActions:0,platformRequests:0,importedBatches:result.cached?0:1,cancellation:'cooperative-local-checkpoints'}};
  });
}
