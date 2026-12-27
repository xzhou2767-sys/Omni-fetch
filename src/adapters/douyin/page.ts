import { errors, type Page, type Request, type Response } from 'playwright';
import { AppError } from '../../core/errors.js';
import type { Deadline } from '../../core/deadline.js';
import { classifyDouyinResponse, douyinResponseError } from './access.js';
import { redactDouyin } from './redaction.js';
import {requireDouyinOperationOwner} from './ownership.js';
import {scrollDouyinCommentTail} from './comment-scroll.js';

export interface DouyinCommentContinuation { version:1; kind:'comments'; contentId:string; offset:number; seed:unknown; seedCollectedAt:string }
export type DouyinNativeRequest = {kind:'detail';id:string;pageUrl:string;signal?:AbortSignal} | {kind:'comments';id:string;pageUrl:string;signal?:AbortSignal;continuation?:DouyinCommentContinuation} | {kind:'feed';pageUrl:string;signal?:AbortSignal} | {kind:'hot';id:string;pageUrl:string;signal?:AbortSignal};
export interface DouyinNativeBatch {
  json: unknown;
  source: {pageUrl:string;endpoint:string;collectedAt:string;requestParameters:Record<string,string>;identity:'anonymous';bootstrap?:{collectedAt:string;requestedCursor:0;nativeResponseCursor:number}};
  observation: {acceptedNativeBatches:number;ancillaryDetailRequests:number;blockedBusinessRequests:number;blockedMediaRequests:number;clientFrameRequests:number;bootstrapResponses:number;retainedBodyBytes:number;bodyRetentionCapBytes:number;limitations:string[]};
}
const DETAIL='/aweme/v1/web/aweme/detail/';
const COMMENTS='/aweme/v1/web/comment/list/';
const FEED='/aweme/v2/web/module/feed/';
const HOT='/aweme/v1/web/hot/search/list/';
const MAX_BODY=4*1024*1024;
function parameters(request:{url:string;postData?:string|null}):URLSearchParams{
  const query=new URL(request.url).searchParams;
  if(request.postData){let entries:Array<[string,string]>;try{const j=JSON.parse(request.postData) as Record<string,unknown>;entries=Object.entries(j).filter(([,v])=>typeof v==='string'||typeof v==='number').map(([k,v])=>[k,String(v)]);}catch{entries=[...new URLSearchParams(request.postData)];}for(const [k,v] of entries)if(!query.has(k))query.set(k,v);}
  return query;
}
export interface ReadRequest {url:string;method:string;resourceType:string;postData?:string|null;isSubframe?:boolean;frameScope?:'selected-main'|'child'|'unknown'}
/** Measured task endpoints only. Decisions are made BEFORE navigation/request dispatch.
 * It does not claim to understand unknown website side effects. */
export function createDouyinReadPolicy(focus:DouyinNativeRequest){
  let accepted=0,ancillary=0,blocked=0,media=0,bootstrap=0;
  const captured=new WeakSet<object>(),consumed=new WeakSet<object>();const clientFrames=new Set<string>();
  // Production always supplies explicit frame facts. Omitted facts keep the pure
  // policy helper compatible; they are never manufactured by requestFacts.
  const selectedMain=(r:ReadRequest)=>r.frameScope===undefined?!r.isSubframe:r.frameScope==='selected-main';
  const businessRequest=(r:ReadRequest)=>selectedMain(r)&&['xhr','fetch'].includes(r.resourceType);
  // Passive native initialization measured 2026-11-06 in a fresh anonymous page.
  // No challenge interaction, token construction, headed UI or borrowed profile.
  const frameUrls=new Set([
    'https://lf-rc1.yhgfb-cn-static.com/obj/rc-verifycenter/rmc-nocaptcha/1.0.0.52/index.html',
    'https://lf-zt.douyin.com/obj/uc-assets/zt/@byted/x-storage-web/4.0.5/dist/latest/index.html',
    'https://live.douyin.com/ucenter/security/storage-bridge/index.html',
  ]);
  const endpoint=focus.kind==='detail'?DETAIL:focus.kind==='comments'?COMMENTS:focus.kind==='hot'?HOT:FEED;
  const isFocus=(r:ReadRequest)=>{
    const u=new URL(r.url);if(!businessRequest(r)||u.username||u.password||u.origin!=='https://www.douyin.com'||u.pathname!==endpoint)return false;
    const q=parameters(r);
    if(focus.kind==='feed')return r.method==='POST'&&q.get('module_id')==='3003101';
    if(focus.kind==='hot')return r.method==='GET';
    return r.method==='GET'&&q.get('aweme_id')===focus.id&&(focus.kind!=='comments'||q.get('cursor')===String(focus.continuation?.offset??0));
  };
  const decide=(r:ReadRequest,originalRequest:object=r):boolean=>{
    const u=new URL(r.url);
    if(u.username||u.password){blocked++;return false;}
    if(['media','image'].includes(r.resourceType)||/\.(?:mp4|m4s|mp3|m3u8)(?:$|\?)/i.test(u.pathname)){media++;return false;}
    if(r.resourceType==='document'){
      if(r.method!=='GET'){blocked++;return false;}
      const location=u.origin+u.pathname;
      if(r.isSubframe&&r.method==='GET'&&frameUrls.has(location)&&!clientFrames.has(location)){clientFrames.add(location);return true;}
      const focusPath=focus.kind==='feed'?'/':'/video/'+focus.id;
      if(selectedMain(r)&&u.origin==='https://www.douyin.com'&&[focusPath,focusPath+'/'].includes(u.pathname))return true;
      blocked++;return false;
    }
    if(isFocus(r)){
      if(accepted>=1){blocked++;return false;}accepted++;captured.add(originalRequest);return true;
    }
    // The normal detail page must load its own focus to render the comment surface.
    if(focus.kind==='comments'&&businessRequest(r)&&u.origin==='https://www.douyin.com'&&u.pathname===DETAIL&&r.method==='GET'&&u.searchParams.get('aweme_id')===focus.id&&ancillary===0){ancillary++;return true;}
    // Known business paths cannot be disguised as static script/other resources.
    if(/^\/aweme\//i.test(u.pathname)){blocked++;return false;}
    if(['xhr','fetch','websocket','eventsource'].includes(r.resourceType)){
      // Only static runtime assets may cross this boundary. No account, IM, history,
      // unrelated feed, auth refresh or telemetry API is dispatched.
      if(r.method==='GET'&&/\.(?:js|css|wasm)(?:$|\?)/i.test(u.pathname)&&/\.(?:douyinstatic|douyincdn|byteimg)\.com$/.test(u.hostname))return true;
      blocked++;return false;
    }
    if(!['GET','HEAD'].includes(r.method)){blocked++;return false;}
    return ['script','stylesheet','font','manifest','other'].includes(r.resourceType);
  };
  const bootstrapResponse=(r:ReadRequest):string|undefined=>{
    if(focus.kind!=='comments'||!focus.continuation||bootstrap!==0)return;const u=new URL(r.url);
    if(businessRequest(r)&&!u.username&&!u.password&&u.origin==='https://www.douyin.com'&&u.pathname===COMMENTS&&r.method==='GET'&&u.searchParams.get('aweme_id')===focus.id&&u.searchParams.get('cursor')==='0'){bootstrap++;return JSON.stringify(focus.continuation.seed);}
    return;
  };
  const isCaptured=(r:ReadRequest,originalRequest:object=r)=>captured.has(originalRequest)&&isFocus(r);
  const consumeResponse=(r:ReadRequest,originalRequest:object=r)=>{if(!isCaptured(r,originalRequest)||consumed.has(originalRequest))return false;consumed.add(originalRequest);return true;};
  return {decide,bootstrapResponse,isCaptured,consumeResponse,endpoint,
    observation:()=>({acceptedNativeBatches:accepted,ancillaryDetailRequests:ancillary,blockedBusinessRequests:blocked,blockedMediaRequests:media,clientFrameRequests:clientFrames.size,bootstrapResponses:bootstrap})};
}
function requestFacts(r:Request,page:Page):ReadRequest{
 let frameScope:ReadRequest['frameScope']='unknown';
 try{const frame=r.frame();frameScope=frame===page.mainFrame()?'selected-main':frame.parentFrame()!==null?'child':'unknown';}catch{/* worker/detached/unknown is never selected-main */}
 return {url:r.url(),method:r.method(),resourceType:r.resourceType(),postData:r.postData(),isSubframe:frameScope==='child',frameScope};
}

/** One response; every original async SDK call AND handler belongs to the
 * driver's operation owner, including calls still pending after business data. */
export async function readDouyinNativeBatch(page:Page,focus:DouyinNativeRequest,deadline:Deadline):Promise<DouyinNativeBatch>{
 const owner=requireDouyinOperationOwner();deadline.remaining();if(focus.signal?.aborted)throw new AppError('timeout','抖音读取已取消');
 const policy=createDouyinReadPolicy(focus),maxBody=focus.kind==='hot'?512*1024:MAX_BODY;
 let seedReady!:()=>void;const seedObserved=new Promise<void>(r=>{seedReady=r;});
 let finished=false,resolve!:(v:DouyinNativeBatch)=>void,reject!:(e:unknown)=>void;
 const received=new Promise<DouyinNativeBatch>((r,j)=>{resolve=r;reject=j;});void received.catch(()=>{});
 const fail=(e:unknown)=>{if(!finished){finished=true;reject(e);}};
 let pageClosing:Promise<void>|undefined;const closePage=()=>pageClosing??=owner.cleanup(()=>page.close());
 const responseListener=(response:Response)=>{
  if(finished||owner.isStopped())return;
  const originalRequest=response.request();
  if(!policy.consumeResponse(requestFacts(originalRequest,page),originalRequest))return;
  void owner.handler(async()=>{try{
   if(response.status()===429)throw new AppError('rate_limited','抖音当前入口被限流');
   const length=Number(response.headers()['content-length']);if(Number.isFinite(length)&&length>maxBody)throw new AppError('parse_failed','抖音业务响应超过保留上限');
   let data:Buffer;
   try{data=await owner.work(()=>response.body());}catch(error){throw error instanceof AppError?error:new AppError(error instanceof errors.TimeoutError?'timeout':'network_error','抖音业务响应 body 读取失败');}
   deadline.remaining();if(focus.signal?.aborted)throw new AppError('timeout','抖音读取已取消');
   if(data.byteLength>maxBody)throw new AppError('parse_failed','抖音业务响应超过保留上限');
   const text=data.toString('utf8'),fact=classifyDouyinResponse({status:response.status(),contentType:response.headers()['content-type'],body:text});
   const error=douyinResponseError(fact);if(error)throw error;if(fact.kind!=='json')throw new AppError('parse_failed','抖音原生入口未返回业务JSON');
   const json=redactDouyin(JSON.parse(text) as unknown);deadline.remaining();
   const q=parameters(requestFacts(originalRequest,page));const requestParameters=Object.fromEntries(['aweme_id','cursor','count','module_id'].filter(k=>q.has(k)).map(k=>[k,q.get(k)!]));
   if(!finished&&!owner.isStopped()){finished=true;resolve({json,source:{pageUrl:redactDouyin(page.url()),endpoint:policy.endpoint,collectedAt:new Date().toISOString(),requestParameters,identity:'anonymous',...(focus.kind==='comments'&&focus.continuation?{bootstrap:{collectedAt:focus.continuation.seedCollectedAt,requestedCursor:0 as const,nativeResponseCursor:focus.continuation.offset}}:{})},observation:{...policy.observation(),retainedBodyBytes:data.byteLength,bodyRetentionCapBytes:maxBody,limitations:['仅保留本次目标业务响应；其它已阻断请求不是已读取批次','浏览器响应 body 保留上限见 bodyRetentionCapBytes，不是所有网络字节硬上限','不读取账户 profile、历史、IM；静态资源请求及平台未知副作用不作全知保证']}});}
  }catch(e){fail(e instanceof AppError?e:new AppError('parse_failed','抖音业务响应无法读取或解析'));}});
 };
 const routeHandler=(route:import('playwright').Route)=>owner.handler(async()=>{
  const abort=async()=>{try{await owner.cleanup(()=>route.abort());}catch{/* settled failure is observed, never an unowned p */}};
  if(finished||owner.isStopped()||focus.signal?.aborted){await abort();return;}
  try{deadline.remaining();const originalRequest=route.request(),facts=requestFacts(originalRequest,page);const seed=policy.bootstrapResponse(facts);
   if(seed!==undefined){await owner.work(()=>route.fulfill({status:200,contentType:'application/json',body:seed}));seedReady();return;}
   if(policy.decide(facts,originalRequest))await owner.work(()=>route.continue());else await abort();
  }catch(e){if(!finished&&!owner.isStopped())fail(e instanceof AppError?e:new AppError('network_error','抖音任务请求未能完成'));await abort();}
 });
 const abort=()=>{fail(new AppError('timeout','抖音读取已取消'));void closePage().catch(()=>{});};let timer:NodeJS.Timeout|undefined;
 try{
  page.on('response',responseListener);await owner.work(()=>page.route('**/*',routeHandler));focus.signal?.addEventListener('abort',abort,{once:true});
  timer=setTimeout(()=>{fail(new AppError('timeout','等待抖音目标业务批次超时'));void closePage().catch(()=>{});},deadline.remaining());
  try{const response=await owner.work(()=>page.goto(focus.pageUrl,{waitUntil:'domcontentloaded',timeout:deadline.remaining()}));if(response?.status()===429)throw new AppError('rate_limited','抖音页面被限流');}
  catch(e){if(!finished)fail(e instanceof AppError?e:new AppError(e instanceof errors.TimeoutError?'timeout':'network_error',e instanceof errors.TimeoutError?'抖音目标页面导航超时':'抖音目标页面导航失败'));}
  if(focus.kind==='comments'&&focus.continuation&&!finished){
   void owner.handler(async()=>{try{
    await Promise.race([seedObserved,received.then(()=>{},()=>{})]);if(finished||owner.isStopped())return;
    const seed=focus.continuation!.seed as {comments?:Array<{cid?:string}>},tailId=seed.comments?.at(-1)?.cid;
    if(typeof tailId!=='string'||!/^\d{1,32}$/.test(tailId))throw new AppError('parse_failed','评论恢复缺少可绑定的原生尾行');
    const input={id:focus.id,tailId,act:false};
    while(!finished&&!owner.isStopped()){
     const state=await owner.work(()=>page.evaluate(scrollDouyinCommentTail,input));
     if(state.reason==='observed-challenge')throw new AppError('risk_control','评论页面要求人工验证');
     if(!state.ready&&!['tail-not-rendered','scroll-owner-not-ready'].includes(state.reason))throw new AppError('parse_failed','评论原生尾行或文档归属无法核对');
     if(state.ready){const action=await owner.work(()=>page.evaluate(scrollDouyinCommentTail,{...input,act:true}));if(!action.scrolled)throw new AppError('parse_failed','评论原生尾行归属已改变');break;}
     await owner.work(()=>page.waitForTimeout(Math.min(100,deadline.remaining())));
    }
   }catch(error){if(!finished&&!owner.isStopped())fail(error instanceof AppError?error:new AppError('parse_failed','本地评论恢复后未能确认原生容器'));}});
  }
  if(!finished&&!owner.isStopped())void owner.handler(async()=>{try{const handle=await owner.work(()=>page.waitForFunction(()=>/验证码|安全验证/.test(document.title),undefined,{timeout:deadline.remaining()}));await owner.cleanup(()=>handle.dispose());fail(new AppError('risk_control','抖音页面要求安全验证；不尝试绕过'));}catch{/* original wait p and callback are still tracked */}});
  return await received;
 }finally{
  finished=true;if(timer)clearTimeout(timer);focus.signal?.removeEventListener('abort',abort);page.off('response',responseListener);
  // Do not await route/handler p here before the browser can close: that would
  // deadlock uncooperative SDK calls. Driver closes resource then joins SAME owner.
  await closePage();
 }
}
