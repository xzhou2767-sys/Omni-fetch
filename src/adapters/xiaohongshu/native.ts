/** Restricted native-client acquisition. Every call allows at most ONE fresh target
 * batch. Continuations bootstrap only previously observed, credential-free business
 * JSON and restore observed pagination state BEFORE the page signs its own request.
 * No replayed signature, manufactured HTTP API call, or extra root lookup is used. */
import type {Page,Request,Response,Route} from 'playwright';
import type {NativeCursor} from '../contract.js';import type {Deadline} from '../../core/deadline.js';import {AppError} from '../../core/errors.js';
import {publicPageUrl,classifyXhsFinalUrl} from './acquire.js';import {xhsApiData,xhsBusinessJson,historicalXhsRootSeed,parseXhsComment} from './pages.js';
import type {XhsAccessLocator} from './access.js';import type {XhsThreadContext} from './threads.js';
import {closeXhsPage,trackXhsOperation,type XhsBusinessObserver} from './owned.js';
type Obj=Record<string,unknown>;
const obj=(x:unknown):x is Obj=>!!x&&typeof x==='object'&&!Array.isArray(x);
const text=(x:unknown):x is string=>typeof x==='string'&&x.length>0&&x.length<=32768;
const id=(x:unknown):x is string=>typeof x==='string'&&/^[0-9a-f]{24}$/.test(x);
export interface XhsNativeContinuation {version:1;kind:'search'|'comments';scope:string;nextPage?:number;cursor?:string;parameters?:Obj;seed:{json:unknown;collectedAt:string}}
export interface XhsNativeRequest {kind:'search'|'comments';keyword?:string;noteId?:string;targetUrl?:string;parent?:XhsThreadContext;continuation?:NativeCursor;signal?:AbortSignal;ownedOperations?:Set<Promise<unknown>>;observeBusiness?:XhsBusinessObserver}
export interface XhsNativeBatch {json:unknown;parameters:unknown;endpoint:string;pageUrl:string;collectedAt:string;locators:XhsAccessLocator[];continuation?:NativeCursor;observation:{nativeBatchesRead:number;historicalBootstraps:number;blocked:number;blockedApi:number;blockedMedia:number;metadataRequests:number;scrollSteps:number;pageClosed:boolean;routesDrained:boolean};historical?:{collectedAt:string;purpose:string}}
const scope=(r:XhsNativeRequest)=>r.kind==='search'?r.keyword:r.noteId;
export function validateXhsContinuation(value:unknown,r:XhsNativeRequest):XhsNativeContinuation{
 const fail=():never=>{throw new AppError('invalid_argument','小红书原生续取与请求范围不一致');};
 if(!obj(value)||value.version!==1||value.kind!==r.kind||value.scope!==scope(r)||!obj(value.seed)||!text(value.seed.collectedAt)||!Number.isFinite(Date.parse(value.seed.collectedAt)))return fail();
 const data=xhsApiData(value.seed.json);if(JSON.stringify(xhsBusinessJson(value.seed.json))!==JSON.stringify(value.seed.json))return fail();
 if(r.kind==='search'){
  if(!Number.isSafeInteger(value.nextPage)||(value.nextPage as number)<2||(value.nextPage as number)>10000||!obj(value.parameters)||value.parameters.keyword!==r.keyword||!text(value.parameters.search_id)||!text(value.parameters.session_id)||!Array.isArray(data.items)||!data.items.some(x=>obj(x)&&x.model_type==='note'))return fail();
 }else if(r.parent||!text(value.cursor)||!Array.isArray(data.comments)||data.comments.length===0||data.comments.some(c=>{try{parseXhsComment(c,{platform:'xiaohongshu',id:r.noteId!});return false;}catch{return true;}}))return fail();
 if(Buffer.byteLength(JSON.stringify(value))>512*1024)return fail();return value as unknown as XhsNativeContinuation;
}
function searchShape(b:unknown,keyword:string):b is Obj{return obj(b)&&b.keyword===keyword&&Number.isSafeInteger(b.page)&&b.sort==='general'&&b.note_type===0&&b.page_size===20&&b.geo===''&&Array.isArray(b.ext_flags)&&b.ext_flags.length===0&&Array.isArray(b.image_formats)&&b.image_formats.join(',')==='jpg,webp,avif'&&text(b.search_id)&&text(b.session_id)&&Object.keys(b).every(k=>['keyword','page','page_size','search_id','sort','note_type','ext_flags','geo','image_formats','session_id'].includes(k));}
function allowedStatic(request:Request,u:URL,r:XhsNativeRequest):boolean {
 if(request.method()!=='GET'||u.port||u.pathname.startsWith('/api/'))return false;
 if(request.resourceType()==='document'){if(u.origin!=='https://www.xiaohongshu.com')return false;return r.kind==='search'?u.pathname==='/search_result'||/^\/(?:404|website-login|login)(?:\/|$)/.test(u.pathname):u.pathname==='/explore/'+r.noteId||u.pathname==='/discovery/item/'+r.noteId||/^\/(?:404|website-login|login)(?:\/|$)/.test(u.pathname);}
 return ['script','stylesheet','font'].includes(request.resourceType())&&(/(?:^|\.)xhscdn\.com$/.test(u.hostname)||u.origin==='https://www.xiaohongshu.com'&&u.pathname.startsWith('/universal/web-static/'));
}
function allowedMetadata(r:Request,u:URL):boolean{return u.hostname==='edith.xiaohongshu.com'&&((r.method()==='GET'&&['/api/sns/web/v2/user/me','/api/sns/web/v1/system/config','/api/sns/web/global/config'].includes(u.pathname))||(r.method()==='POST'&&u.pathname==='/api/sns/web/v1/config'&&!r.postData()));}
export async function readXhsNativeBatch(page:Page,r:XhsNativeRequest,deadline:Deadline):Promise<XhsNativeBatch>{
 if(r.kind==='search'&&(!text(r.keyword)||r.noteId!==undefined||r.parent!==undefined)||r.kind==='comments'&&(!id(r.noteId)||typeof r.targetUrl!=='string'||r.keyword!==undefined))throw new AppError('invalid_argument','小红书原生请求范围无效');
 if(r.parent){if(r.parent.noteId!==r.noteId||parseXhsComment(r.parent.root,{platform:'xiaohongshu',id:r.noteId!}).ref.id!==r.parent.parentId)throw new AppError('invalid_argument','父评论上下文与笔记不一致');}
 const continuation=r.continuation===undefined?undefined:validateXhsContinuation(r.continuation,r);
 const url=r.kind==='search'?new URL('https://www.xiaohongshu.com/search_result'):new URL(r.targetUrl!);
 if(r.kind==='search'){url.searchParams.set('keyword',r.keyword!);url.searchParams.set('source','web_explore_feed');}
 else if(url.protocol!=='https:'||url.origin!=='https://www.xiaohongshu.com'||url.username||url.password||!new RegExp('^/(?:explore|discovery/item)/'+r.noteId+'/?$').test(url.pathname))throw new AppError('invalid_argument','授权评论仅使用本身份取得的固定笔记入口');
 let active=true,accepted:Request|undefined,bootstraps=0,scrollArmed=false;const pending=new Set<Promise<unknown>>(),operations=new Set<Promise<unknown>>();let routeFailed=false;
 const observation={nativeBatchesRead:0,historicalBootstraps:0,blocked:0,blockedApi:0,blockedMedia:0,metadataRequests:0,scrollSteps:0,pageClosed:false,routesDrained:false};
 let resolveResponse!:(r:Response)=>void,rejectStopped!:(e:AppError)=>void,resolveBootstrap!:()=>void;
 const responsePromise=new Promise<Response>(resolve=>{resolveResponse=resolve;}),bootstrapPromise=new Promise<void>(resolve=>{resolveBootstrap=resolve;}),stopped=new Promise<never>((_,reject)=>{rejectStopped=reject;});void stopped.catch(()=>{});
 let failure:AppError|undefined;
 const stop=(e:AppError)=>{if(!failure){failure=e;rejectStopped(e);}};
 const check=()=>{if(!active)throw new AppError('timeout','本次读取已结束');if(failure)throw failure;if(r.signal?.aborted)throw new AppError('timeout','小红书调用已取消');return deadline.remaining();};
 const observeOperation=<T>(p:Promise<T>):Promise<T>=>{operations.add(p);trackXhsOperation(r.ownedOperations,p);void p.then(()=>operations.delete(p),()=>operations.delete(p));return p;};
 const run=async<T>(operation:()=>Promise<T>,owned=true):Promise<T>=>{let timer:ReturnType<typeof setTimeout>|undefined;try{const ms=check();const p=Promise.resolve().then(()=>{check();return operation();});if(owned)observeOperation(p);return await Promise.race([p,stopped,new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(new AppError('timeout','小红书调用超时')),ms);})]);}finally{if(timer)clearTimeout(timer);}};
 const onAbort=()=>stop(new AppError('timeout','小红书调用已取消'));
 const track=(p:Promise<unknown>)=>{pending.add(p);observeOperation(p);void p.then(()=>pending.delete(p),()=>{pending.delete(p);if(active){routeFailed=true;stop(new AppError('internal','小红书请求边界执行失败'));}});};
 const onResponse=(response:Response)=>{if(active&&response.request()===accepted)resolveResponse(response);};
 const onFailed=(request:Request)=>{if(active&&request===accepted)stop(new AppError('network_error','小红书目标原生请求失败'));};
 const handler=(route:Route)=>{const work=(async()=>{
  const request=route.request();let u:URL;try{u=new URL(request.url());}catch{await route.abort();return;}
  const deny=async()=>{observation.blocked++;if(u.pathname.startsWith('/api/'))observation.blockedApi++;if(['image','media'].includes(request.resourceType()))observation.blockedMedia++;await route.abort();};
  if(!active||failure||r.signal?.aborted||u.protocol!=='https:'||u.username||u.password){await deny();return;}
  if(allowedMetadata(request,u)&&observation.metadataRequests<12){check();observation.metadataRequests++;await route.continue();return;}
  if(allowedStatic(request,u,r)){check();await route.continue();return;}
  let match=false;
  if(r.kind==='search'&&u.hostname==='so.xiaohongshu.com'&&u.pathname==='/api/sns/web/v2/search/notes'&&request.method()==='POST'){
   let b:unknown;try{b=request.postDataJSON();}catch{}
   if(searchShape(b,r.keyword!)){
    if(continuation&&bootstraps===0&&b.page===1){bootstraps++;await route.fulfill({status:200,contentType:'application/json',body:JSON.stringify(continuation.seed.json)});resolveBootstrap();return;}
    match=continuation?scrollArmed&&b.page===continuation.nextPage&&b.search_id===continuation.parameters!.search_id&&b.session_id===continuation.parameters!.session_id:b.page===1;
   }
  }
  if(r.kind==='comments'&&u.hostname==='edith.xiaohongshu.com'&&request.method()==='GET'&&u.searchParams.get('note_id')===r.noteId){
   const root=u.pathname==='/api/sns/web/v2/comment/page',sub=u.pathname==='/api/sns/web/v2/comment/sub/page';
   const allowedKeys=root?['note_id','cursor','top_comment_id','image_formats','xsec_token']:['note_id','root_comment_id','num','cursor','image_formats','top_comment_id','xsec_token'];
   const qvalid=[...u.searchParams.keys()].every(k=>allowedKeys.includes(k))&&u.searchParams.get('image_formats')==='jpg,webp,avif'&&(u.searchParams.get('top_comment_id')??'')==='';
   if(qvalid&&root&&(r.parent||continuation)&&bootstraps===0&&u.searchParams.get('cursor')===''){
    const raw=r.parent?historicalXhsRootSeed(r.parent.root):structuredClone(continuation!.seed.json);if(!r.parent){const data=(raw as {data:Obj}).data;data.cursor=continuation!.cursor;data.has_more=true;}
    bootstraps++;await route.fulfill({status:200,contentType:'application/json',body:JSON.stringify(raw)});resolveBootstrap();return;
   }
   if(qvalid){if(r.parent){const root=r.parent.root as Obj;match=sub&&scrollArmed&&u.searchParams.get('root_comment_id')===r.parent.parentId&&u.searchParams.get('cursor')===root.sub_comment_cursor&&u.searchParams.get('num')==='10';}
    else match=root&&(continuation?scrollArmed&&u.searchParams.get('cursor')===continuation.cursor:u.searchParams.get('cursor')==='');}
  }
  if(match&&!accepted){check();accepted=request;observation.nativeBatchesRead++;await route.continue();return;}await deny();
 })();track(work);return work.catch(()=>{});};
 r.signal?.addEventListener('abort',onAbort,{once:true});let result:XhsNativeBatch|undefined;
 try{
  check();page.on('response',onResponse);page.on('requestfailed',onFailed);await run(()=>page.route('**/*',handler));await run(()=>page.goto(url.href,{waitUntil:'domcontentloaded',timeout:check()}));
  const gate=classifyXhsFinalUrl(page.url());if(gate){r.observeBusiness?.({kind:'classified_failure',code:gate.code,source:'native_page'});throw new AppError(gate.code,gate.message,{hint:'笔记入口被平台拦截；不会改身份、重试或自动搜索'});}
  if(continuation||r.parent){await run(()=>bootstrapPromise,false);
   if(r.kind==='search'){
    await run(()=>page.locator('a.cover').first().waitFor({state:'visible',timeout:check()}));const c=continuation!;
    await run(()=>page.evaluate(params=>{const s=(window as unknown as {__INITIAL_STATE__:{search:Record<string,unknown>}}).__INITIAL_STATE__.search;
     const unref=(v:unknown)=>v&&typeof v==='object'&&'value'in v?(v as {value:unknown}).value:v;
     const ctx=unref(s.searchContext) as Record<string,unknown>;ctx.page=params.nextPage-1;ctx.searchId=params.searchId;
     for(const [key,value]of Object.entries({sessionId:params.sessionId,rootSearchId:params.searchId})){const v=s[key];if(v&&typeof v==='object'&&'value'in v)(v as {value:unknown}).value=value;else s[key]=value;}
    },{nextPage:c.nextPage!,searchId:c.parameters!.search_id,sessionId:c.parameters!.session_id}));
   }else await run(()=>page.locator('.note-scroller').waitFor({state:'visible',timeout:check()}));
   check();scrollArmed=true;
   if(r.parent){const button=page.getByText(/展开.*回复/).first();await run(()=>button.click({timeout:check()}));}
   else for(let i=0;i<24&&!accepted;i++){
    check();observation.scrollSteps++;
    if(r.kind==='search')await run(()=>page.mouse.wheel(0,2000));else await run(()=>page.locator('.note-scroller').evaluate(e=>{e.scrollTop=e.scrollHeight;}));
    if(!accepted)await run(()=>page.waitForTimeout(Math.min(450,check())));
   }
  }
  const response=await run(()=>responsePromise,false);if(response.status()===429)throw new AppError('rate_limited','小红书目标请求限流');if(response.status()<200||response.status()>=300)throw new AppError('network_error','小红书目标请求HTTP失败');
  const body=await run(()=>response.text());if(Buffer.byteLength(body)>2*1024*1024)throw new AppError('parse_failed','小红书目标批次超过2MiB安全上限，未静默截断');let json:unknown;try{json=JSON.parse(body);}catch{throw new AppError('parse_failed','小红书目标响应不是JSON');}
  const data=xhsApiData(json),collectedAt=new Date().toISOString();const safe=xhsBusinessJson(json);const locators:XhsAccessLocator[]=[];let next:XhsNativeContinuation|undefined;
  let parameters:unknown;
  if(r.kind==='search'){
   const p=accepted!.postDataJSON() as Obj;parameters=p;if(!Array.isArray(data.items))throw new AppError('parse_failed','搜索批次items缺失');
   for(const item of data.items)if(obj(item)&&item.model_type==='note'&&id(item.id)&&typeof item.xsec_token==='string')locators.push({id:item.id,token:item.xsec_token,origin:'https://www.xiaohongshu.com',source:'pc_search'});
   if(data.has_more===true&&data.items.some(i=>obj(i)&&i.model_type==='note'))next={version:1,kind:'search',scope:r.keyword!,nextPage:(p.page as number)+1,parameters:p,seed:continuation?.seed??{json:safe,collectedAt}};
  }else{
   const u=new URL(accepted!.url());parameters=xhsBusinessJson(Object.fromEntries(u.searchParams));
   if(!Array.isArray(data.comments))throw new AppError('parse_failed','评论批次comments缺失');for(const c of data.comments)parseXhsComment(c,{platform:'xiaohongshu',id:r.noteId!});
   if(!r.parent&&data.has_more===true&&text(data.cursor)&&data.comments.length)next={version:1,kind:'comments',scope:r.noteId!,cursor:data.cursor,seed:continuation?.seed??{json:safe,collectedAt}};
  }
  check();result={json:safe,parameters,endpoint:new URL(accepted!.url()).origin+new URL(accepted!.url()).pathname,pageUrl:publicPageUrl(page.url()),collectedAt,locators,observation,...(next?{continuation:next as unknown as NativeCursor}:{}),...(continuation||r.parent?{historical:{collectedAt:r.parent?.collectedAt??continuation!.seed.collectedAt,purpose:r.parent?'observed target-parent subset only; not new root data':'previously observed batch bootstrap only; zero platform reads'}}:{})};return result;
 }catch(e){if(e instanceof AppError)throw e;let expired=false;try{deadline.remaining();}catch{expired=true;}throw new AppError(expired||e instanceof Error&&e.name==='TimeoutError'?'timeout':'network_error','小红书原生页面读取未完成');}
 finally{
  active=false;r.signal?.removeEventListener('abort',onAbort);let timer:ReturnType<typeof setTimeout>|undefined;
  try{await Promise.race([(async()=>{await observeOperation(closeXhsPage(page,r.ownedOperations));observation.pageClosed=true;await Promise.allSettled([...pending,...operations]);observation.routesDrained=true;})(),new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(new AppError('internal','小红书页面或原始读取操作关闭/排空未确认')),1000);})]);}
  finally{if(timer)clearTimeout(timer);page.off('response',onResponse);page.off('requestfailed',onFailed);}
  observation.historicalBootstraps=bootstraps;if(routeFailed)throw new AppError('internal','小红书导航前边界执行不确定');
 }
}
