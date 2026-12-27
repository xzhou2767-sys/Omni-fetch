import type { AuthenticationStrategy } from '../../core/authentication.js';
import type { ContentAdapter, AdapterListOptions, AdapterSearchOptions, AdapterCommentOptions, AdapterPage } from '../contract.js';
import type { ContentRef, SearchV2, ListV2, CommentsV2, DetailV2, MediaV2 } from '../../core/contract-v2.js';
import type { CallOptions } from '../../core/types.js';
import { AppError } from '../../core/errors.js';
import { Deadline } from '../../core/deadline.js';
import { presets } from '../../core/config.js';
import { sessionLeaseDeadline, leaseOperation, type SessionLease } from '../../core/session.js';
import { createPlatformRuntime,type PlatformRuntime } from '../runtime.js';
import type {ContentIdentity} from '../../core/content-identity.js';
import { createDouyinBrowserDriver } from './browser.js';
import { readDouyinNativeBatch, type DouyinNativeBatch, type DouyinNativeRequest, type DouyinCommentContinuation } from './page.js';
import { parseDouyinInput, normalizeDouyinRef, normalizeDouyinParent, douyinContentUrl, validateDouyinDetailRef } from './refs.js';
import { parseDouyinDetail, parseDouyinFeed, parseDouyinComments, parseDouyinMedia, douyinSource } from './model.js';
import { redactDouyin } from './redaction.js';
import { douyinCapabilities,douyinManagedCapabilities } from './capabilities.js';
import {assertDouyinPublicBatch} from './public-batch.js';
export {assertDouyinPublicBatch} from './public-batch.js';
import {createDouyinManagedRuntime,type DouyinManagedRuntimeOptions} from './managed-runtime.js';
import {readDouyinNumericDetail,assertDouyinNumericNoteNative} from './numeric-detail.js';
import { parseDouyinHotTopics } from './hot-topics.js';
import { DOUYIN_AWEME_ID } from './refs.js';
import {resolveVideoShort,assertShortVideoBatch,projectShortNavigation,type ShortLinkDependencies,type ResolvedVideoShort} from './short-links.js';
import {readDouyinNotePage,mapDouyinNotePageState} from './note-page-state.js';
import {runDouyinInteractiveLogin} from './interactive-login.js';
function active(options:CallOptions,deadline?:Deadline):void{if(options.signal?.aborted)throw new AppError('timeout','抖音调用已取消');deadline?.remaining();}

export function douyinTimeout(options:CallOptions={}):number{
  if(options.timeoutMs!==undefined){if(!Number.isFinite(options.timeoutMs)||options.timeoutMs<=0)throw new AppError('invalid_argument','timeoutMs 必须为有限正数');return options.timeoutMs;}
  if(options.preset!==undefined&&!Object.hasOwn(presets.timeoutMs,options.preset))throw new AppError('invalid_argument','未知时间预算 preset');
  return presets.timeoutMs[options.preset??'balanced'];
}
function ownKeys(input:Record<string,unknown>|undefined,allowed:string[]):void{
  if(input!==undefined&&(!input||typeof input!=='object'||Array.isArray(input)))throw new AppError('invalid_argument','参数必须为 JSON 对象');
  if(input&&Object.keys(input).some(k=>!allowed.includes(k)))throw new AppError('unsupported','抖音当前入口不接受该参数');
}
export function validateDouyinSearch(options:AdapterSearchOptions):void{
  if(!options||typeof options.keyword!=='string'||!options.keyword.trim())throw new AppError('invalid_argument','关键词不能为空');
  if(options.paginationMode!=='cursor')throw new AppError('unsupported','抖音搜索需要显式 paginationMode: cursor');
  if(options.page!==undefined)throw new AppError('invalid_argument','抖音 cursor 搜索不接受 page');
  ownKeys(options.filters,[]);douyinTimeout(options);
}
export function validateDouyinList(options:AdapterListOptions):void{
  if(!options||!['home/recommended','search/hot-topics'].includes(options.surface))throw new AppError('unsupported','抖音列表仅支持 home/recommended 或 search/hot-topics');
  if(options.surface==='search/hot-topics'){ownKeys(options.parameters,['seedVideoId']);const id=options.parameters?.seedVideoId;if(typeof id!=='string'||!DOUYIN_AWEME_ID.test(id))throw new AppError('invalid_argument','热词入口需要调用方明确的 parameters.seedVideoId（原生视频ID字符串）');}
  else ownKeys(options.parameters,[]);douyinTimeout(options);
}
export function normalizeDouyinVideoRef(ref:ContentRef):ContentRef{
  if(ref&&typeof ref==='object'&&(ref as ContentRef&{type?:unknown}).type==='hot_search_topic')throw new AppError('invalid_argument','热搜主题引用不是 aweme 作品引用，不能用于详情/媒体/评论');
  const parsed=parseDouyinInput(ref?.id);if(parsed.kind==='url'&&parsed.entry==='note')throw new AppError('unsupported','该入口仅支持视频；图文仅接入标准 note URL 的详情与媒体候选');
  return normalizeDouyinRef(ref);
}
export function parseDouyinCommentContinuation(input:unknown,root:ContentRef):DouyinCommentContinuation {
  if(!input||typeof input!=='object'||Array.isArray(input))throw new AppError('invalid_argument','评论原生续取材料无效');
  const c=input as Record<string,unknown>;if(Object.keys(c).some(k=>!['version','kind','contentId','offset','seed','seedCollectedAt'].includes(k))||c.version!==1||c.kind!=='comments'||c.contentId!==root.id||!Number.isSafeInteger(c.offset)||Number(c.offset)<=0||typeof c.seedCollectedAt!=='string'||!Number.isFinite(Date.parse(c.seedCollectedAt)))throw new AppError('invalid_argument','评论续取材料与当前作品/批次不一致');
  const seed=parseDouyinComments(c.seed,root);if(seed.responseCursor!==c.offset||seed.nativeHasMore!==true)throw new AppError('invalid_argument','评论恢复批次的续取事实不一致');
  try{if(Buffer.byteLength(JSON.stringify(c.seed))>4*1024*1024)throw new Error('over cap');}catch{throw new AppError('invalid_argument','评论恢复材料超过保留上限');}
  return c as unknown as DouyinCommentContinuation;
}
function source(batch:DouyinNativeBatch,entry:string,limitations:string[]=[]){return douyinSource({pageUrl:batch.source.pageUrl,entry,collectedAt:batch.source.collectedAt,limitations:[...batch.observation.limitations,'当前生产取数使用独立匿名浏览器，不读取专用账户身份',...(batch.source.bootstrap?['页面恢复使用历史本地评论 seed（'+batch.source.bootstrap.collectedAt+'），不是当次平台首批；返回 native 仅为本次新取得批次']:[]),...limitations]});}
function raw(batch:DouyinNativeBatch,limitations:string[]=[]){return {native:batch.json,batchSource:batch.source,observation:batch.observation,mappingLimitations:limitations};}
const noAuthentication:AuthenticationStrategy<never>={inspector:{bindingDomain:'douyin.anonymous.v1',inspect:()=>({valid:false,bindingMaterial:null})},capture:async()=>{throw new AppError('unsupported','匿名入口不捕获账户材料');},restore:async()=>{throw new AppError('unsupported','匿名入口不恢复账户材料');},openVerification:async()=>{throw new AppError('unsupported','授权恢复路径尚未交付');},probe:async()=>{throw new AppError('unsupported','匿名入口不探测账户身份');},closeVerification:async()=>{}};
export interface DouyinRuntimeDependencies {driverFactory?:typeof createDouyinBrowserDriver;browser?:Parameters<typeof createDouyinBrowserDriver>[0];readBatch?:typeof readDouyinNativeBatch;shortLinks?:ShortLinkDependencies;readNote?:typeof readDouyinNotePage;readNumeric?:typeof readDouyinNumericDetail;managed?:Pick<DouyinManagedRuntimeOptions,'readParent'|'readSearch'|'withSession'>}
/** Anonymous remains the default. The explicit same-platform managed variant
 * restores only an independently published F03 generation for parent replies. */
export function createDouyinRuntime(deps:DouyinRuntimeDependencies={}){
  let runtime:ReturnType<typeof createPlatformRuntime<never>>;
  const driver=(deps.driverFactory??createDouyinBrowserDriver)(deps.browser);
  async function batch(request:DouyinNativeRequest,options:CallOptions,lease:SessionLease,provided?:Deadline,numericEntry=false):Promise<DouyinNativeBatch>{
    const deadline=sessionLeaseDeadline(lease,'douyin')??provided??new Deadline(douyinTimeout(options));deadline.remaining();
    if(options.signal?.aborted)throw new AppError('timeout','抖音调用已取消');
    const result=await driver.withLease(lease,deadline,async session=>{
      active(options,deadline);const page=await session.context.newPage();active(options,deadline);
      // Trusted readBatch injections retain their existing all-native-batch
      // test seam; production numeric references use the provenance-bound reader.
      const result=numericEntry&&request.kind==='detail'
        ? deps.readNumeric?await deps.readNumeric(page,request.id,deadline,options.signal)
          : deps.readBatch?await deps.readBatch(page,{...request,...(options.signal?{signal:options.signal}:{})},deadline)
          : await readDouyinNumericDetail(page,request.id,deadline,options.signal)
        : await (deps.readBatch??readDouyinNativeBatch)(page,{...request,...(options.signal?{signal:options.signal}:{})},deadline);
      active(options,deadline);assertDouyinPublicBatch(result.json);return {...result,json:redactDouyin(result.json)};
    },options.signal);active(options,deadline);return result;
  }
  async function detailBatch(ref:ContentRef,options:CallOptions,lease:SessionLease,numericEntry=false){
    const deadline=sessionLeaseDeadline(lease,'douyin')??new Deadline(douyinTimeout(options));active(options,deadline);
    const parsed=parseDouyinInput(ref.id);const resolution=parsed.kind==='url'&&parsed.shortLink?await resolveVideoShort(parsed.url,lease,deadline,options.signal,deps.shortLinks):undefined;
    active(options,deadline);const target=resolution?{platform:'douyin',id:resolution.id}:normalizeDouyinVideoRef(ref);
    let b=await batch({kind:'detail',id:target.id,pageUrl:douyinContentUrl(target)},options,lease,deadline,numericEntry&&!resolution);
    active(options,deadline);if(resolution){
      assertShortVideoBatch(b,target.id);const urls=[...resolution.observedURLs,b.source.pageUrl],observed=[...urls,...urls.map(url=>redactDouyin(url))];
      b={...b,json:projectShortNavigation(b.json,observed,resolution.id),source:{...b.source,pageUrl:projectShortNavigation(b.source.pageUrl,observed),endpoint:projectShortNavigation(b.source.endpoint,observed)}};
      active(options,deadline);
    }return {target,b,resolution};
  }
  function resolvedOutput<T extends DetailV2|MediaV2>(value:T,resolution?:ResolvedVideoShort):T{
    if(!resolution)return value;
    const loss='short input: actual native navigation URL/query echoes and actual URL fields projected; verified code-derived facts assembled separately; explicit URL/key/percent/JSON/same-name forms only, not arbitrary obfuscations';
    return {...value,source:{...value.source,limitations:[...(value.source.limitations??[]),loss]},raw:{...(value.raw as Record<string,unknown>),inputResolution:{...resolution.inputResolution,limitations:[...resolution.inputResolution.limitations,loss]}}};
  }
  async function detail(ref:ContentRef,options:CallOptions,lease:SessionLease,numericEntry=false):Promise<DetailV2>{
    const input=parseDouyinInput(ref.id);
    if(input.kind==='url'&&input.entry==='note')return noteRead(input.id!,options,lease,'detail') as Promise<DetailV2>;
    const {target,b,resolution}=await detailBatch(ref,options,lease,numericEntry);
    const mapped=parseDouyinDetail(b.json,target);if(mapped.content.type!=='video'){if(numericEntry&&mapped.content.type==='image')assertDouyinNumericNoteNative(b.json,target.id);else throw new AppError('unsupported','该输入的原生类型尚未完成详情实证');}
    return resolvedOutput({contractVersion:2,operation:'detail',item:mapped.content,source:source(b,mapped.content.type==='image'?'native-reference/detail':'video/detail'),raw:raw(b,mapped.limitations)},resolution);
  }
  async function media(ref:ContentRef,options:CallOptions,lease:SessionLease,numericEntry=false):Promise<MediaV2>{
    const input=parseDouyinInput(ref.id);
    if(input.kind==='url'&&input.entry==='note')return noteRead(input.id!,options,lease,'resolve_media') as Promise<MediaV2>;
    const {target,b,resolution}=await detailBatch(ref,options,lease,numericEntry);
    const d=parseDouyinDetail(b.json,target);if(d.content.type!=='video'){if(numericEntry&&d.content.type==='image')assertDouyinNumericNoteNative(b.json,target.id);else throw new AppError('unsupported','该输入的媒体类型尚未完成实证');}const mapped=parseDouyinMedia(d.native,d.content.ref);
    if(d.content.type==='image')return {contractVersion:2,operation:'resolve_media',ref:d.content.ref,attachments:mapped.attachments,source:source(b,'native-reference/image-candidates',['仅返回当次图集静图及已证实况视频候选，本调用未读取媒体字节/像素、播放或下载；原生顺序是images槽位，每槽先静图再列配对动态视频的主地址及原生码率候选，重复保留；顶层播放器不作额外附件']),raw:raw(b,[...d.limitations,...mapped.limitations])};
    return resolvedOutput({contractVersion:2,operation:'resolve_media',ref:d.content.ref,attachments:mapped.attachments,source:source(b,'video/media-candidates',['仅返回候选，本调用未读取媒体字节/播放/下载；必要播放签名可能短期有效，期限未知','2026-11-06 固定历史样本 douyin/7681233589766474944：带 Referer https://www.douyin.com/ 的有限 Range206/1024字节/ftyp、无 Referer403；本次调用及其它作品候选未作字节验证']),raw:{...raw(b,[...d.limitations,...mapped.limitations]),candidateAccess:{testedSample:'historical fixed sample only; not tested by this call',referer:'https://www.douyin.com/',authentication:'none; no Cookie or account state',verification:'not-tested-by-this-call',scope:'current output contains observed candidates only',historicalSampleEvidence:{ref:{platform:'douyin',id:'7681233589766474944'},testedOnDate:'2026-11-06',evidenceRecord:'artifacts/f07d-cli-2026-11-06T07-23-14-818Z/summary.json',verification:'main play_addr with Referer: Range206/1024 bytes/ftyp; without Referer403; not all variants, playback or download'}}}},resolution);
  }
  async function noteRead(id:string,options:CallOptions,lease:SessionLease,operation:'detail'|'resolve_media'):Promise<DetailV2|MediaV2>{
    const deadline=sessionLeaseDeadline(lease,'douyin')??new Deadline(douyinTimeout(options));active(options,deadline);
    const result=await driver.withLease(lease,deadline,async session=>{
      active(options,deadline);const page=await session.context.newPage();active(options,deadline);
      return (deps.readNote??readDouyinNotePage)(page,id,deadline,options.signal);
    },options.signal);
    active(options,deadline);const native=redactDouyin(result.native),mapped=mapDouyinNotePageState(native,id);
    const common={contractVersion:2 as const,source:result.source,raw:{native,observation:result.observation,mappingLimitations:mapped.limitations}};
    return operation==='detail'?{...common,operation,item:mapped.content}:{...common,operation,ref:{platform:'douyin',id},attachments:mapped.attachments};
  }
  async function searchBatch(options:AdapterSearchOptions):Promise<AdapterPage<SearchV2>>{validateDouyinSearch(options);throw new AppError('unsupported','抖音原生关键词搜索需要显式选择 identity: managed/default',{hint:'CLI 加 --identity managed/default；若该账号未登录，按返回的 account_login 恢复动作打开窗口。'});}
  async function listBatch(options:AdapterListOptions,lease:SessionLease,provided?:Deadline):Promise<AdapterPage<ListV2>>{
    validateDouyinList(options);if(options.cursor!==undefined)throw new AppError('unsupported','该列表仅保证首批及快照余项，原生跨批未验证');
    if(options.surface==='search/hot-topics'){
      const id=options.parameters!.seedVideoId as string;const b=await batch({kind:'hot',id,pageUrl:douyinContentUrl({platform:'douyin',id})},options,lease,provided),mapped=parseDouyinHotTopics(b.json);
      return {contractVersion:2,operation:'list',surface:options.surface,positions:mapped.positions,source:source(b,'search/hot-topics',['原生搜索头部热词响应 data.word_list 顺序，不是视频推荐或关键词搜索结果','前端菜单未展开核对，不把响应榜序冒充DOM显示；topic sentence_id 不是 aweme_id','同次 trending_list 保留在 raw 未混入 word_list 顺序，原生续取未知']),hasMore:null,raw:{...raw(b,mapped.limitations),listNodeType:'hot_search_topic',seedVideoId:id,orderSource:'native response data.word_list; pinned/position fields preserved without reordering'}};
    }
    const b=await batch({kind:'feed',pageUrl:'https://www.douyin.com/'},options,lease,provided),mapped=parseDouyinFeed(b.json);
    return {contractVersion:2,operation:'list',surface:options.surface,positions:mapped.positions,source:source(b,'home/recommended',['原生续取未交付，耗尽余项后结束状态为未知']),hasMore:mapped.nativeHasMore===false?false:null,raw:raw(b,mapped.mappingLimitations)};
  }
  async function commentsBatch(ref:ContentRef,options:AdapterCommentOptions={},lease:SessionLease,provided?:Deadline):Promise<AdapterPage<CommentsV2>>{
    const target=normalizeDouyinVideoRef(ref);douyinTimeout(options);
    if(options.parent){normalizeDouyinParent(options.parent,target);throw new AppError('unsupported','指定父回复需要显式identity: managed/default；默认匿名仅提供顶层评论');}
    const continuation=options.cursor!==undefined?parseDouyinCommentContinuation(options.cursor,target):undefined;
    const b=await batch({kind:'comments',id:target.id,pageUrl:douyinContentUrl(target),...(continuation?{continuation}:{})},options,lease,provided),mapped=parseDouyinComments(b.json,target);
    const resumable=mapped.nativeHasMore===true&&mapped.responseCursor!==null&&Number.isSafeInteger(mapped.responseCursor)&&mapped.responseCursor>(continuation?.offset??0);
    const nextCursor=resumable?{version:1,kind:'comments',contentId:target.id,offset:mapped.responseCursor!,seed:b.json,seedCollectedAt:b.source.collectedAt}:undefined;
    return {contractVersion:2,operation:'comments',content:target,comments:mapped.comments,source:source(b,'video/comments',['一次最多一个新评论批次；恢复 seed 为本地已观察原料，无平台首批补抓']),hasMore:resumable?true:mapped.nativeHasMore===false?false:null,...(nextCursor?{nextCursor:nextCursor as import('../contract.js').NativeCursor}:{}),raw:raw(b,mapped.mappingLimitations)};
  }
  function contentRead<T>(kind:'detail'|'resolveMedia',ref:ContentRef,options:CallOptions,lease:SessionLease|undefined,read:(r:ContentRef,o:CallOptions,l:SessionLease,nativeEntry?:boolean)=>Promise<T>):Promise<T>{
    const target=validateDouyinDetailRef(ref),nativeEntry=parseDouyinInput(ref.id).kind==='id';douyinTimeout(options);active(options);
    if(lease)return leaseOperation(lease,'douyin',()=>read(target,options,lease,nativeEntry));
    const deadline=new Deadline(douyinTimeout(options));
    return runtime.read(kind,(_a,l)=>{active(options,deadline);return read(target,options,l,nativeEntry);},deadline).then(value=>{active(options,deadline);return value;});
  }
  const adapter:ContentAdapter={platform:'douyin',
    search:options=>runtime.read('search',()=>searchBatch(options),new Deadline(douyinTimeout(options))),
    list:options=>{validateDouyinList(options);return runtime.read('list',(_a,lease)=>listBatch(options,lease),new Deadline(douyinTimeout(options)));},
    detail:(ref,options={},lease)=>contentRead('detail',ref,options,lease,detail),
    resolveMedia:(ref,options={},lease)=>contentRead('resolveMedia',ref,options,lease,media),
    comments:(ref,options={})=>{const target=normalizeDouyinVideoRef(ref);return runtime.read('comments',(_a,lease)=>commentsBatch(target,options,lease),new Deadline(douyinTimeout(options)));},
  };
  runtime=createPlatformRuntime({adapter,authentication:noAuthentication,anonymous:true,capabilities:douyinCapabilities,searchBatch,listBatch,commentsBatch});
  const managed=createDouyinManagedRuntime({capabilities:douyinManagedCapabilities,timeout:douyinTimeout,normalizeVideo:normalizeDouyinVideoRef,...deps.managed});
  const selected:PlatformRuntime=Object.freeze({...runtime,
    capabilities:()=>({...runtime.capabilities() as Record<string,unknown>,identityVariants:{'managed/default':managed.capabilities()},accountLifecycle:{activeProbe:true,localRevoke:true,interactiveLogin:true,loginTool:'account_login',loginActions:['start','status','cancel'],automaticCandidateImport:false}}),
    login:async()=>{await runDouyinInteractiveLogin();},
    forIdentity:(identity:ContentIdentity)=>{if(identity==='managed/default')return managed;if(identity==='anonymous')return selected;throw new AppError('invalid_argument','未知身份选择');},
    accountStatus:()=>managed.accountStatus(),bindingStatus:()=>managed.bindingStatus(),bindingDetail:managed.bindingDetail,revoke:()=>managed.revoke(),loginStatus:()=>managed.loginStatus(),
  });return selected;
}
export const douyinRuntime=createDouyinRuntime();
export const douyinContentAdapter=douyinRuntime.adapter;
