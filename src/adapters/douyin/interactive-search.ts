import type {Page,Request,Response,Route} from 'playwright';
import {AppError} from '../../core/errors.js';
import type {Deadline} from '../../core/deadline.js';
import {requireDouyinOperationOwner} from './ownership.js';
import {redactDouyin} from './redaction.js';
import {douyinSearchRequest} from './search-scope.js';
import {assembleDouyinSearch,decodeDouyinSearch,encodeDouyinSearch,DOUYIN_SEARCH_BODY_CAP} from './search-stream.js';
import type {DouyinSearchBatch,DouyinSearchContinuation} from './search-page.js';
import {matchesDouyinSearchId} from './search-page.js';
import {douyinManualVerificationRequest} from './manual-verification-scope.js';
import {douyinSearchDiagnostics} from './search-diagnostics.js';

/** Explicit human authentication phase. No solver, token extraction, replay or
 * automatic account switch. The user interacts with the visible normal page.
 * Only the selected same-page native search response is delivered. */
export async function readDouyinInteractiveSearch(page:Page,keyword:string,deadline:Deadline,signal?:AbortSignal,continuation?:DouyinSearchContinuation,privateDiagnostic?:(value:Record<string,unknown>)=>void):Promise<DouyinSearchBatch>{
 const sink=privateDiagnostic??douyinSearchDiagnostics(),diagnostic=(value:Record<string,unknown>)=>{try{sink?.(value);}catch{}};
 const owner=requireDouyinOperationOwner(),target='/search/'+encodeURIComponent(keyword),offset=continuation?.offset??0;
 diagnostic({responseRole:'start',offset});
 const stats={nativeBatchesRead:0,bootstrapResponses:0,ancillaryIdentityRequests:0,hintRequests:0,blockedRequests:0,retainedBodyBytes:0,manualVerification:true,challengeResponses:0,unconfirmedResponses:0,attemptedSearchRequests:0,verificationRequests:0};
 let finished=false,inFlight=false,bootstrapIndex=0,scrolls=0,documentEpoch=0,closing:Promise<void>|undefined;
 let resolve!:(v:DouyinSearchBatch)=>void,reject!:(e:unknown)=>void;
 const received=new Promise<DouyinSearchBatch>((r,j)=>{resolve=r;reject=j;});void received.catch(()=>{});
 const active=()=>{deadline.remaining();if(signal?.aborted||owner.isStopped())throw new AppError('timeout','人工验证搜索已取消');};
 const fail=(e:unknown)=>{if(!finished){finished=true;reject(e instanceof AppError?e:new AppError('network_error','人工验证搜索未完成'));}};
 const close=()=>closing??=owner.cleanup(()=>page.close());
 const accepted=new WeakMap<Request,number>();
 const facts=(r:Request)=>{let frame:'main'|'child'|'other'='other';try{frame=r.frame().page()!==page?'other':r.frame()===page.mainFrame()?'main':'child';}catch{}return douyinSearchRequest({url:r.url(),method:r.method(),resourceType:r.resourceType(),bodyAbsent:!r.postDataBuffer()?.length,frame},keyword);};
 const handler=(route:Route)=>owner.handler(async()=>{try{
  active();const r=route.request(),u=new URL(r.url()),f=facts(r);
  if(f.role==='deny'&&u.origin==='https://www.douyin.com'&&['/aweme/v1/web/general/search/stream/','/aweme/v1/web/general/search/single/'].includes(u.pathname))diagnostic?.({blockedSearch:true,path:u.pathname,method:r.method(),type:r.resourceType(),offset:u.searchParams.get('offset'),keys:[...u.searchParams.keys()],keywordMatches:u.searchParams.get('keyword')===keyword});
  if(finished){await owner.cleanup(()=>route.abort());return;}
  if(f.role==='search'){
   if(!matchesDouyinSearchId(f.searchId,continuation)){diagnostic?.({blockedSearch:true,searchIdMatchesHistory:false,offset:f.offset});stats.blockedRequests++;await owner.cleanup(()=>route.abort());return;}
   const seed=continuation?.history[bootstrapIndex];
   if(seed&&f.offset===seed.offset){bootstrapIndex++;stats.bootstrapResponses++;await owner.work(()=>route.fulfill({status:200,contentType:'application/json',body:encodeDouyinSearch(seed.envelope)}));return;}
   if(inFlight||f.offset!==offset||bootstrapIndex!==(continuation?.history.length??0)||stats.attemptedSearchRequests>=3){diagnostic({blockedSearch:true,responseRole:'search-scope',offset:f.offset,inFlight});stats.blockedRequests++;await owner.cleanup(()=>route.abort());return;}
   inFlight=true;stats.attemptedSearchRequests++;accepted.set(r,documentEpoch);await owner.work(()=>route.continue());return;
  }
  let frame:'main'|'child'|'other'='other',verificationFrame=false;try{const current=r.frame();frame=current.page()!==page?'other':current===page.mainFrame()?'main':'child';const frameUrl=new URL(current.url());verificationFrame=frame==='child'&&frameUrl.origin==='https://rmc.bytedance.com'&&frameUrl.pathname==='/verifycenter/captcha/v2';}catch{}
  const body=r.postDataBuffer(),role=douyinManualVerificationRequest({url:r.url(),method:r.method(),resourceType:r.resourceType(),bodyAbsent:!body?.length,bodyBytes:body?.length??0,frame,verificationFrame},keyword,stats.challengeResponses>0||stats.unconfirmedResponses>0||inFlight);
  if(role==='deny'||role==='verification'&&stats.verificationRequests>=12){stats.blockedRequests++;if(r.resourceType()==='image'||/\.zijieapi\.com$/.test(u.hostname)||['https://rmc.bytedance.com','https://lf-rc1.yhgfb-cn-static.com'].includes(u.origin))diagnostic?.({blocked:true,origin:u.origin,path:u.pathname.replace(/[A-Za-z0-9_-]{24,}/g,'[opaque]'),method:r.method(),type:r.resourceType(),frame,verificationFrame,challengeObserved:stats.challengeResponses>0,inFlight,keys:[...u.searchParams.keys()]});await owner.cleanup(()=>route.abort());return;}
  if(role==='verification')stats.verificationRequests++;
  if(f.role==='document'){
   if(inFlight||documentEpoch>=2)throw new AppError('parse_failed','人工搜索主文档在读取期间改变');
   documentEpoch++;bootstrapIndex=0;scrolls=0;
  }
  if(f.role==='identity')stats.ancillaryIdentityRequests++;if(f.role==='hint')stats.hintRequests++;
  await owner.work(()=>route.continue());
 }catch(e){fail(e);await owner.cleanup(()=>route.abort()).catch(()=>{});}});
 const verificationUrl=(value:string)=>{const u=new URL(value);return /\.zijieapi\.com$/.test(u.hostname)||['rmc.bytedance.com','p3-catpcha.byteimg.com','p6-catpcha.byteimg.com','p9-catpcha.byteimg.com'].includes(u.hostname)?u:undefined;};
 const failedListener=(r:Request)=>{const u=verificationUrl(r.url());if(u)diagnostic({failureRole:'verification',origin:u.origin,path:u.pathname,type:r.resourceType(),failureCode:r.failure()?.errorText.match(/net::ERR_[A-Z0-9_]+/)?.[0]??'unknown'});};
 const listener=(r:Response)=>{const u=verificationUrl(r.url());if(u)diagnostic({responseRole:'verification',origin:u.origin,path:u.pathname,type:r.request().resourceType(),status:r.status()});if(!accepted.has(r.request()))return;void owner.handler(async()=>{try{
  const epoch=accepted.get(r.request());if(epoch!==documentEpoch)throw new AppError('parse_failed','搜索响应不属于当前主文档');
  active();diagnostic({responseRole:'native-search',status:r.status()});if(r.status()===429)throw new AppError('rate_limited','搜索被限流');if(r.status()!==200)throw new AppError('network_error','搜索响应异常');
  const body=await owner.work(()=>r.body());if(epoch!==documentEpoch||finished)throw new AppError('parse_failed','读取期间搜索文档已改变');if(body.length>DOUYIN_SEARCH_BODY_CAP||r.fromServiceWorker())throw new AppError('parse_failed','搜索响应大小或来源无法核对');
  let envelope:ReturnType<typeof decodeDouyinSearch>;
  try{envelope=decodeDouyinSearch(body);}catch{throw new AppError('parse_failed','搜索响应流编码无法核对',{hint:JSON.stringify({stage:'decode',bytes:body.length,jsonPrefix:/^\s*\{/.test(body.toString('utf8',0,16)),chunkPrefix:/^[0-9a-fA-F]{1,8}\r\n/.test(body.toString('utf8',0,12))})});}
  diagnostic?.({nativeEnvelope:redactDouyin(envelope,{fixture:true})});let json:Record<string,unknown>;
  try{json=assembleDouyinSearch(envelope,keyword);}catch(e){if(e instanceof AppError&&e.code==='risk_control'){stats.challengeResponses++;inFlight=false;return;}const last=envelope.documents.at(-1);if(e instanceof AppError&&e.code==='parse_failed'&&last?.status_code===0&&last.result_status===5&&Array.isArray(last.data)&&last.data.length===0&&last.cursor===0&&last.has_more===0&&last.search_nil_info&&typeof last.search_nil_info==='object'){stats.unconfirmedResponses++;inFlight=false;return;}throw new AppError('parse_failed','搜索流片段未形成可确认业务批',{hint:JSON.stringify({stage:'assemble',format:envelope.format,documents:envelope.documents.map(d=>({status:typeof d.status_code==='number'?d.status_code:null,resultStatus:typeof d.result_status==='number'?d.result_status:null,ack:typeof d.ack==='number'?d.ack:null,count:Array.isArray(d.data)?d.data.length:null,cursor:typeof d.cursor==='number'?d.cursor:null,hasMore:typeof d.has_more==='number'?d.has_more:null,nilPresent:!!d.search_nil_info,keywordMatched:!(d.global_doodle_config as {keyword?:unknown}|undefined)?.keyword||(d.global_doodle_config as {keyword?:unknown}).keyword===keyword}))})});}
  const u=new URL(page.url());if(u.origin!=='https://www.douyin.com'||u.pathname!==target)throw new AppError('parse_failed','人工搜索页面来源已改变');
  stats.nativeBatchesRead=1;stats.retainedBodyBytes=body.length;
  if(!finished){finished=true;resolve({json:redactDouyin(json),envelope:redactDouyin(envelope),collectedAt:new Date().toISOString(),pageUrl:u.origin+u.pathname+'?type=general',endpoint:new URL(r.url()).pathname,offset,observation:{...stats}});}
 }catch(e){fail(e);}});};
 const abort=()=>{fail(new AppError('timeout','人工验证搜索已取消'));void close().catch(()=>{});};
 try{
  active();signal?.addEventListener('abort',abort,{once:true});await owner.work(()=>page.context().routeWebSocket('**/*',ws=>owner.handler(()=>owner.cleanup(()=>ws.close()))));page.on('response',listener);page.on('requestfailed',failedListener);await owner.work(()=>page.context().route('**/*',handler));
  await owner.work(()=>page.goto('https://www.douyin.com'+target+'?type=general',{waitUntil:'domcontentloaded',timeout:deadline.remaining()}));
  while(!finished){
   active();if(continuation&&bootstrapIndex>scrolls){
    const seed=continuation.history[bootstrapIndex-1]!,data=assembleDouyinSearch(seed.envelope,keyword).data as Array<{aweme_info?:{aweme_id?:string}}>;
    const ids=data.flatMap(row=>typeof row.aweme_info?.aweme_id==='string'?[row.aweme_info.aweme_id]:[]);
    const scrollEpoch=documentEpoch,scrollBootstrap=bootstrapIndex;
    const moved=await owner.work(()=>page.evaluate(({ids,keyword,target})=>{
     if(location.pathname!==target||(document.querySelector('input[data-e2e="searchbar-input"]') as HTMLInputElement|null)?.value!==keyword)return false;
     const wanted=new Set(ids),owners=new Set<Element>();
     for(const a of Array.from(document.querySelectorAll<HTMLAnchorElement>('a[href]'))){const u=new URL(a.href),id=/^\/video\/(\d+)\/?$/.exec(u.pathname)?.[1]??u.searchParams.get('modal_id');if(u.origin!==location.origin||!id||!wanted.has(id)||a.getBoundingClientRect().height<=0)continue;let e=a.parentElement;while(e&&!(e.clientHeight>100&&e.scrollHeight>e.clientHeight+30&&['auto','scroll'].includes(getComputedStyle(e).overflowY)))e=e.parentElement;if(e)owners.add(e);}
     if(owners.size!==1)return false;const e=[...owners][0]!;e.scrollTop=e.scrollHeight;return true;
    },{ids,keyword,target})).catch(error=>{if(documentEpoch===scrollEpoch)throw error;active();return false;});if(moved&&documentEpoch===scrollEpoch&&bootstrapIndex===scrollBootstrap)scrolls=scrollBootstrap;
   }
   if(!finished)await owner.work(()=>page.waitForTimeout(Math.min(100,deadline.remaining())));
  }
  return await received;
 }catch(e){fail(e);return await received;}finally{finished=true;signal?.removeEventListener('abort',abort);page.off('response',listener);page.off('requestfailed',failedListener);await close();}
}
