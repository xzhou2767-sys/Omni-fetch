import {AsyncLocalStorage} from 'node:async_hooks';
import {createHash} from 'node:crypto';
const requests=new AsyncLocalStorage<Record<string,unknown>>();
export function withHandoffRequest<T>(request:Record<string,unknown>,task:()=>T):T{return requests.run(request,task);}
export function handoffRequestDigest(request:Record<string,unknown>):string{
 const canonical=(v:unknown):unknown=>Array.isArray(v)?v.map(canonical):v&&typeof v==='object'?Object.fromEntries(Object.entries(v).filter(([,x])=>x!==undefined).sort(([a],[b])=>a.localeCompare(b)).map(([k,x])=>[k,canonical(x)])):v;
 const {timeout_ms:_ms,timeoutMs:_time,preset:_preset,...scope}=request;
 return createHash('sha256').update(JSON.stringify(canonical({...scope,platform:scope.platform??'bilibili',account:scope.account??'default'}))).digest('hex');
}
export function currentHandoffRequest():Readonly<Record<string,unknown>>|undefined{return requests.getStore();}
export function currentHandoffRequestDigest():string|undefined{const request=requests.getStore();return request?handoffRequestDigest(request):undefined;}
