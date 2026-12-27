import {createHmac,randomBytes} from 'node:crypto';
import type {BrowserContext,Cookie,Page,Request,Response,Route} from 'playwright';
import {AppError} from '../../core/errors.js';
import type {Deadline} from '../../core/deadline.js';
import {authenticationStatesEqual,normalizeAuthenticationMaterial,type AuthenticationBindingInspector,type AuthenticationStrategy} from '../../core/authentication.js';
import {requireDouyinOperationOwner,type DouyinOperationOwner} from './ownership.js';

export const DOUYIN_PORTABLE_AUTH_NAMES=['sessionid','sessionid_ss','sid_tt','uid_tt','uid_tt_ss'] as const;
const COOKIE_KEYS=['name','value','domain','path','expires','httpOnly','secure','sameSite','partitionKey'];
const ORIGIN='https://www.douyin.com',VIDEO='7681233589766474944',SELF='/aweme/v1/web/user/profile/self/',DETAIL='/aweme/v1/web/aweme/detail/',QUERY_USER='/aweme/v1/web/query/user/';
const PRINCIPAL_SECRET=randomBytes(32);
export interface DouyinPortableState {cookies:Cookie[];origins:[]}

/** Sensitive platform-owned selection, never a public credential identifier.
 * Two independent fresh Chrome contexts proved these five fields sufficient
 * with a same-page measured common namespace and new native client signatures. */
export function selectDouyinPortableAuthentication(raw:unknown):DouyinPortableState{
 const state=normalizeAuthenticationMaterial(raw).state;
 const selected=(state.cookies as unknown[]).filter(item=>{
  if(!item||typeof item!=='object'||Array.isArray(item))throw new AppError('internal','认证Cookie结构无效');
  const c=item as Record<string,unknown>;return DOUYIN_PORTABLE_AUTH_NAMES.includes(c.name as typeof DOUYIN_PORTABLE_AUTH_NAMES[number])&&c.domain==='.douyin.com'&&c.path==='/';
 }).map(item=>{
  const c=item as Record<string,unknown>;if(Object.keys(c).some(k=>!COOKIE_KEYS.includes(k))||c.partitionKey!==undefined)throw new AppError('internal','当前认证Cookie表示不受支持');
  return Object.fromEntries(COOKIE_KEYS.filter(k=>c[k]!==undefined).map(k=>[k,c[k]])) as unknown as Cookie;
 });
 selected.sort((a,b)=>DOUYIN_PORTABLE_AUTH_NAMES.indexOf(a.name as typeof DOUYIN_PORTABLE_AUTH_NAMES[number])-DOUYIN_PORTABLE_AUTH_NAMES.indexOf(b.name as typeof DOUYIN_PORTABLE_AUTH_NAMES[number]));
 return {cookies:selected,origins:[]};
}
export const douyinPortableAuthenticationInspector:AuthenticationBindingInspector={
 bindingDomain:'douyin.portable-auth-five.v1',
 inspect(material){
  const state=normalizeAuthenticationMaterial(material.state).state;if(Object.keys(state).some(k=>!['cookies','origins'].includes(k))||(state.origins as unknown[]).length!==0)return {valid:false,bindingMaterial:null};
  const cookies=state.cookies as unknown as Cookie[];if(cookies.length!==DOUYIN_PORTABLE_AUTH_NAMES.length)return {valid:false,bindingMaterial:null};
  for(const name of DOUYIN_PORTABLE_AUTH_NAMES){const rows=cookies.filter(c=>c?.name===name);if(rows.length!==1)return {valid:false,bindingMaterial:null};const c=rows[0]!;
   if(c.domain!=='.douyin.com'||c.path!=='/'||typeof c.value!=='string'||!c.value.trim()||!Number.isFinite(c.expires)||(c.expires!==-1&&c.expires*1000<=Date.now())||typeof c.httpOnly!=='boolean'||typeof c.secure!=='boolean'||!['Strict','Lax','None'].includes(c.sameSite)||Object.keys(c).some(k=>!COOKIE_KEYS.includes(k))||c.partitionKey!==undefined)return {valid:false,bindingMaterial:null};
  }
  return {valid:true,bindingMaterial:DOUYIN_PORTABLE_AUTH_NAMES.map(name=>{const c=cookies.find(v=>v.name===name)!;return {name:c.name,value:c.value,domain:c.domain,path:c.path};})};
 },
};

const COMMON_KEYS=new Set(['aid','device_platform','channel','pc_client_type','version_code','version_name','cookie_enabled','screen_width','screen_height','browser_language','browser_platform','browser_name','browser_version','browser_online','engine_name','engine_version','os_name','os_version','cpu_core_num','device_memory','platform','round_trip_time','downlink','effective_type','update_version_code']);
const NATIVE_SELF_KEYS=new Set(['msToken','a_bogus','verifyFp','fp']);
const PASSIVE=new Set(['https://lf-rc1.yhgfb-cn-static.com/obj/rc-verifycenter/rmc-nocaptcha/1.0.0.52/index.html','https://lf-zt.douyin.com/obj/uc-assets/zt/@byted/x-storage-web/4.0.5/dist/latest/index.html','https://live.douyin.com/ucenter/security/storage-bridge/index.html']);
const STATIC_INIT=new Set(['https://lf3-static.bytednsdoc.com/obj/eden-cn/666eh7nuhfvhpebd/douyin_web/index-ad-22.js','https://unpkg.byted-static.com/byted/webplayer-extensions/0.0.18-2026102101/dist/rtm-session.js']);
export function selectDouyinNativeCommon(url:string):{family:'detail'|'query-user';parameters:Record<string,string>}{
 let u:URL;try{u=new URL(url);}catch{throw new AppError('parse_failed','平台common参数来源无效');}if(u.origin!==ORIGIN||u.username||u.password||u.port||u.hash||u.href.length>8192)throw new AppError('parse_failed','平台common参数来源无效');
 const family=u.pathname===DETAIL?'detail':u.pathname===QUERY_USER?'query-user':undefined;if(!family)throw new AppError('parse_failed','不是已证common参数来源');
 if(family==='detail'&&(u.searchParams.getAll('aweme_id').length!==1||u.searchParams.get('aweme_id')!==VIDEO)||[...u.searchParams.keys()].some(k=>/^(?:uid|user_id|sec_uid|sec_user_id|target_user_id|account_id)$/i.test(k)))throw new AppError('parse_failed','common来源目标不匹配');
 const parameters:Record<string,string>={};for(const [key,value]of u.searchParams){if(!COMMON_KEYS.has(key))continue;if(Object.hasOwn(parameters,key)||value.length>256||/[\u0000-\u001f]/.test(value)||key==='cookie_enabled'&&!['true','false','0','1'].includes(value))throw new AppError('parse_failed','平台common参数不明确');parameters[key]=value;}
 if(!parameters.aid||!/^\d{1,10}$/.test(parameters.aid)||!parameters.device_platform)throw new AppError('parse_failed','未观察到平台应用命名空间');return {family,parameters};
}
export interface DouyinPortableRequestFacts {url:string;method:string;resourceType:string;bodyAbsent:boolean;frame:'main'|'child'|'other'|'unknown'}
export function createDouyinPortableProbeScope(){
 const seen=new Set<string>(),self=new WeakSet<object>(),documents=new WeakSet<object>();let common:Record<string,string>|undefined,armed=false,first200=false;
 const counts={documents:0,detail:0,queryUser:0,self:0,passive:0,staticInit:0,blocked:0,comments:0};
 const reject=()=>{counts.blocked++;return false;};
 return {
  decide(f:DouyinPortableRequestFacts,original:object):boolean{
   let u:URL;try{u=new URL(f.url);}catch{return reject();}
   if(u.protocol!=='https:'||u.username||u.password||u.port||u.hash||f.method!=='GET'||!f.bodyAbsent||!['main','child'].includes(f.frame))return reject();
   if(f.resourceType==='document'){
    if(f.frame==='child'){const key=u.origin+u.pathname;if(!PASSIVE.has(key)||seen.has(key)||u.href.length>8192||[...u.searchParams].length>32)return reject();seen.add(key);counts.passive++;return true;}
    if(u.origin!==ORIGIN||!['/video/'+VIDEO,'/video/'+VIDEO+'/'].includes(u.pathname)||u.search||counts.documents>=2||counts.documents===1&&!first200||documents.has(original))return reject();documents.add(original);counts.documents++;return true;
   }
   const business=f.frame==='main'&&['xhr','fetch'].includes(f.resourceType)&&u.origin===ORIGIN;
   if(business&&u.pathname===DETAIL){if(counts.detail||u.searchParams.getAll('aweme_id').length!==1||u.searchParams.get('aweme_id')!==VIDEO)return reject();counts.detail++;return true;}
   if(business&&u.pathname===QUERY_USER){if(counts.queryUser||[...u.searchParams.keys()].some(k=>/user|uid|account|target/i.test(k)))return reject();counts.queryUser++;return true;}
   if(business&&u.pathname===SELF){
    const entries=[...u.searchParams];if(!armed||!common||counts.self||u.href.length>8192||entries.length>64||entries.some(([k])=>!NATIVE_SELF_KEYS.has(k)&&!Object.hasOwn(common!,k)||u.searchParams.getAll(k).length!==1)||Object.entries(common).some(([k,v])=>u.searchParams.get(k)!==v))return reject();counts.self++;self.add(original);return true;
   }
   const key=u.origin+u.pathname;if(STATIC_INIT.has(key)&&['xhr','fetch'].includes(f.resourceType)){if(seen.has(key))return reject();seen.add(key);counts.staticInit++;return true;}
   let pathname:string;try{pathname=decodeURIComponent(u.pathname);}catch{return reject();}
   if(/(?:^|[^a-z0-9])(?:aweme|api|im|history|user|passport|login|signin|account|notification|message|comment|pay|payment|recharge|drm|publish|follow|like|settings|auth)(?:[^a-z0-9]|$)/i.test(pathname))return reject();
   if(!['script','stylesheet','font'].includes(f.resourceType)||!/\.(?:m?js|css|woff2?|ttf|otf|wasm)$/i.test(u.pathname))return reject();return true;
  },
  documentResponse:(r:object,status:number)=>{if(documents.has(r)&&status===200)first200=true;},
  observeCommon:(parameters:Record<string,string>)=>{common={...parameters};},
  arm:()=>{armed=true;},isSelf:(r:object)=>self.has(r),observation:()=>({...counts}),
 };
}
function facts(r:Request,page:Page):DouyinPortableRequestFacts{
 let frame:DouyinPortableRequestFacts['frame']='unknown',bodyAbsent=false;try{const f=r.frame();frame=f.page()!==page?'other':f===page.mainFrame()?'main':'child';const b=r.postDataBuffer();bodyAbsent=b===null||b.length===0;}catch{}
 return {url:r.url(),method:r.method(),resourceType:r.resourceType(),bodyAbsent,frame};
}
export interface DouyinPortableProbeResult {positive:boolean;safeMetadata:Record<string,unknown>;/** Sensitive internal-only. Non-enumerable to avoid accidental reporting. */readonly principalDigest?:string}
export function douyinPortableSelfPositive(value:{status_code?:unknown;user?:{uid?:unknown;is_guest?:unknown;user_canceled?:unknown};is_guest?:unknown},status:number,fromServiceWorker:boolean):boolean{
 const uid=value.user?.uid;return status===200&&!fromServiceWorker&&value.status_code===0&&typeof uid==='string'&&/^\d+$/.test(uid)&&!/^0+$/.test(uid)&&value.user?.is_guest!==true&&value.is_guest!==true&&value.user?.user_canceled!==true;
}
/** false is reserved for explicit native guest/cancelled identity evidence.
 * Unknown HTTP/business responses must not revoke an otherwise valid binding. */
export function douyinPortableSelfState(value:unknown,status:number,fromServiceWorker:boolean):boolean{
 if(status===429)throw new AppError('rate_limited','抖音身份探测被限流');
 if(status!==200)throw new AppError('network_error','抖音身份请求未取得正常响应，登录状态未知');
 if(fromServiceWorker||!value||typeof value!=='object'||Array.isArray(value))throw new AppError('parse_failed','抖音身份响应来源或结构不可验证');
 const native=value as {status_code?:unknown;user?:{uid?:unknown;is_guest?:unknown;user_canceled?:unknown};is_guest?:unknown};
 if(native.status_code!==0)throw new AppError('parse_failed','抖音身份业务状态未知');
 if(douyinPortableSelfPositive(native,status,fromServiceWorker))return true;
 const uid=native.user?.uid;
 if(native.is_guest===true||native.user?.is_guest===true||native.user?.user_canceled===true||typeof uid==='string'&&/^0+$/.test(uid))return false;
 throw new AppError('parse_failed','抖音身份响应缺少可判断的主体或游客事实');
}
export interface DouyinPortableProbeOptions {context:BrowserContext;owner:DouyinOperationOwner;deadline:Deadline;signal?:AbortSignal;principalSecret?:Uint8Array;/** Trusted diagnostic sink: fixed stage/counters only, never credentials. */onObservation?:(value:Record<string,unknown>)=>void}
/** Reusable read-only active probe. Does not create/close caller context, mutate
 * its routes, read comment/root batches, export material, or publish generations. */
export async function probeDouyinPortableContext({context,owner,deadline,signal,principalSecret,onObservation}:DouyinPortableProbeOptions):Promise<DouyinPortableProbeResult>{
 const scope=createDouyinPortableProbeScope(),metadata:Record<string,unknown>={method:'same-page-native-common-self',commentBatchesRead:0,published:false};
 let page:Page|undefined,stopped=false,failure:AppError|undefined,closing:Promise<void>|undefined,common:{family:'detail'|'query-user';parameters:Record<string,string>}|undefined,positive=false,principalDigest:string|undefined;
 let finish!:()=>void;const received=new Promise<void>(r=>{finish=r;}),pending=new Set<Promise<void>>();
 const active=()=>{deadline.remaining();if(signal?.aborted)throw new AppError('timeout','抖音身份探测已取消');if(failure)throw failure;if(stopped||owner.isStopped())throw new AppError('timeout','抖音身份探测已停止');};
 const work=<T>(f:()=>Promise<T>|T)=>owner.work(()=>{active();return f();}).then(v=>{active();return v;});
 const closePage=()=>closing??=owner.cleanup(async()=>{if(page)await page.close();metadata.pageCloseResolved=true;});
 const abort=()=>{failure??=new AppError('timeout','抖音身份探测已取消');void closePage().catch(()=>{});finish();};
 const routeHandler=(route:Route)=>owner.handler(async()=>{
  try{active();const request=route.request(),f=facts(request,page!);if(!scope.decide(f,request)){await owner.cleanup(()=>route.abort());return;}await work(()=>route.continue());
   if(!common&&f.frame==='main'){try{common=selectDouyinNativeCommon(f.url);scope.observeCommon(common.parameters);metadata.commonSource={family:common.family,keys:Object.keys(common.parameters),samePage:true,originalRequestContinued:true,signedOrActorValuesCopied:false};}catch{/* unrelated/insufficient native request is not a namespace */}}
  }catch{await owner.cleanup(()=>route.abort()).catch(()=>{});}
 });
 const responseListener=(response:Response)=>{const task=owner.handler(async()=>{
  if(stopped)return;const request=response.request(),f=facts(request,page!);if(f.frame!=='main')return;scope.documentResponse(request,response.status());if(!scope.isSelf(request))return;
  try{active();const status=response.status();metadata.httpStatus=status;if(status===429)throw new AppError('rate_limited','抖音身份探测被限流');const length=Number(response.headers()['content-length']);if(Number.isFinite(length)&&length>262144)throw new AppError('parse_failed','身份响应超过保留上限');
   const body=await work(()=>response.body());if(body.length>262144)throw new AppError('parse_failed','身份响应超过保留上限');const value=JSON.parse(body.toString('utf8')) as {status_code?:unknown;user?:{uid?:unknown;is_guest?:unknown;user_canceled?:unknown};is_guest?:unknown;status_msg?:unknown};const uid=value.user?.uid;
   metadata.response={sameSelectedRequest:true,fromServiceWorker:response.fromServiceWorker(),bytes:body.length,platformStatus:typeof value.status_code==='number'?value.status_code:null,userPresent:!!value.user,uidNonzeroString:typeof uid==='string'&&/^\d+$/.test(uid)&&!/^0+$/.test(uid),guest:value.is_guest===true||value.user?.is_guest===true,userCancelled:value.user?.user_canceled===true,loginMessage:typeof value.status_msg==='string'&&/登录|登陆|log\s*in|sign\s+in/i.test(value.status_msg)};
   positive=douyinPortableSelfState(value,status,response.fromServiceWorker());
   stableSubjects.delete(context);
   if(positive&&typeof uid==='string'){principalDigest=createHmac('sha256',principalSecret??PRINCIPAL_SECRET).update('douyin-principal-v1\0'+uid).digest('hex');stableSubjects.set(context,hashPrincipal('douyin','douyin.native-self.v1',uid));}
  }catch(error){failure=error instanceof AppError?error:new AppError('parse_failed','抖音身份响应不可验证');}finally{finish();}
 });pending.add(task);void task.finally(()=>pending.delete(task));};
 try{
  metadata.stage='opening';active();signal?.addEventListener('abort',abort,{once:true});page=await work(()=>context.newPage());page.on('response',responseListener);await work(()=>page!.route('**/*',routeHandler));
  try{await work(()=>page!.goto(ORIGIN+'/video/'+VIDEO,{waitUntil:'domcontentloaded',timeout:deadline.remaining()}));}catch(error){active();if(scope.observation().documents!==2||!/(?:interrupted by another navigation|net::ERR_ABORTED)/i.test(error instanceof Error?error.message:''))throw error;}
  metadata.stage='native-common';const phaseEnd=Date.now()+Math.min(12000,deadline.remaining());while(!common&&Date.now()<phaseEnd){await work(()=>page!.waitForTimeout(Math.min(100,deadline.remaining())));}
  if(!common)throw new AppError('parse_failed','同页平台common命名空间尚未观察');
  const gate=await work(()=>page!.evaluate(()=>({origin:location.origin,path:location.pathname,challenge:document.title.trim()==='验证码中间页',login:Array.from(document.querySelectorAll('[data-e2e="login-modal"],[data-e2e="login-dialog"]')).some(e=>e.getBoundingClientRect().height>0)})));
  metadata.stage='page-gate';metadata.gate={sameOrigin:gate.origin===ORIGIN,expectedPath:['/video/'+VIDEO,'/video/'+VIDEO+'/'].includes(gate.path),homePath:['/','/jingxuan'].includes(gate.path),challenge:gate.challenge,login:gate.login};
  if(gate.origin!==ORIGIN||!['/video/'+VIDEO,'/video/'+VIDEO+'/'].includes(gate.path))throw new AppError('parse_failed','身份探测页面来源已改变');if(gate.challenge)throw new AppError('risk_control','身份探测页面要求验证');if(gate.login)throw new AppError('login_required','身份探测页面要求登录');
  metadata.stage='self-response';scope.arm();await work(()=>page!.evaluate(async plain=>{try{const query=new URLSearchParams(plain),r=await fetch('/aweme/v1/web/user/profile/self/?'+query,{method:'GET',credentials:'same-origin',redirect:'error',cache:'no-store'});await r.text();return {status:r.status};}catch{return {unavailable:true};}},common!.parameters));
  await Promise.race([received,work(()=>page!.waitForTimeout(Math.min(10000,deadline.remaining())))]);await Promise.all([...pending]);active();if(!metadata.response)throw new AppError('parse_failed','原生身份请求或响应未观察');
  const result:DouyinPortableProbeResult={positive,safeMetadata:metadata};if(principalDigest)Object.defineProperty(result,'principalDigest',{value:principalDigest,enumerable:false});return result;
 }catch(error){if(signal?.aborted)throw new AppError('timeout','抖音身份探测已取消');if(error instanceof AppError)throw error;throw new AppError('network_error','抖音身份探测执行未完成');}
 finally{stopped=true;signal?.removeEventListener('abort',abort);if(page)page.off('response',responseListener);metadata.observation=scope.observation();try{await closePage();}catch{throw new AppError('internal','抖音身份探测页面关闭未确认');}finally{try{onObservation?.({...metadata});}catch{/* Diagnostics cannot change authentication. */}}if(signal?.aborted)throw new AppError('timeout','抖音身份探测已取消');deadline.remaining();}
}

export interface DouyinPortableSession {context:BrowserContext;deadline:Deadline;owner?:DouyinOperationOwner;signal?:AbortSignal}
export interface DouyinPortableDependencies<S extends DouyinPortableSession>{openVerification():Promise<S>;closeVerification(session:S):Promise<void>;probe?(session:S):Promise<boolean>}
/** Lifecycle factories are trusted internal code: openVerification must create
 * a fresh isolated context and closeVerification must settle its actual owner. */
export function createDouyinPortableAuthenticationStrategy<S extends DouyinPortableSession>(deps:DouyinPortableDependencies<S>):AuthenticationStrategy<S>{
 const safe=async<T>(f:()=>Promise<T>):Promise<T>=>{try{return await f();}catch(error){if(error instanceof AppError&&['timeout','network_error','risk_control','rate_limited','login_required','parse_failed'].includes(error.code))throw new AppError(error.code,'抖音认证操作未完成');throw new AppError('internal','抖音认证操作未完成');}};
 const owned=async<T>(s:S,f:()=>Promise<T>):Promise<T>=>{s.deadline.remaining();if(s.signal?.aborted)throw new AppError('timeout','抖音认证已取消');const owner=s.owner??requireDouyinOperationOwner();const v=await owner.work(()=>{s.deadline.remaining();if(s.signal?.aborted)throw new AppError('timeout','抖音认证已取消');return f();});s.deadline.remaining();if(s.signal?.aborted)throw new AppError('timeout','抖音认证已取消');return v;};
 return {
  inspector:douyinPortableAuthenticationInspector,
  probePrincipal:s=>safe(async()=>{if(deps.probe)return null;const known=stableSubjects.get(s.context);if(known)return known;const result=await probeDouyinPortableContext({context:s.context,owner:s.owner??requireDouyinOperationOwner(),deadline:s.deadline,signal:s.signal});return result.positive?stableSubjects.get(s.context)??null:null;}),
  capture:s=>safe(async()=>selectDouyinPortableAuthentication({cookies:await owned(s,()=>s.context.cookies([ORIGIN])),origins:[]})),
  restore:(s,material)=>safe(async()=>{const expected=normalizeAuthenticationMaterial(material.state);if(!(await douyinPortableAuthenticationInspector.inspect(expected)).valid)throw new AppError('internal','认证材料不可恢复');const selected=selectDouyinPortableAuthentication(expected.state);await owned(s,()=>s.context.setStorageState(selected));const actual=await owned(s,()=>s.context.storageState({indexedDB:true}));if(!authenticationStatesEqual(selected,actual))throw new AppError('internal','认证替换结果不一致');}),
  openVerification:()=>safe(()=>deps.openVerification()),closeVerification:s=>safe(()=>deps.closeVerification(s)),
  probe:s=>safe(async()=>{const positive=deps.probe?await deps.probe(s):(await probeDouyinPortableContext({context:s.context,owner:s.owner??requireDouyinOperationOwner(),deadline:s.deadline,signal:s.signal})).positive;if(typeof positive!=='boolean')throw new AppError('internal','身份探测结果无效');return positive;}),
 };
}
import {hashPrincipal} from '../../core/principal-digest.js';
const stableSubjects=new WeakMap<object,string>();
