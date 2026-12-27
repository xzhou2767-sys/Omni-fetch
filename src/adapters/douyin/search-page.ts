import type {Page,Request,Response,Route} from 'playwright';
import {AppError} from '../../core/errors.js';
import type {Deadline} from '../../core/deadline.js';
import {requireDouyinOperationOwner} from './ownership.js';
import {redactDouyin} from './redaction.js';
import {douyinSearchRequest} from './search-scope.js';
import {assembleDouyinSearch,decodeDouyinSearch,encodeDouyinSearch,DOUYIN_SEARCH_BODY_CAP,type DouyinSearchEnvelope} from './search-stream.js';

export interface DouyinSearchSeed {offset:number;envelope:DouyinSearchEnvelope;collectedAt:string}
export interface DouyinSearchContinuation {version:1;kind:'search';keyword:string;offset:number;history:DouyinSearchSeed[]}
export interface DouyinSearchBatch {json:Record<string,unknown>;envelope:DouyinSearchEnvelope;collectedAt:string;pageUrl:string;endpoint:string;offset:number;observation:{nativeBatchesRead:number;bootstrapResponses:number;ancillaryIdentityRequests:number;hintRequests:number;blockedRequests:number;retainedBodyBytes:number}}
const historyBytes=8*1024*1024;
/** Match only identifiers already present in this signed same-query history.
 * No search_id or signature is synthesized or copied into a platform request. */
export function matchesDouyinSearchId(value:string|undefined,continuation?:DouyinSearchContinuation):boolean{
 if(value===undefined)return true;
 return !!continuation?.history.some(s=>s.envelope.documents.some(d=>{
  const log=d.log_pb as {impr_id?:unknown}|undefined,extra=d.extra as {logid?:unknown}|undefined;
  return log?.impr_id===value||extra?.logid===value;
 }));
}
export function parseDouyinSearchContinuation(value:unknown,keyword:string):DouyinSearchContinuation {
 const c=value as DouyinSearchContinuation;
 if(!c||typeof c!=='object'||Object.keys(c).some(k=>!['version','kind','keyword','offset','history'].includes(k))||c.version!==1||c.kind!=='search'||c.keyword!==keyword||!Number.isSafeInteger(c.offset)||c.offset<=0||!Array.isArray(c.history)||!c.history.length||c.history.length>8)throw new AppError('invalid_argument','搜索续取材料与本次关键词不一致');
 let expected=0;for(const s of c.history){if(!s||s.offset!==expected||typeof s.collectedAt!=='string'||!Number.isFinite(Date.parse(s.collectedAt)))throw new AppError('invalid_argument','搜索恢复批次链不连续');const page=assembleDouyinSearch(s.envelope,keyword);if(page.has_more!==1||Number(page.cursor)<=expected)throw new AppError('invalid_argument','搜索恢复批次没有原生前进依据');expected=Number(page.cursor);}
 if(expected!==c.offset||Buffer.byteLength(JSON.stringify(c))>historyBytes)throw new AppError('invalid_argument','搜索恢复材料超限或定位冲突');return c;
}
export function nextDouyinSearchContinuation(keyword:string,batch:DouyinSearchBatch,previous?:DouyinSearchContinuation):DouyinSearchContinuation|undefined {
 if(batch.json.has_more!==1||!Number.isSafeInteger(batch.json.cursor)||Number(batch.json.cursor)<=batch.offset)return;
 const result:DouyinSearchContinuation={version:1,kind:'search',keyword,offset:Number(batch.json.cursor),history:[...(previous?.history??[]),{offset:batch.offset,envelope:batch.envelope,collectedAt:batch.collectedAt}]};
 if(result.history.length>8||Buffer.byteLength(JSON.stringify(result))>historyBytes)return;return result;
}

/** One new native batch per operation. Previous batches are replayed locally
 * only to let the normal page generate the next request; no signatures/fetch
 * parameters are synthesized, and all replay reads are disclosed separately. */
export async function readDouyinSearchPage(page:Page,keyword:string,deadline:Deadline,signal?:AbortSignal,continuation?:DouyinSearchContinuation):Promise<DouyinSearchBatch>{
 const owner=requireDouyinOperationOwner(),target='/search/'+encodeURIComponent(keyword),offset=continuation?.offset??0;
 const stats={nativeBatchesRead:0,bootstrapResponses:0,ancillaryIdentityRequests:0,hintRequests:0,blockedRequests:0,retainedBodyBytes:0};
 let finished=false,resolve!:(batch:DouyinSearchBatch)=>void,reject!:(e:unknown)=>void,bootstrapIndex=0,documents=0,scrolls=0,closing:Promise<void>|undefined;
 const received=new Promise<DouyinSearchBatch>((r,j)=>{resolve=r;reject=j;});void received.catch(()=>{});
 const accepted=new WeakSet<Request>(),seen=new Set<string>();
 const active=()=>{deadline.remaining();if(signal?.aborted||owner.isStopped())throw new AppError('timeout','搜索读取已取消');};
 const fail=(error:unknown)=>{if(!finished){finished=true;reject(error instanceof AppError?error:new AppError('network_error','抖音搜索未完成'));}};
 const close=()=>closing??=owner.cleanup(()=>page.close());
 const facts=(r:Request)=>{let frame:'main'|'child'|'other'='other';try{frame=r.frame().page()!==page?'other':r.frame()===page.mainFrame()?'main':'child';}catch{}return douyinSearchRequest({url:r.url(),method:r.method(),resourceType:r.resourceType(),bodyAbsent:!r.postDataBuffer()?.length,frame},keyword);};
 const routeHandler=(route:Route)=>owner.handler(async()=>{try{
  active();const request=route.request(),f=facts(request);let allow=!finished;
  if(f.role==='search'){
   if(!matchesDouyinSearchId(f.searchId,continuation)){stats.blockedRequests++;await owner.cleanup(()=>route.abort());return;}
   const seed=continuation?.history[bootstrapIndex];
   if(allow&&seed&&f.offset===seed.offset){bootstrapIndex++;stats.bootstrapResponses++;await owner.work(()=>route.fulfill({status:200,contentType:'application/json',body:encodeDouyinSearch(seed.envelope)}));return;}
   allow&&=stats.nativeBatchesRead===0&&f.offset===offset&&bootstrapIndex===(continuation?.history.length??0);
   if(allow){stats.nativeBatchesRead++;accepted.add(request);}
  }else if(f.role==='document')allow&&=++documents<=1;
  else if(f.role==='deny')allow=false;
  else if(f.key){if(seen.has(f.key))allow=false;else{seen.add(f.key);if(f.role==='identity')stats.ancillaryIdentityRequests++;if(f.role==='hint')stats.hintRequests++;}}
  if(allow)await owner.work(()=>route.continue());else{stats.blockedRequests++;await owner.cleanup(()=>route.abort());}
 }catch(error){fail(error);await owner.cleanup(()=>route.abort()).catch(()=>{});}});
 const listener=(response:Response)=>{if(!accepted.has(response.request()))return;void owner.handler(async()=>{try{
  active();if(response.status()===429)throw new AppError('rate_limited','抖音搜索被限流');if(response.status()!==200)throw new AppError('network_error','抖音搜索响应异常');if(response.fromServiceWorker())throw new AppError('parse_failed','搜索响应来源不可核对');
  const size=Number(response.headers()['content-length']);if(Number.isFinite(size)&&size>DOUYIN_SEARCH_BODY_CAP)throw new AppError('parse_failed','搜索响应超过保留上限');
  const body=await owner.work(()=>response.body());active();const native=decodeDouyinSearch(body),json=assembleDouyinSearch(native,keyword),envelope=redactDouyin(native);
  const current=new URL(page.url());if(current.origin!=='https://www.douyin.com'||current.pathname!==target)throw new AppError('parse_failed','搜索页面来源已改变');
  stats.retainedBodyBytes=body.length;active();if(!finished){finished=true;resolve({json:redactDouyin(json),envelope,collectedAt:new Date().toISOString(),pageUrl:current.origin+current.pathname+'?type=general',endpoint:new URL(response.url()).pathname,offset,observation:{...stats}});}
 }catch(error){fail(error);}});};
 const abort=()=>{fail(new AppError('timeout','抖音搜索已取消'));void close().catch(()=>{});};
 try{
  active();signal?.addEventListener('abort',abort,{once:true});page.on('response',listener);await owner.work(()=>page.context().route('**/*',routeHandler));
  await owner.work(()=>page.goto('https://www.douyin.com'+target+'?type=general',{waitUntil:'domcontentloaded',timeout:deadline.remaining()}));
  while(!finished){
   active();const title=await owner.work(()=>page.title());if(title.trim()==='验证码中间页')throw new AppError('risk_control','抖音搜索要求人工安全验证');
   if(continuation&&bootstrapIndex>scrolls){
    const seed=continuation.history[bootstrapIndex-1]!,data=assembleDouyinSearch(seed.envelope,keyword).data as Array<{aweme_info?:{aweme_id?:string}}>;
    const ids=data.flatMap(row=>typeof row.aweme_info?.aweme_id==='string'?[row.aweme_info.aweme_id]:[]);
    const scrolled=await owner.work(()=>page.evaluate(({ids,keyword,target})=>{
     if(location.origin!=='https://www.douyin.com'||location.pathname!==target||(document.querySelector('input[data-e2e="searchbar-input"]') as HTMLInputElement|null)?.value!==keyword)return false;
     const wanted=new Set(ids),anchors=Array.from(document.querySelectorAll<HTMLAnchorElement>('a[href]')).filter(a=>{try{const u=new URL(a.href),id=/^\/video\/(\d+)\/?$/.exec(u.pathname)?.[1]??u.searchParams.get('modal_id'),r=a.getBoundingClientRect();return u.origin===location.origin&&!!id&&wanted.has(id)&&r.width>0&&r.height>0;}catch{return false;}}),owners=new Set<Element>();
     for(const a of anchors){let e=a.parentElement;while(e&&!(e.clientHeight>100&&e.scrollHeight>e.clientHeight+30&&['auto','scroll'].includes(getComputedStyle(e).overflowY)))e=e.parentElement;if(e)owners.add(e);}
     if(owners.size!==1)return false;const e=[...owners][0]!;if(!anchors.every(a=>e.contains(a)))return false;e.scrollTop=e.scrollHeight;return true;
    },{ids,keyword,target}));if(scrolled)scrolls=bootstrapIndex;
   }
   if(!finished)await owner.work(()=>page.waitForTimeout(Math.min(100,deadline.remaining())));
  }
  return await received;
 }catch(error){fail(error);return await received;}
 finally{finished=true;signal?.removeEventListener('abort',abort);page.off('response',listener);await close();}
}
