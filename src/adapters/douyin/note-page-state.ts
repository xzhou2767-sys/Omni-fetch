import {randomBytes} from 'node:crypto';
import {errors,type Page,type Request,type Response,type Route} from 'playwright';
import type {Deadline} from '../../core/deadline.js';
import {AppError} from '../../core/errors.js';
import type {Attachment,ContentV2,SourceV2} from '../../core/contract-v2.js';
import type {MediaStats} from '../../core/types.js';
import {requireDouyinOperationOwner} from './ownership.js';
import {redactDouyin} from './redaction.js';
import {assertDouyinUnrestrictedVideo} from './live-photo.js';

const ORIGIN='https://www.douyin.com';
const DETAIL='/aweme/v1/web/aweme/detail/';
export const DOUYIN_NOTE_STATE_BYTES=1024*1024;
type Native=Record<string,unknown>;
const record=(v:unknown):Native=>v!==null&&typeof v==='object'&&!Array.isArray(v)?v as Native:{};
const nonempty=(v:unknown):string|undefined=>typeof v==='string'&&v.length>0?v:undefined;
const validId=(id:unknown):id is string=>typeof id==='string'&&/^\d{15,25}$/.test(id);
const nativeUrl=(v:unknown):string|undefined=>{if(typeof v!=='string')return;try{const u=new URL(v);if(u.protocol==='https:'&&!u.username&&!u.password)return v;}catch{/* missing/unsafe native candidate remains in raw */}return;};
export const DOUYIN_NOTE_LIMITATIONS=[
 'camelCase page_state from own-data React descendants of one current visible note-detail root; not an XHR or invented snake-case envelope',
 'description matched in the same rendered root; image inventory order/ownership comes from the exact target object, not individual DOM image URL matches',
 'ordinary page-world reflection can execute Proxy traps/replaced intrinsics; no pure or zero application-side-effect guarantee',
 'image URLs are observed candidates; this production operation does not read image bytes, decode pixels, download, or verify every image display',
 'target JSON retention is bounded; transient SDK/DOM/reflection allocation, CPU and total browser network bytes are not hard-capped',
];

/** Exact known camel page-state fields. Missing visibility is not a public proof. */
export function mapDouyinNotePageState(input:unknown,id:string):{content:ContentV2;attachments:Attachment[];limitations:string[]}{
 if(!validId(id))throw new AppError('invalid_argument','图文目标必须为原生作品ID字符串');
 const value=record(input);if(value.awemeId!==id)throw new AppError('parse_failed','图文状态的原生作品ID与请求不一致');
 const status=record(value.status),video=record(value.video),series=record(value.seriesInfo);
 const no=(v:unknown)=>v===false||v===0;
 if(!no(value.isPrivate)||!no(value.isFriendLimit)||!no(value.pcNeedLogin)||status.privateStatus!==0||status.isDelete!==false||status.isProhibited!==false||series.isChargeSeries===1||series.isChargeSeries===true||video.hasDrm===true||video.isDrm===true)throw new AppError('unsupported','图文正常公开可见性不足或存在受限标志；未返回目标原料');
 if(value.awemeType!==68||typeof value.desc!=='string'||!Array.isArray(value.images)||value.images.length===0)throw new AppError('unsupported','当前图文状态类型或正文/图片清单未获支持');
 if(value.images.length>100)throw new AppError('parse_failed','图文图片清单超过当前保留范围');
 for(const image of value.images)assertDouyinUnrestrictedVideo(record(image).video);
 const limitations=[...DOUYIN_NOTE_LIMITATIONS],owner={platform:'douyin',id};
 const attachments=value.images.map((entry,index):Attachment=>{
  const image=record(entry),uri=nonempty(image.uri),urls=Array.isArray(image.urlList)?image.urlList:[],url=urls.map(nativeUrl).find((v):v is string=>v!==undefined);
  if(!uri)limitations.push('image native attachment identity absent at images['+index+']; no index identity invented');
  if(!url)limitations.push('image URL not observed at images['+index+'].urlList');
  if(image.video!==undefined&&image.video!==null)limitations.push('embedded image video representation retained in raw, not independently interpreted at images['+index+']');
  return {type:'image',...(uri?{ref:{content:owner,id:uri}}:{}),...(url?{url}:{}),raw:entry};
 });
 const author=nonempty(record(value.authorInfo).nickname),title=nonempty(value.itemTitle),stats:MediaStats={};
 for(const [key,field]of [['play','playCount'],['like','diggCount'],['favorite','collectCount'],['share','shareCount'],['reply','commentCount']]as const){const count=record(value.stats)[field];if(typeof count==='number'&&Number.isFinite(count)&&count>=0)stats[key]=count;}
 let publishedAt:string|undefined;const time=value.createTime;if(typeof time==='number'&&Number.isInteger(time)&&time>0){const date=new Date(time*1000);if(Number.isFinite(date.getTime()))publishedAt=date.toISOString();}
 if(!author)limitations.push('public author nickname missing in acquired authorInfo');
 if(!publishedAt)limitations.push('native publication time missing or invalid; not synthesized');
 const content:ContentV2={ref:owner,type:'image',url:ORIGIN+'/note/'+id,text:value.desc,...(title?{title}:{}),...(author?{author}:{}),...(publishedAt?{publishedAt}:{}),...(Object.keys(stats).length?{stats}:{}),...(attachments[0]?.url?{coverUrl:attachments[0].url}:{}),attachments,raw:input};
 return {content,attachments,limitations};
}

export interface DouyinNoteRequestFacts {url:string;method:string;resourceType:string;bodyAbsent:boolean;frame:'selected-main'|'selected-child'|'other'|'unknown'}
export function createDouyinNoteScope(id:string){
 if(!validId(id))throw new AppError('invalid_argument','无效图文作品ID');
 const passive=new Set([
  'https://lf-rc1.yhgfb-cn-static.com/obj/rc-verifycenter/rmc-nocaptcha/1.0.0.52/index.html',
  'https://lf-zt.douyin.com/obj/uc-assets/zt/@byted/x-storage-web/4.0.5/dist/latest/index.html',
  'https://live.douyin.com/ucenter/security/storage-bridge/index.html',
 ]),seenPassive=new Set<string>(),documents=new WeakMap<object,number>(),headers=new WeakSet<object>();
 let main=0,first200=false,currentStatus:number|undefined;
 const counts={mainDocuments:0,detailRequests:0,passiveFrames:0,staticRequests:0,blockedRequests:0};
 const safeQuery=(u:URL,detail=false)=>{
  const entries=[...u.searchParams];if(u.href.length>8192||entries.length>(detail?64:32))return false;
  let cookieFlag=false;return entries.every(([key,value])=>{
   if(detail&&key.toLowerCase()==='cookie_enabled'){if(cookieFlag||!['true','false','0','1'].includes(value))return false;cookieFlag=true;return true;}
   const k=key.toLowerCase().replace(/[^a-z0-9]/g,'');
   if(['mstoken','abogus','xbogus'].includes(k))return true;
   return !/%|[\u0000-\u001f]/.test(key)&&!/(?:token|cookie|authorization|credential|password|passwd|csrf|ticket|session|authentication|apikey|accesskey|secret|bearer|passportassistuser)/.test(k)&&!/^(?:s?sid|uidtt|nmh)/.test(k)&&!/^(?:delete|follow|like|publish|action)$/.test(k);
  });
 };
 const reject=(fatal=false)=>{counts.blockedRequests++;return {allow:false,kind:'blocked' as const,fatal};};
 return {
  decide(f:DouyinNoteRequestFacts,original:object):{allow:boolean;kind:'document'|'detail'|'passive'|'static'|'blocked';fatal?:boolean}{
   let u:URL;try{u=new URL(f.url);}catch{return reject(true);}
   if(u.protocol!=='https:'||u.username||u.password||u.port||u.hash||f.method!=='GET'||!f.bodyAbsent)return reject();
   if(f.frame!=='selected-main'&&f.frame!=='selected-child')return reject(f.resourceType==='document');
   if(f.resourceType==='document'){
    if(f.frame==='selected-child'){const key=u.origin+u.pathname;if(!passive.has(key)||seenPassive.has(key)||!safeQuery(u))return reject();seenPassive.add(key);counts.passiveFrames++;return {allow:true,kind:'passive'};}
    if(u.origin!==ORIGIN||!['/note/'+id,'/note/'+id+'/'].includes(u.pathname)||u.search||main>=2||main===1&&!first200||documents.has(original))return reject(true);
    documents.set(original,++main);counts.mainDocuments=main;currentStatus=undefined;return {allow:true,kind:'document'};
   }
   if(u.origin===ORIGIN&&u.pathname===DETAIL){
    if(f.frame!=='selected-main'||!['xhr','fetch'].includes(f.resourceType)||u.searchParams.getAll('aweme_id').length!==1||u.searchParams.get('aweme_id')!==id||!safeQuery(u,true))return reject();
    if(main<1||counts.detailRequests>=2)return reject();counts.detailRequests++;return {allow:true,kind:'detail'};
   }
   let pathname:string;try{pathname=decodeURIComponent(u.pathname);}catch{return reject();}
   if(/(?:^|[^a-z0-9])(?:aweme|api|im|history|user|passport|login|signin|account|notification|message|comment|favorite|follow|like|publish|payment|pay|drm|settings|auth)(?:[^a-z0-9]|$)/i.test(pathname))return reject();
   const type=['script','stylesheet','font'].includes(f.resourceType)||['xhr','fetch','other'].includes(f.resourceType)&&/\.wasm$/i.test(u.pathname);
   if(!type||!safeQuery(u)||!/\.(?:m?js|css|woff2?|ttf|otf|wasm)$/i.test(u.pathname))return reject();counts.staticRequests++;return {allow:true,kind:'static'};
  },
  documentHeaders(original:object,status:number,selectedMain:boolean){const epoch=documents.get(original);if(!epoch||headers.has(original)||!selectedMain)return;headers.add(original);if(epoch===1&&status===200)first200=true;if(epoch===main)currentStatus=status;return epoch;},
  epoch:()=>main,currentStatus:()=>currentStatus,observation:()=>({...counts,firstSelectedHttp200:first200}),
 };
}

interface BrowserNoteInput {target:string;marker:string;maxBytes:number}
interface BrowserNoteResult {reason:'ready'|'pending'|'login'|'challenge'|'wrong-target'|'limited';token:string|null;rootCount:number;targetText?:string;descriptionMatched?:boolean;records?:number;copiedNodes?:number}
/** Serialized browser function. Local page reflection is bounded observation,
 * not a pure/Proxy-isolation claim. Unknown data never leaves the target subtree. */
export function inspectDouyinNoteState(input:BrowserNoteInput):BrowserNoteResult{
 const {target,marker,maxBytes}=input;
 const own=(o:object,k:PropertyKey):unknown=>{try{const d=Object.getOwnPropertyDescriptor(o,k);return d&&Object.hasOwn(d,'value')?d.value:undefined;}catch{return undefined;}};
 const token=typeof own(globalThis,marker)==='string'?own(globalThis,marker) as string:null;
 const url=new URL(location.href);if(url.origin!=='https://www.douyin.com'||!['/note/'+target,'/note/'+target+'/'].includes(url.pathname)||url.search||url.hash)return {reason:'wrong-target',token,rootCount:0};
 const visible=(e:Element)=>{const r=e.getBoundingClientRect();return r.width>0&&r.height>0;};
 if(document.title.trim()==='验证码中间页')return {reason:'challenge',token,rootCount:0};
 if(Array.from(document.querySelectorAll('[data-e2e="login-modal"],[data-e2e="login-dialog"]')).some(visible))return {reason:'login',token,rootCount:0};
 const roots=Array.from(document.querySelectorAll('[data-e2e="note-detail"]')).filter(visible);
 if(roots.length!==1||document.readyState==='loading')return {reason:'pending',token,rootCount:roots.length};
 const root=roots[0]!,seen=new Set<object>();let records=0,nodes=0,limited=false,found:Record<string,unknown>|undefined;
 const clone=(v:unknown,depth=0):unknown=>{
  if(++nodes>16000||depth>24)throw Error('copy-budget');if(v===null||typeof v==='boolean'||typeof v==='number')return v;
  if(typeof v==='string'){if(v.length>maxBytes)throw Error('string-budget');return v;}
  if(typeof v!=='object')return undefined;const keys=Reflect.ownKeys(v);if(keys.length>4096)throw Error('copy-keys');
  const out:Record<string,unknown>=Array.isArray(v)?[] as unknown as Record<string,unknown>:Object.create(null) as Record<string,unknown>;Object.setPrototypeOf(out,null);
  for(const key of keys)if(typeof key==='string'&&key!=='length'){const value=clone(own(v,key),depth+1);if(value!==undefined)Object.defineProperty(out,key,{value,enumerable:true,writable:true,configurable:true});}return out;
 };
 const walk=(v:unknown,depth=0):void=>{
  if(found||v===null||typeof v!=='object'||seen.has(v))return;if(++records>6000||depth>20){limited=true;return;}seen.add(v);
  if(own(v,'awemeId')===target){try{found=clone(v) as Record<string,unknown>;}catch{limited=true;}return;}
  let keys:PropertyKey[];try{keys=Reflect.ownKeys(v);}catch{return;}if(keys.length>128){limited=true;return;}
  for(const key of keys)if(typeof key==='string'&&!['return','_owner','stateNode','alternate','dependencies'].includes(key))walk(own(v,key),depth+1);
 };
 const descendants=root.querySelectorAll('*'),elements=[root];for(let i=0;i<Math.min(149,descendants.length);i++)elements.push(descendants[i]!);
 for(const element of elements){for(const key of Reflect.ownKeys(element))if(typeof key==='string'&&(key.startsWith('__reactProps$')||key.startsWith('__reactFiber$')))walk(own(element,key));if(found)break;}
 if(!found)return {reason:limited?'limited':'pending',token,rootCount:1,records,copiedNodes:nodes};
 const desc=own(found,'desc'),descriptionMatched=typeof desc==='string'&&desc.length>0&&(root.textContent??'').includes(desc);
 const text=JSON.stringify(found);if(new TextEncoder().encode(text).byteLength>maxBytes)return {reason:'limited',token,rootCount:1,records,copiedNodes:nodes};
 return {reason:'ready',token,rootCount:1,targetText:text,descriptionMatched,records,copiedNodes:nodes};
}

/** Installed once BEFORE navigation. This fresh anonymous task owns window.name
 * only as a same-origin document counter. Foreign/tampered values are never
 * reset into a valid proof. Same-document events cannot change readonly marker. */
export function installDouyinNoteDocumentMarker({key,prefix}:{key:string;prefix:string}):void{
 if(window!==window.top)return;
 const previous=window.name,epoch=previous===''?1:previous===prefix+'1'?2:0;
 if(!epoch)return;
 const name=prefix+epoch;
 window.name=name;if(window.name!==name)return;
 Object.defineProperty(globalThis,key,{value:prefix+epoch+':'+crypto.randomUUID(),writable:false,configurable:false,enumerable:false});
}

export interface DouyinNotePageStateBatch {
 native:Native;
 source:SourceV2;
 observation:ReturnType<ReturnType<typeof createDouyinNoteScope>['observation']>&{documentEpoch:number;bodyRetentionCapBytes:number;retainedBodyBytes:number;identity:'anonymous';representation:'current-note-root-camel-page-state';descriptionMatched:true;imageBytesRead:false;reflectionSideEffects:'not-attested'};
}
function requestFacts(request:Request,page:Page):DouyinNoteRequestFacts{
 let frame:DouyinNoteRequestFacts['frame']='unknown';try{const f=request.frame(),p=f.page();frame=p!==page?'other':f===page.mainFrame()?'selected-main':'selected-child';}catch{/* no worker/unknown promotion */}
 let bodyAbsent=false;try{const body=request.postDataBuffer();bodyAbsent=body===null||body.length===0;}catch{/* unknown request body rejected */}
 return {url:request.url(),method:request.method(),resourceType:request.resourceType(),bodyAbsent,frame};
}

/** Uses the caller's current anonymous driver owner/lease and original clock.
 * It does not create browsers/contexts, capture credentials or read image bytes. */
export async function readDouyinNotePage(page:Page,id:string,deadline:Deadline,signal?:AbortSignal):Promise<DouyinNotePageStateBatch>{
 if(!validId(id))throw new AppError('invalid_argument','图文目标必须为原生作品ID字符串');
 const owner=requireDouyinOperationOwner(),scope=createDouyinNoteScope(id),mainFrame=page.mainFrame(),marker={key:'__omni_note_state_'+randomBytes(12).toString('hex'),prefix:'omni-note-document-'+randomBytes(16).toString('hex')+':'};
 let finished=false,failure:AppError|undefined,pageClosing:Promise<void>|undefined;
 const active=()=>{deadline.remaining();if(signal?.aborted)throw new AppError('timeout','图文读取已取消');if(failure)throw failure;if(finished||owner.isStopped())throw new AppError('timeout','图文读取已停止');};
 const work=<T>(factory:()=>Promise<T>|T):Promise<T>=>owner.work(()=>{active();return factory();}).then(value=>{active();return value;});
 const closePage=()=>pageClosing??=owner.cleanup(()=>page.close());
 const abort=()=>{failure??=new AppError('timeout','图文读取已取消');void closePage().catch(()=>{});};
 const responseListener=(response:Response)=>{void owner.handler(async()=>{
  if(finished||owner.isStopped())return;try{const request=response.request(),facts=requestFacts(request,page);const epoch=scope.documentHeaders(request,response.status(),facts.frame==='selected-main');if(epoch&&response.status()!==200){failure??=new AppError(response.status()===429?'rate_limited':'network_error','图文目标文档未正常返回');void closePage().catch(()=>{});}}catch{failure??=new AppError('parse_failed','图文文档来源不可验证');}
 });};
 const routeHandler=(route:Route)=>owner.handler(async()=>{
  const reject=()=>owner.cleanup(()=>route.abort()).catch(()=>{});
  try{active();const request=route.request(),decision=scope.decide(requestFacts(request,page),request);if(!decision.allow){if(decision.fatal)failure??=new AppError('parse_failed','图文页面导航超出同目标范围');await reject();return;}
   await work(()=>route.continue());}
  catch{await reject();}
 });
 try{
  active();signal?.addEventListener('abort',abort,{once:true});page.on('response',responseListener);
  // Register before goto. Registering a new init script while its document
  // request is paused deadlocks this Chrome/Playwright renderer command path.
  await work(()=>page.addInitScript(installDouyinNoteDocumentMarker,marker));
  await work(()=>page.route('**/*',routeHandler));
  try{await work(()=>page.goto(ORIGIN+'/note/'+id,{waitUntil:'domcontentloaded',timeout:deadline.remaining()}));}
  catch(error){active();if(failure)throw failure;if(scope.epoch()!==2||!/(?:interrupted by another navigation|net::ERR_ABORTED)/i.test(error instanceof Error?error.message:''))throw error;}
  while(true){
   active();if(failure)throw failure;if(page.mainFrame()!==mainFrame)throw new AppError('parse_failed','图文主frame已改变，未继续消费旧状态');
   const epoch=scope.epoch();
   const before=await work(()=>page.evaluate(inspectDouyinNoteState,{target:id,marker:marker.key,maxBytes:DOUYIN_NOTE_STATE_BYTES}));
   if(before.reason==='challenge')throw new AppError('risk_control','图文页面要求安全验证；未继续读取');
   if(before.reason==='login')throw new AppError('login_required','图文页面要求登录；未借用专用账号');
   if(before.reason==='wrong-target')throw new AppError('parse_failed','图文当前文档与目标不一致');
   if(before.reason==='limited')throw new AppError('parse_failed','图文局部状态超过保留或遍历范围');
   if(before.reason!=='ready'||!before.targetText){await work(()=>page.waitForTimeout(Math.min(200,deadline.remaining())));continue;}
   const after=await work(()=>page.evaluate(({key,target,expectedName})=>{
    const u=new URL(location.href),d=Object.getOwnPropertyDescriptor(globalThis,key);return {token:d&&Object.hasOwn(d,'value')&&typeof d.value==='string'?d.value:null,target:u.origin==='https://www.douyin.com'&&['/note/'+target,'/note/'+target+'/'].includes(u.pathname)&&!u.search&&!u.hash,nameMatches:window.name===expectedName,url:u.origin+u.pathname};
   },{key:marker.key,target:id,expectedName:marker.prefix+epoch}));
   active();if(failure)throw failure;
   if(!epoch||scope.epoch()!==epoch||scope.currentStatus()!==200||page.mainFrame()!==mainFrame||before.rootCount!==1||!before.token?.startsWith(marker.prefix+epoch+':')||before.token!==after.token||!after.target||!after.nameMatches)throw new AppError('parse_failed','图文当前文档代次或来源未闭合');
   if(before.descriptionMatched!==true)throw new AppError('parse_failed','图文完整正文未在同一可见目标根核实');
   const bytes=Buffer.byteLength(before.targetText);if(bytes>DOUYIN_NOTE_STATE_BYTES)throw new AppError('parse_failed','图文状态超过保留上限');
   let native:Native;try{native=record(JSON.parse(before.targetText));}catch{throw new AppError('parse_failed','图文局部原料不是有效JSON');}
   mapDouyinNotePageState(native,id);active();native=redactDouyin(native);active();
   return {native,source:{method:'page_state',pageUrl:after.url,tab:'note/detail',collectedAt:new Date().toISOString(),limitations:[...DOUYIN_NOTE_LIMITATIONS]},observation:{...scope.observation(),documentEpoch:epoch,bodyRetentionCapBytes:DOUYIN_NOTE_STATE_BYTES,retainedBodyBytes:bytes,identity:'anonymous',representation:'current-note-root-camel-page-state',descriptionMatched:true,imageBytesRead:false,reflectionSideEffects:'not-attested'}};
  }
 }catch(error){
  if(signal?.aborted)throw new AppError('timeout','图文读取已取消');if(error instanceof AppError)throw error;
  throw new AppError(error instanceof errors.TimeoutError?'timeout':'network_error','图文页面读取未完成');
 }finally{finished=true;signal?.removeEventListener('abort',abort);page.off('response',responseListener);await closePage();if(signal?.aborted)throw new AppError('timeout','图文读取已取消');deadline.remaining();}
}
