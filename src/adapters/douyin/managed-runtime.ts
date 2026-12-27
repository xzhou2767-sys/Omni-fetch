import type {CallOptions} from '../../core/types.js';
import type {CommentsV2,ContentRef,SearchV2} from '../../core/contract-v2.js';
import {Deadline} from '../../core/deadline.js';
import {AppError} from '../../core/errors.js';
import {sessionLeaseDeadline,strategyAccountBindingStatus,type SessionLease} from '../../core/session.js';
import type {ContentAdapter,AdapterCommentOptions,AdapterSearchOptions,AdapterPage,NativeCursor} from '../contract.js';
import {createPlatformRuntime} from '../runtime.js';
import {normalizeDouyinParent} from './refs.js';
import {readDouyinParentPage,mapDouyinParentReplies} from './parent-page.js';
import {withDouyinManagedSession,douyinSavedAuthentication,douyinManagedLoginStatus} from './managed-account.js';
import {redactDouyin} from './redaction.js';
import {withDouyinRecovery,douyinLoginRecoveryFor} from './recovery.js';
import {readDouyinSearchPage,parseDouyinSearchContinuation,nextDouyinSearchContinuation} from './search-page.js';
import {parseDouyinSearch,douyinSource} from './model.js';
import {assertDouyinPublicBatch} from './public-batch.js';
import {readDouyinInteractiveSearch} from './interactive-search.js';

export interface DouyinManagedRuntimeOptions {
 capabilities:Readonly<Record<string,unknown>>;
 timeout:(options:CallOptions)=>number;
 normalizeVideo:(ref:ContentRef)=>ContentRef;
 readParent?:typeof readDouyinParentPage;
 readSearch?:typeof readDouyinSearchPage;
 withSession?:typeof withDouyinManagedSession;
}
/** Fixed default-slot variant. Selection itself performs no I/O; real reads
 * require the F03 generation and original lease, never an anonymous fallback. */
export function createDouyinManagedRuntime(deps:DouyinManagedRuntimeOptions){
 const unsupported=async():Promise<never>=>{throw new AppError('unsupported','该受管身份开放原生搜索与已证的指定父回复入口');};
 const active=(options:CallOptions,deadline?:Deadline)=>{deadline?.remaining();if(options.signal?.aborted)throw new AppError('timeout','抖音调用已取消');};
 const validateSearch=(options:AdapterSearchOptions)=>{
  if(options.verificationMode!==undefined&&options.verificationMode!=='manual')throw new AppError('invalid_argument','verificationMode 仅支持 manual');
  if(options.identity!=='managed/default'||options.paginationMode!=='cursor')throw new AppError('unsupported','搜索需要显式 managed/default 和 cursor 模式');
  if(typeof options.keyword!=='string'||!options.keyword.trim()||options.keyword.length>200||options.page!==undefined)throw new AppError('invalid_argument','搜索关键词或分页参数无效');
  if(options.filters!==undefined&&(!options.filters||typeof options.filters!=='object'||Array.isArray(options.filters)||Object.keys(options.filters).length))throw new AppError('unsupported','当前搜索未开放额外筛选条件');
  deps.timeout(options);active(options);
 };
 async function searchBatch(options:AdapterSearchOptions,lease:SessionLease,provided?:Deadline):Promise<AdapterPage<SearchV2>>{
  validateSearch(options);const deadline=sessionLeaseDeadline(lease,'douyin')??provided??new Deadline(deps.timeout(options));
  const previous=options.cursor!==undefined?parseDouyinSearchContinuation(options.cursor,options.keyword):undefined;
  return (deps.withSession??withDouyinManagedSession)(lease,deadline,options.signal,async session=>{
   const page=await session.owner.work(()=>session.context.newPage());const batch=await (deps.readSearch??(options.verificationMode==='manual'?readDouyinInteractiveSearch:readDouyinSearchPage))(page,options.keyword,deadline,options.signal,previous);

  active(options,deadline);assertDouyinPublicBatch(batch.envelope);const mapped=parseDouyinSearch(batch.json),next=nextDouyinSearchContinuation(options.keyword,batch,previous);
  return {contractVersion:2,operation:'search',keyword:options.keyword,positions:mapped.positions,
   source:douyinSource({pageUrl:batch.pageUrl,entry:'search/general',collectedAt:batch.collectedAt,limitations:['显式受管账号；原生综合搜索顺序，保留非作品位置和重复','流式预测仅在平台 ACK 确认后交付；拒绝的预测只保留于 raw','一次一个新平台批次；续取所需历史批次从本地恢复','原生续取最多保留 8 批 / 8 MiB 恢复材料，超过后不再签发续取定位',...(options.verificationMode==='manual'?['调用方显式人工验证模式：可见正常页面由人操作验证，认证阶段必要页面/验证传输与自动只读守卫不同；最多三次目标搜索尝试，仅交付一成功业务批','不保存或重放挑战令牌；同凭据的自然expiry刷新不发布新材料，原保存代次保持；凭据或其它属性变化仍拒绝']:[])]}),
   hasMore:next?true:mapped.nativeHasMore===false?false:null,...(next?{nextCursor:next as unknown as NativeCursor}:{}),
   raw:{native:batch.json,stream:batch.envelope,batchSource:{endpoint:batch.endpoint,offset:batch.offset,collectedAt:batch.collectedAt},observation:batch.observation,identity:'managed/default',mappingLimitations:mapped.mappingLimitations,
    bootstrap:previous?previous.history.map(s=>({offset:s.offset,collectedAt:s.collectedAt})):[],nativeHasMore:mapped.nativeHasMore,resumeHistoryLimitReached:mapped.nativeHasMore===true&&!next}};
  },options.verificationMode==='manual'?{interactiveSearch:true}:{});
 }
 const validate=(ref:ContentRef,options:AdapterCommentOptions)=>{
  if(options.identity!=='managed/default'||!options.parent)throw new AppError('unsupported','受管评论需要显式identity和父评论');
  const target=deps.normalizeVideo(ref),parent=normalizeDouyinParent(options.parent,target);
  if(parent.parent)throw new AppError('unsupported','当前受管方法仅验证顶层原生父评论的独立回复线程');
  if(options.cursor!==undefined)throw new AppError('unsupported','指定父回复仅支持首批及本地快照余项，未开放原生跨批');
  deps.timeout(options);active(options);return {target,parent};
 };
 async function commentsBatch(ref:ContentRef,options:AdapterCommentOptions,lease:SessionLease,provided?:Deadline):Promise<AdapterPage<CommentsV2>>{
  const {target,parent}=validate(ref,options),deadline=sessionLeaseDeadline(lease,'douyin')??provided??new Deadline(deps.timeout(options));active(options,deadline);
  return (deps.withSession??withDouyinManagedSession)(lease,deadline,options.signal,async session=>{
   active(options,deadline);const page=await session.owner.work(()=>session.context.newPage());active(options,deadline);
   const batch=await (deps.readParent??readDouyinParentPage)(page,{videoId:target.id,parentId:parent.id},deadline,options.signal);

  active(options,deadline);const native=redactDouyin(batch.json),mapped=mapDouyinParentReplies(native,{videoId:target.id,parentId:parent.id});
  return {contractVersion:2,operation:'comments',content:target,comments:mapped.comments,source:batch.source,
   hasMore:mapped.nativeHasMore===false?false:null,
   raw:{native,detailProof:redactDouyin(batch.detailProof),rootProof:redactDouyin(batch.rootProof),batchSource:redactDouyin(batch.nativeSource),observation:{...batch.observation,scope:'parent-content-only',identityProbeIncluded:false},mappingLimitations:mapped.mappingLimitations,
    identity:'managed/default',pagination:{nativeHasMore:mapped.nativeHasMore,nativeCursor:mapped.responseCursor,nativeTotal:mapped.total,nativeContinuationSupported:false}}};
  });
 }
 let runtime:ReturnType<typeof createPlatformRuntime<never>>;
 const adapter:ContentAdapter={platform:'douyin',search:options=>{validateSearch(options);const deadline=new Deadline(deps.timeout(options));return withDouyinRecovery(()=>runtime.read('search',(_a,lease)=>searchBatch(options,lease,deadline),deadline));},list:unsupported,detail:unsupported,resolveMedia:unsupported,
  comments:(ref,options={})=>{validate(ref,options);const deadline=new Deadline(deps.timeout(options));return runtime.read('comments',(_a,lease)=>commentsBatch(ref,options,lease,deadline),deadline);},
 };
 runtime=createPlatformRuntime({adapter,authentication:douyinSavedAuthentication,capabilities:deps.capabilities,searchBatch,listBatch:unsupported,commentsBatch});
 return Object.freeze({...runtime,
  binding:(lease:SessionLease)=>withDouyinRecovery(async()=>{
   const local=await strategyAccountBindingStatus(lease,'douyin',douyinSavedAuthentication);
   if(local.status!=='valid')throw new AppError('login_required',local.status==='revoked'?'抖音本地授权已撤销':'抖音尚无可用的本地认证代次');
   return runtime.binding(lease);
  }),
  commentsBatch:(ref:ContentRef,options:AdapterCommentOptions,lease:SessionLease,deadline?:Deadline)=>withDouyinRecovery(()=>runtime.commentsBatch(ref,options,lease,deadline)),
  searchBatch:(options:AdapterSearchOptions,lease:SessionLease,deadline?:Deadline)=>withDouyinRecovery(()=>runtime.searchBatch(options,lease,deadline)),
  loginStatus:()=>withDouyinRecovery(async()=>{const result=await douyinManagedLoginStatus();return result.loggedIn?result:{...result,hint:'请调用 account_login({platform:"douyin",action:"start"}) 完成人工重登。',recovery:douyinLoginRecoveryFor()};}),
 });
}
