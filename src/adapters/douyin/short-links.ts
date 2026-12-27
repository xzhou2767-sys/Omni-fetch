import {Deadline} from '../../core/deadline.js';
import {AppError} from '../../core/errors.js';
import {assertSessionLease,retainSessionLeaseRoot,type SessionLease} from '../../core/session.js';
import {DouyinOperationOwner} from './ownership.js';
import {parseDouyinInput,DOUYIN_AWEME_ID} from './refs.js';
import type {DouyinNativeBatch} from './page.js';

const key=(value:string)=>value.toLowerCase().replace(/[^a-z0-9]/g,'');
const selectors=new Set(['modalid','awemeid','itemid','videoid','noteid']);
const visitors=new Set(['mstoken','abogus','xbogus']);
const secondary=/^(?:url|uri|link|redirect|deeplink|target|jump|next|return|callback|continue|schema|scheme|open|back|fallback|destination|dest)(?:url|uri|to|target|link)?$/;
const credentials=/(?:token|cookie|authorization|credential|password|passwd|csrf|xsrf|session|passport|ticket|account|^sid|^ssid|^uidtt|^ttsid|^ttwid$|^odin|^nmh$|^auth$|^jwt$|^sso|^pwd$|^secret$|^apikey$|^bearer$)/;
const writes=/^(?:method|action|write|like|digg|follow|favorite|comment|delete|publish|commit)$/;
const unsupported=():never=>{throw new AppError('unsupported','短链重定向超出已验证的视频文档范围');};

/** Original Location validation before the next dispatch. Never decodes a shortcode.
 * Known selectors cannot select a second item; unknown query semantics are not
 * claimed understood. Only bounded original document parameters are used. */
export function shortVideoDocument(value:string,base?:string,boundId?:string):{url:URL;id:string}{
  if(value.length>8192||/[\\\u0000-\u0020\u007f]/.test(value)||value.includes('#')||/(?:^|\/)(?:\.|%2e){1,2}(?:\/|$)/i.test(value.split('?')[0]!))return unsupported();
  let url:URL;try{url=new URL(value,base);}catch{return unsupported();}
  if(url.href.length>8192||url.protocol!=='https:'||url.port||url.username||url.password||/^(?:https:)?\/\/[^/]*@/i.test(value))return unsupported();
  const path=url.hostname==='www.iesdouyin.com'?/^\/share\/video\/([0-9]{15,25})\/?$/:url.hostname==='www.douyin.com'?/^\/video\/([0-9]{15,25})\/?$/:undefined;
  const id=path?.exec(url.pathname)?.[1];if(!id||boundId&&id!==boundId)return unsupported();
  const pairs=[...url.searchParams];if(pairs.length>32)return unsupported();
  for(const [name,v]of pairs){const k=key(name);if((!visitors.has(k)&&credentials.test(k))||secondary.test(k)||writes.test(k)||selectors.has(k)&&(k==='noteid'||v!==id))return unsupported();}
  return {url,id};
}
export interface ShortLinkDependencies {fetch?:typeof fetch;closeTimeoutMs?:number}
export interface VideoInputResolution {
  inputURL:string;hops:Array<{status:number;origin:string;path:string}>;
  routeStartedAt:string;routeFinishedAt:string;resolvedId:string;limitations:string[];
}
export interface ResolvedVideoShort {id:string;inputResolution:VideoInputResolution;observedURLs:string[]}

/** Headers only. Closing means original fetch + real Response.body.cancel settled,
 * not every undici socket closed. One owner and one 10s cleanup grace. */
export async function resolveVideoShort(input:string,lease:SessionLease,deadline:Deadline,signal?:AbortSignal,deps:ShortLinkDependencies={}):Promise<ResolvedVideoShort>{
  const parsed=parseDouyinInput(input);if(parsed.kind!=='url'||!parsed.shortLink)throw new AppError('invalid_argument','需要标准视频短链');
  const stage=new Deadline(Math.min(15000,deadline.remaining()));
  const owner=new DouyinOperationOwner(deadline,signal,()=>stage.remaining());
  const controller=new AbortController(),cancelled=new WeakMap<Response,Promise<void>>();
  const check=()=>{assertSessionLease(lease,'douyin');deadline.remaining();stage.remaining();if(signal?.aborted)throw new AppError('timeout','抖音调用已取消');};
  const abort=()=>controller.abort();signal?.addEventListener('abort',abort,{once:true});
  const cancel=(response:Response)=>{let p=cancelled.get(response);if(!p){p=owner.cleanup(async()=>{if(response.body)await response.body.cancel();});cancelled.set(response,p);}return p;};
  let inFlightFetch:Promise<Response>|undefined,result:ResolvedVideoShort|undefined,failure:unknown;
  const started=new Date().toISOString(),hops:VideoInputResolution['hops']=[],observedURLs:string[]=[];
  try{
    check();let current=parsed.url,id:string|undefined;const seen=new Set<string>();
    for(let ordinal=0;ordinal<3;ordinal++){
      check();const document=new URL(current),identity=document.origin+document.pathname.replace(/\/$/,'');if(seen.has(identity))return unsupported();seen.add(identity);observedURLs.push(current);
      const facts=await owner.work(async()=>{
        // Actual fetch creation is inside the registered original factory.
        check();inFlightFetch=(deps.fetch??globalThis.fetch)(current,{method:'GET',redirect:'manual',credentials:'omit',signal:controller.signal});
        const response=await inFlightFetch;
        try{return {status:response.status,location:response.headers.get('location')};}
        finally{await cancel(response);}
      });
      check();const at=new URL(current);hops.push({status:facts.status,origin:at.origin,path:at.pathname});
      if([301,302,303,307,308].includes(facts.status)){
        if(ordinal===2||!facts.location)return unsupported();
        const next=shortVideoDocument(facts.location,current,id);id??=next.id;current=next.url.href;continue;
      }
      if(facts.status!==200||!id||at.hostname!=='www.douyin.com')throw new AppError('parse_failed','短链未取得最终视频路由；HTTP状态不证明作品可见性');
      shortVideoDocument(current,undefined,id);
      result={id,observedURLs,inputResolution:{inputURL:parsed.url,hops,routeStartedAt:started,routeFinishedAt:new Date().toISOString(),resolvedId:id,limitations:['route headers only; response bodies cancelled without reading HTML/JS/media','Location query omitted; observed document origin/path URL echoes (including trailing-slash and reordered-query variants) lose query in derived output; other paths unchanged; routing time is not XHR collection time','bound native public desc/title/author and attachment identity fields retain public values, including empty text; only their explicit document URL queries are projected','only actual native echoes and actual URL fields are projected; verified code-derived source and routing facts are assembled afterward','original fetch/body cancellation settled, not all undici socket closure']}};break;
    }
  }catch(error){failure=error instanceof AppError?error:new AppError('network_error','短链匿名HTTP读取失败');}
  finally{
    // No confirmation before original late fetch and real cancellation have ended.
    owner.stop();controller.abort();
    try{await owner.finish(async()=>{if(inFlightFetch)await inFlightFetch.then(response=>cancel(response),()=>{});},deps.closeTimeoutMs??10000);}
    catch{retainSessionLeaseRoot(lease,'douyin');failure=new AppError('internal','短链原始fetch或body取消未确认，根锁已保留');}
    signal?.removeEventListener('abort',abort);
  }
  if(failure)throw failure;check();if(!result)throw new AppError('parse_failed','短链未取得视频路由');return result;
}

/** ACTUAL source is checked before projection, never overwritten with expectation.
 * This closure is short-only, preserving the older ID/long URL behavior. */
export function assertShortVideoBatch(batch:DouyinNativeBatch,id:string):void{
  try{
    const page=shortVideoDocument(batch.source.pageUrl,undefined,id);
    const endpoint=new URL(batch.source.endpoint,batch.source.pageUrl);
    if((batch.json as {aweme_detail?:{aweme_id?:unknown}})?.aweme_detail?.aweme_id!==id||page.url.hostname!=='www.douyin.com'||batch.source.identity!=='anonymous'||batch.source.requestParameters.aweme_id!==id||endpoint.origin!=='https://www.douyin.com'||endpoint.pathname!=='/aweme/v1/web/aweme/detail/'||endpoint.searchParams.has('aweme_id')&&endpoint.searchParams.get('aweme_id')!==id||batch.observation.acceptedNativeBatches!==1)throw Error('source mismatch');
  }catch{throw new AppError('parse_failed','短链路由与实际视频批次来源不一致');}
}

/** Non-mutating projection: explicit URL values/keys and full percent URLs for
 * observed document origin/path (optional trailing slash) lose query regardless
 * of parameter order. Other paths and exact same-name value rules stay separate.
 * JSON strings are traversed; arbitrary unknown obfuscations are not detected.
 * Call on actual native data or individual actual URLs, never assembled DTO facts.
 * Only explicit public leaf roles under the bound primary aweme_detail bypass
 * query-name coincidence masking; their strings still undergo URL projection. */
export function projectShortNavigation<T>(value:T,observedURLs:string[],publicId?:string):T{
  const document=(u:URL)=>u.origin+u.pathname.replace(/\/$/,'');
  const documents=new Set(observedURLs.map(raw=>document(new URL(raw)))),values=new Map<string,Set<string>>();
  type FieldPath=Array<string|number>|null;
  const bound=!!publicId&&DOUYIN_AWEME_ID.test(publicId)&&(value as {aweme_detail?:{aweme_id?:unknown}})?.aweme_detail?.aweme_id===publicId;
  const publicRole=(path:FieldPath):boolean=>{
    if(!bound||!path||path[0]!=='aweme_detail')return false;const [,a,b,c,d,e]=path;
    if(path.length===2)return ['aweme_id','desc','title'].includes(String(a));
    if(a==='author'&&path.length===3)return ['nickname','uid','sec_uid','unique_id','short_id','avatar_uri'].includes(String(b));
    if(a==='images'&&typeof b==='number'&&path.length===4)return c==='uri'||c==='url_key';
    if(a!=='video')return false;
    if(b==='play_addr'&&path.length===4)return c==='uri'||c==='url_key';
    if(b!=='bit_rate'||typeof c!=='number')return false;
    return path.length===5&&(d==='gear_name'||d==='format')||path.length===6&&d==='play_addr'&&(e==='uri'||e==='url_key');
  };
  for(const raw of observedURLs){const u=new URL(raw);
    for(const [k,v]of u.searchParams){if(selectors.has(key(k)))continue;const set=values.get(key(k))??new Set<string>();set.add(v);values.set(key(k),set);}
  }
  const url=(text:string):string=>{
    if(!/^https?:\/\/[^\s]+$/i.test(text))return text;
    try{const u=new URL(text);return u.search&&documents.has(document(u))?u.origin+u.pathname+u.hash:text;}catch{return text;}
  };
  const percent=(text:string):string=>{
    if(!/^https?%3a%2f%2f\S+$/i.test(text))return text;
    try{const decoded=decodeURIComponent(text),safe=url(decoded);return safe===decoded?text:encodeURIComponent(safe);}catch{return text;}
  };
  const string=(s:string,urlOnly=false):string=>{
    if(/^\s*[\[{]/.test(s)){try{return JSON.stringify(walk(JSON.parse(s),null,urlOnly));}catch{/* plain string */}}
    if(/^https?:\/\/\S+$/i.test(s))return url(s);if(/^https?%3a%2f%2f\S+$/i.test(s))return percent(s);
    return s.replace(/https?:\/\/[^\s"'<>()[\]{}]+|https?%3a%2f%2f[^\s"'<>()[\]{}]+/gi,v=>/^https?:\/\//i.test(v)?url(v):percent(v));
  };
  const walk=(v:unknown,path:FieldPath=[],urlOnly=false):unknown=>{
    if(typeof v==='string')return string(v,urlOnly||publicRole(path));if(Array.isArray(v))return v.map((item,index)=>walk(item,path===null?null:[...path,index],urlOnly));if(!v||typeof v!=='object')return v;
    const entries=Object.entries(v),record=v as Record<string,unknown>,named=typeof record.name==='string'?values.get(key(record.name)):undefined;
    const reserved=new Set(entries.map(([k])=>k).filter(k=>string(k,urlOnly)===k)),used=new Set<string>();
    return Object.fromEntries(entries.map(([k,item])=>{let safe=string(k,urlOnly);if(used.has(safe)||safe!==k&&reserved.has(safe)){const base=safe;let n=2;do{safe=base+' [redacted-key-'+n+++']';}while(used.has(safe)||reserved.has(safe));}used.add(safe);
      const next=path===null?null:[...path,k];return [safe,typeof item==='string'&&!urlOnly&&!publicRole(next)&&(values.get(key(k))?.has(item)||k==='value'&&named?.has(item))?'[REDACTED]':walk(item,next,urlOnly)];}));
  };
  return walk(value) as T;
}
