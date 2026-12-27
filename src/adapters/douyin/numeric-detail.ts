import {createHash,randomBytes} from 'node:crypto';
import {errors,type Page,type Request,type Response,type Route,type CDPSession} from 'playwright';
import {AppError} from '../../core/errors.js';
import type {Deadline} from '../../core/deadline.js';
import type {DouyinNativeBatch} from './page.js';
import {requireDouyinOperationOwner} from './ownership.js';
import {redactDouyin} from './redaction.js';
import {assertDouyinUnrestrictedVideo} from './live-photo.js';

const ORIGIN='https://www.douyin.com',DETAIL='/aweme/v1/web/aweme/detail/',CAP=4*1024*1024;
const PASSIVE=new Set(['https://lf-rc1.yhgfb-cn-static.com/obj/rc-verifycenter/rmc-nocaptcha/1.0.0.52/index.html','https://lf-zt.douyin.com/obj/uc-assets/zt/@byted/x-storage-web/4.0.5/dist/latest/index.html','https://live.douyin.com/ucenter/security/storage-bridge/index.html']);
const validId=(id:unknown):id is string=>typeof id==='string'&&/^\d{15,25}$/.test(id);
function safeQuery(u:URL):boolean{
 const entries=[...u.searchParams];let cookie=false;
 return u.href.length<=8192&&entries.length<=64&&entries.every(([key,value])=>{
  if(u.searchParams.getAll(key).length!==1||/%|[\u0000-\u001f]/.test(key))return false;
  const k=key.toLowerCase().replace(/[_-]/g,'');
  if(k==='cookieenabled'){if(cookie)return false;cookie=true;return ['0','1','true','false'].includes(value);}
  if(['mstoken','abogus','xbogus'].includes(k))return true;
  return !/token|cookie|authorization|credential|password|csrf|ticket|session|authentication|secret|bearer|passport|^s?sid|^uidtt|^nmh|^(?:uid|userid|secuid|secuserid|targetuid|targetuserid|accountid|account|actorid|profileid|action|publish|delete|follow|like)$/.test(k);
 });
}
export interface NumericDetailRequestFacts {url:string;method:string;resourceType:string;bodyAbsent:boolean;frame:'main'|'child'|'other'|'unknown';navigation:boolean;redirectedFromSelectedVideo:boolean}
/** The initial route is always the existing default video entry. A same-ID note
 * document is admitted only when the platform actually navigates there. */
export function createDouyinNumericDetailScope(id:string){
 if(!validId(id))throw new AppError('invalid_argument','作品ID无效');
 const documents=new WeakMap<object,{kind:'video'|'note';status?:number}>(),details=new WeakSet<object>(),passive=new Set<string>();let video=0,note=0,detail=0,rendered=0,firstVideo200=false,blocked=0,media=0,staticRequests=0;
 const reject=()=>{blocked++;return {allow:false,kind:'blocked' as const};};
 return {
  decide(f:NumericDetailRequestFacts,original:object):{allow:boolean;kind:'document'|'detail'|'passive'|'static'|'blocked'}{
   let u:URL;try{u=new URL(f.url);}catch{return reject();}
   if(u.protocol!=='https:'||u.username||u.password||u.port||u.hash||f.method!=='GET'||!f.bodyAbsent||!['main','child'].includes(f.frame)||!safeQuery(u))return reject();
   if(['image','media'].includes(f.resourceType)){media++;return reject();}
   if(f.resourceType==='document'){
    if(f.frame==='child'){const key=u.origin+u.pathname;if(!PASSIVE.has(key)||passive.has(key))return reject();passive.add(key);return {allow:true,kind:'passive'};}
    if(u.origin!==ORIGIN||u.search||!f.navigation||documents.has(original))return reject();
    if(['/video/'+id,'/video/'+id+'/'].includes(u.pathname)){if(video>=2||note||video===1&&!firstVideo200)return reject();video++;documents.set(original,{kind:'video'});return {allow:true,kind:'document'};}
    if(['/note/'+id,'/note/'+id+'/'].includes(u.pathname)){if(!video||note||!firstVideo200&&!f.redirectedFromSelectedVideo)return reject();note++;documents.set(original,{kind:'note'});return {allow:true,kind:'document'};}
    return reject();
   }
   if(u.origin===ORIGIN&&u.pathname===DETAIL&&f.frame==='main'&&['xhr','fetch'].includes(f.resourceType)&&video>0&&detail===0&&u.searchParams.getAll('aweme_id').length===1&&u.searchParams.get('aweme_id')===id){detail++;details.add(original);return {allow:true,kind:'detail'};}
   let decoded:string;try{decoded=decodeURIComponent(u.pathname);}catch{return reject();}
   if(/(?:^|[^a-z0-9])(?:aweme|api|im|history|user|passport|login|signin|account|notification|message|comment|favorite|follow|like|publish|payment|pay|drm|settings|auth|verify|captcha|challenge)(?:[^a-z0-9]|$)/i.test(decoded))return reject();
   if(!['script','stylesheet','font'].includes(f.resourceType)||!/\.(?:m?js|css|woff2?|ttf|otf|wasm)$/i.test(u.pathname))return reject();staticRequests++;return {allow:true,kind:'static'};
  },
  headers(original:object,status:number){const d=documents.get(original);if(!d||d.status!==undefined)return;d.status=status;if(d.kind==='video'&&status===200)firstVideo200=true;if(status===200)rendered++;},
  isDetail:(r:object)=>details.has(r),epoch:()=>rendered,
  observation:()=>({mainDocuments:video+note,videoDocuments:video,naturalNoteDocuments:note,detailRequests:detail,renderedDocuments:rendered,passiveFrames:passive.size,staticRequests,blockedRequests:blocked,blockedMediaRequests:media}),
 };
}
export interface NumericDetailNetworkRequest {url:string;method:string;frameId:string;loaderId:string;requestId:string;documentURL:string}
export interface NumericDetailOriginalSource {entryUrl:string;epoch:number;token:string;loaderId:string;requestId:string}
export function bindDouyinNumericDetailSource(input:{id:string;requestUrl:string;requests:NumericDetailNetworkRequest[];frameId:string;currentLoaderId:string;dispatch:{token:unknown;name:unknown};epoch:number;prefix:string}):NumericDetailOriginalSource|null{
 const {id,epoch,prefix,dispatch}=input;
 if(!validId(id)||!Number.isInteger(epoch)||epoch<1||epoch>3||typeof dispatch.token!=='string'||!dispatch.token.startsWith(prefix+epoch+':')||dispatch.name!==prefix+epoch)return null;
 const matches=input.requests.filter(r=>r.url===input.requestUrl&&r.method==='GET'&&r.frameId===input.frameId&&!!r.loaderId&&r.loaderId===input.currentLoaderId&&!!r.requestId);if(matches.length!==1)return null;const selected=matches[0]!;
 let entry:URL;try{entry=new URL(selected.documentURL);}catch{return null;}
 if(entry.origin!==ORIGIN||entry.username||entry.password||entry.search||entry.hash||!['/video/'+id,'/video/'+id+'/','/note/'+id,'/note/'+id+'/'].includes(entry.pathname))return null;
 return {entryUrl:ORIGIN+entry.pathname,epoch,token:dispatch.token,loaderId:selected.loaderId,requestId:selected.requestId};
}
/** Uses a host nonce only to distinguish actual new documents. Never promotes a
 * foreign window.name or a same-document path change into a new document. */
export function installDouyinNumericDetailMarker({key,prefix}:{key:string;prefix:string}):void{
 if(window!==window.top)return;const old=window.name,epoch=old===''?1:old===prefix+'1'?2:old===prefix+'2'?3:0;if(!epoch)return;
 window.name=prefix+epoch;if(window.name!==prefix+epoch)return;Object.defineProperty(globalThis,key,{value:prefix+epoch+':'+crypto.randomUUID(),writable:false,configurable:false});
}
/** Only the measured native image representation is newly admitted. Unknown
 * visibility/type stays unsupported; this does not change old video mapping. */
export function assertDouyinNumericNoteNative(input:unknown,id:string):void{
 const value=input as {status_code?:unknown;aweme_detail?:Record<string,unknown>};const native=value?.aweme_detail;
 if(value?.status_code!==0||!native||native.aweme_id!==id)throw new AppError('parse_failed','图文原生目标或业务状态不匹配');
 const status=native.status as Record<string,unknown>|undefined,series=native.series_info as Record<string,unknown>|undefined,video=native.video as Record<string,unknown>|undefined;
 const yes=(value:unknown)=>value===true||value===1,record=(value:unknown):Record<string,unknown>=>!!value&&typeof value==='object'&&!Array.isArray(value)?value as Record<string,unknown>:{};
 if(native.aweme_type!==68||typeof native.desc!=='string'||!Array.isArray(native.images)||native.images.length===0||native.images.length>100)throw new AppError('unsupported','图文原生类型或正文图片清单未获支持');
 for(const image of native.images)assertDouyinUnrestrictedVideo(record(image).video);
 if(status?.private_status!==0||status.is_delete!==false||status.is_prohibited!==false||native.pc_need_login!==false||status.part_see!==undefined&&status.part_see!==0||status.in_reviewing===true||yes(native.is_private)||yes(native.is_friend_limit)||yes(native.is_paid)||yes(native.is_charge)||yes(native.is_drm)||yes(series?.is_charge_series)||yes(record(series?.rights_info).has_paid)||yes(video?.has_drm)||yes(video?.is_drm)||yes(video?.hasDrm)||yes(video?.isDrm)||Object.keys(record(video?.drm_info)).length>0)throw new AppError('unsupported','图文公开可见性不足或存在受限标志');
}
function facts(r:Request,page:Page,id:string):NumericDetailRequestFacts{
 let frame:NumericDetailRequestFacts['frame']='unknown',redirectedFromSelectedVideo=false,bodyAbsent=false;
 try{const f=r.frame();frame=f.page()!==page?'other':f===page.mainFrame()?'main':'child';const previous=r.redirectedFrom();if(previous){const u=new URL(previous.url());redirectedFromSelectedVideo=u.origin===ORIGIN&&!u.username&&!u.password&&!u.search&&!u.hash&&['/video/'+id,'/video/'+id+'/'].includes(u.pathname);}}catch{}
 try{const b=r.postDataBuffer();bodyAbsent=b===null||b.length===0;}catch{}
 return {url:r.url(),method:r.method(),resourceType:r.resourceType(),frame,bodyAbsent,navigation:r.isNavigationRequest(),redirectedFromSelectedVideo};
}
export interface DouyinNumericDetailBatch extends DouyinNativeBatch {
 source:DouyinNativeBatch['source']&{originalDocument:{epoch:number;loaderSha256:string;binding:'original-request-response-main-frame-loader'}};
 observation:DouyinNativeBatch['observation']&{documentScope:ReturnType<ReturnType<typeof createDouyinNumericDetailScope>['observation']>;imageBytesRead:false};
}
/** One actual API batch. No type guess, manual note goto, second fetch or route
 * cache. Source is the dispatch document, even if the normal UI later navigates. */
export async function readDouyinNumericDetail(page:Page,id:string,deadline:Deadline,signal?:AbortSignal):Promise<DouyinNumericDetailBatch>{
 if(!validId(id))throw new AppError('invalid_argument','作品ID无效');
 const owner=requireDouyinOperationOwner(),scope=createDouyinNumericDetailScope(id),main=page.mainFrame(),marker={key:'__omni_numeric_detail_'+randomBytes(12).toString('hex'),prefix:'omni-numeric-detail-'+randomBytes(16).toString('hex')+':'},requests:NumericDetailNetworkRequest[]=[],responses=new Map<string,{loaderId:string;frameId:string;url:string;status:number}>(),sources=new WeakMap<Request,NumericDetailOriginalSource>();
 let cdp:CDPSession|undefined,frameId='',done=false,failure:AppError|undefined,closing:Promise<void>|undefined,timer:NodeJS.Timeout|undefined;
 const active=()=>{deadline.remaining();if(done||owner.isStopped()||signal?.aborted)throw new AppError('timeout','抖音数值详情读取已停止');if(failure)throw failure;};
 const work=<T>(factory:()=>Promise<T>|T):Promise<T>=>owner.work(()=>{active();return factory();}).then(v=>{active();return v;});
 const closePage=()=>closing??=owner.cleanup(()=>page.close()).catch(()=>{throw new AppError('internal','数值详情页面关闭未确认');});
 let resolve!:(v:DouyinNumericDetailBatch)=>void,reject!:(e:AppError)=>void;const received=new Promise<DouyinNumericDetailBatch>((a,b)=>{resolve=a;reject=b;});void received.catch(()=>{});
 const fail=(e:AppError)=>{if(!done){failure??=e;reject(failure);}};
 const abort=()=>{fail(new AppError('timeout','抖音数值详情读取已取消'));void closePage().catch(()=>{});};
 const snapshot=()=>page.evaluate(({key})=>({token:(globalThis as unknown as Record<string,unknown>)[key],name:window.name}),marker);
 const routeHandler=(route:Route)=>owner.handler(async()=>{
  const stop=()=>owner.cleanup(()=>route.abort()).catch(()=>{});
  try{active();const r=route.request(),f=facts(r,page,id),decision=scope.decide(f,r);if(!decision.allow){await stop();return;}
   if(decision.kind==='detail'){
    const dispatch=await work(snapshot),tree=(await work(()=>cdp!.send('Page.getFrameTree'))).frameTree.frame;
    const source=bindDouyinNumericDetailSource({id,requestUrl:r.url(),requests,frameId,currentLoaderId:tree.id===frameId?tree.loaderId:'',dispatch,epoch:scope.epoch(),prefix:marker.prefix});if(!source){fail(new AppError('parse_failed','详情请求的原始文档来源无法核对'));await stop();return;}sources.set(r,source);
   }
   await work(()=>route.continue());
  }catch(error){if(!done&&!failure)fail(error instanceof AppError?error:new AppError('network_error','数值详情请求未完成'));await stop();}
 });
 const onResponse=(response:Response)=>{void owner.handler(async()=>{
  if(done||failure||owner.isStopped())return;
  try{const r=response.request(),f=facts(r,page,id);if(f.frame!=='main')return;scope.headers(r,response.status());if(!scope.isDetail(r))return;
   const original=sources.get(r);if(!original||response.fromServiceWorker()||response.status()!==200)throw new AppError('parse_failed','详情响应来源或状态未成立');
   const declared=Number(response.headers()['content-length']);if(Number.isFinite(declared)&&declared>CAP)throw new AppError('parse_failed','详情响应超过保留上限');
   let body:Buffer;try{body=await work(()=>response.body());}catch(error){throw error instanceof AppError?error:new AppError(error instanceof errors.TimeoutError?'timeout':'network_error','详情响应原始body读取未完成');}if(body.length>CAP)throw new AppError('parse_failed','详情响应超过保留上限');
   const network=responses.get(original.requestId);if(!network||network.loaderId!==original.loaderId||network.frameId!==frameId||network.url!==r.url()||network.status!==response.status())throw new AppError('parse_failed','详情响应不能绑定原请求文档');
   let native:unknown;try{native=JSON.parse(body.toString('utf8'));}catch{throw new AppError('parse_failed','详情响应不是完整JSON');}
   const value=native as {status_code?:unknown;aweme_detail?:{aweme_id?:unknown}};if(!value||value.status_code!==0||value.aweme_detail?.aweme_id!==id)throw new AppError('parse_failed','详情原生ID或业务状态不匹配');
   const detail=value.aweme_detail as Record<string,unknown>;if(detail.aweme_type===68||Array.isArray(detail.images)&&detail.images.length>0)assertDouyinNumericNoteNative(native,id);
   active();const documentScope=scope.observation(),json=redactDouyin(native),collectedAt=new Date().toISOString();
   resolve({json,source:{pageUrl:original.entryUrl,endpoint:DETAIL,collectedAt,requestParameters:{aweme_id:id},identity:'anonymous',originalDocument:{epoch:original.epoch,loaderSha256:createHash('sha256').update(original.loaderId).digest('hex'),binding:'original-request-response-main-frame-loader'}},observation:{acceptedNativeBatches:1,ancillaryDetailRequests:0,blockedBusinessRequests:documentScope.blockedRequests,blockedMediaRequests:documentScope.blockedMediaRequests,clientFrameRequests:documentScope.passiveFrames,bootstrapResponses:0,retainedBodyBytes:body.length,bodyRetentionCapBytes:CAP,documentScope,imageBytesRead:false,limitations:['one original native detail response from the dispatch document; later natural same-ID routing does not rename its source','CDP request/response loader+frame and live dispatch marker bind original source; opaque query/signature values stay internal','response retention cap is not a bound on total network/transient browser allocation','image bytes/display/decoding not tested; static initialization and unknown platform side effects are not attested absent']}});
  }catch(error){fail(error instanceof AppError?error:new AppError('parse_failed','数值详情响应无法完整读取或核对'));}
 });};
 try{
  active();signal?.addEventListener('abort',abort,{once:true});cdp=await work(()=>page.context().newCDPSession(page));
  cdp.on('Network.requestWillBeSent',p=>{if(done||requests.length>=8)return;try{const u=new URL(p.request.url);if(u.origin===ORIGIN&&u.pathname===DETAIL&&u.href.length<=8192&&u.searchParams.getAll('aweme_id').length===1&&u.searchParams.get('aweme_id')===id&&p.request.method==='GET'&&p.frameId===frameId)requests.push({requestId:p.requestId,loaderId:p.loaderId,frameId:p.frameId,url:p.request.url,method:p.request.method,documentURL:p.documentURL});}catch{}});
  cdp.on('Network.responseReceived',p=>{if(!done&&typeof p.frameId==='string'&&requests.some(r=>r.requestId===p.requestId))responses.set(p.requestId,{loaderId:p.loaderId,frameId:p.frameId,url:p.response.url,status:p.response.status});});
  await work(()=>cdp!.send('Page.enable'));await work(()=>cdp!.send('Network.enable'));frameId=(await work(()=>cdp!.send('Page.getFrameTree'))).frameTree.frame.id;
  page.on('response',onResponse);await work(()=>page.addInitScript(installDouyinNumericDetailMarker,marker));await work(()=>page.route('**/*',routeHandler));
  timer=setTimeout(()=>{fail(new AppError('timeout','等待数值详情原生响应超时'));void closePage().catch(()=>{});},deadline.remaining());
  try{await work(()=>page.goto(ORIGIN+'/video/'+id,{waitUntil:'domcontentloaded',timeout:deadline.remaining()}));}
  catch(error){if(!/interrupted by another navigation|net::ERR_ABORTED/i.test(error instanceof Error?error.message:''))fail(error instanceof AppError?error:new AppError('network_error','数值详情页面导航未完成'));}
  if(!failure)void owner.handler(async()=>{try{const handle=await work(()=>page.waitForFunction(()=>/验证码|安全验证/.test(document.title)?'challenge':Array.from(document.querySelectorAll('[data-e2e="login-modal"],[data-e2e="login-dialog"]')).some(e=>{const r=e.getBoundingClientRect();return r.width>0&&r.height>0;})?'login':false,undefined,{timeout:deadline.remaining()}));const restriction=await work(()=>handle.jsonValue());await owner.cleanup(()=>handle.dispose());fail(new AppError(restriction==='login'?'login_required':'risk_control','详情页面要求登录或验证；未继续'));void closePage().catch(()=>{});}catch{/* original waiter remains owned until page shutdown */}});
  const result=await received;active();return result;
 }finally{
  done=true;if(timer)clearTimeout(timer);signal?.removeEventListener('abort',abort);page.off('response',onResponse);
  if(cdp)await owner.cleanup(()=>cdp!.detach()).catch(()=>{});
  await closePage();
  if(signal?.aborted||owner.isStopped())throw new AppError('timeout','数值详情读取已取消');deadline.remaining();
 }
}
