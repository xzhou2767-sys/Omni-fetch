import {lstat,realpath} from 'node:fs/promises';
import {opsLock,safePath} from './ops-storage.js';
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, readdir, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { config } from "./config.js";
import { AppError } from "./errors.js";
import { logger } from "./logger.js";
import type { ContentItem, ListBatch, ListKind, ListResult, Platform } from "./types.js";

export interface CursorStore { dir: string; ttlMs: number; maxBytes?:number }
export const defaultCursorStore: CursorStore = { dir: config.cursorDir, ttlMs: config.cursorTtlMs,maxBytes:config.cursorMaxBytes };
export interface ListScope { platform: Platform; kind: ListKind; partitionId?: string }
/** Native continuation is adapter-owned; core neither guesses page nor signs platform requests. */
export interface NativeListBatch {
  items: ContentItem[];
  batch: ListBatch;
  orderSource: string;
  hasMore: boolean | null;
  continuation?: unknown;
  total?: number;
  raw: unknown;
}
export interface ListSnapshot extends NativeListBatch, ListScope {
  version: 1;
  session: string;
  principalSession?:string;
  expiresAt: number;
}
export interface SnapshotHandle { id: string; digest: string; key: string; snapshot: ListSnapshot; offset: number }
const HEX = /^[a-f0-9]{64}$/;
const expired = (message: string) => new AppError("cursor_expired", message, {hint:"不带 cursor 重新读取；不会自动重拉首页"});
const invalid = (message: string) => new AppError("invalid_argument", message, {hint:"原样传回上次 list 的 nextCursor，保持 kind/partitionId/登录会话不变"});
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const mac = (id: string, offset: number, hash: string, key: string) => createHmac("sha256",Buffer.from(key,"hex")).update(id+":"+offset+":"+hash).digest("hex");

const cursorPathIdentity=(dir:string)=>process.platform==='win32'?path.resolve(dir).toLowerCase():path.resolve(dir);
const managedCursorRoot=(store:CursorStore)=>path.basename(cursorPathIdentity(store.dir))==='list-snapshots'&&path.basename(path.dirname(cursorPathIdentity(store.dir)))==='cache'?path.dirname(path.dirname(path.resolve(store.dir))):undefined;
const cursorRoot=(store:CursorStore)=>managedCursorRoot(store)??config.dataDir;
const cursorLockName=(store:CursorStore,name:string)=>managedCursorRoot(store)?name:'custom-'+createHash('sha256').update(cursorPathIdentity(store.dir)).digest('hex')+'-'+name;
export async function cursorFileUse<T>(store:CursorStore,name:string,run:()=>Promise<T>,budget=5000):Promise<T>{return opsLock(cursorRoot(store),cursorLockName(store,'cursor-'+name),run,budget);}
async function readSnapshotFile(store:CursorStore,id:string):Promise<string>{return cursorFileUse(store,id+'.json',async()=>{const file=await safePath(store.dir,id+'.json'),s=await lstat(file);if(!s.isFile()||s.size>16*1024*1024)throw Error('unsafe snapshot');return readFile(file,'utf8');});}
export function isOwnedCursorRecord(outer:any):boolean{try{if(!outer||typeof outer.text!=='string'||!HEX.test(outer.key)||Object.keys(outer).some(k=>!['text','key'].includes(k)))return false;const v=JSON.parse(outer.text);if(!Number.isFinite(v.expiresAt))return false;if(v.version===1)return v.platform==='bilibili'&&['trending','feed','partition'].includes(v.kind)&&Array.isArray(v.items)&&v.batch&&typeof v.session==='string';if(v.version===2){pageScopeKey(v.scope);return Array.isArray(v.page?.positions)&&[true,false,null].includes(v.page.hasMore);}return false;}catch{return false;}}
async function writeSnapshotRecord(store:CursorStore,id:string,key:string,text:string){
 const bytes=JSON.stringify({key,text}),maximum=store.maxBytes??config.cursorMaxBytes;await safePath(store.dir);await mkdir(store.dir,{recursive:true});await safePath(store.dir);
 await opsLock(cursorRoot(store),cursorLockName(store,'cursor-capacity'),async()=>{let size=0,count=0;for(const name of await readdir(store.dir)){if(!/^[a-f0-9]{32}[.]json$/.test(name))continue;const st=await lstat(await safePath(store.dir,name));if(st.isFile()){size+=st.size;count++;}}if(count>=4096||!Number.isSafeInteger(maximum)||maximum<1||size+Buffer.byteLength(bytes)>maximum)throw new AppError('internal','本地游标缓存容量不足；未截断或删除有效快照',{hint:'显式运行 cleanup 或调整 OMNI_CURSOR_MAX_BYTES；不会重新取批'});
 const file=await safePath(store.dir,id+'.json'),temp=file+'.'+randomBytes(4).toString('hex')+'.tmp';try{await writeFile(temp,bytes,{encoding:'utf8',flag:'wx',mode:0o600});await rename(temp,file);}finally{await unlink(temp).catch(()=>{});}});
}
export async function saveSnapshot(snapshot: ListSnapshot, store = defaultCursorStore): Promise<SnapshotHandle> {
  const id=randomBytes(16).toString("hex"), key=randomBytes(32).toString("hex");
  const text=JSON.stringify(snapshot), hash=digest(text);
  await writeSnapshotRecord(store,id,key,text);
  await cleanupExpired(store).catch(cause=>logger.warn("list snapshot cleanup failed",{error:String(cause)}));
  return {id,digest:hash,key,snapshot,offset:0};
}
/** Token authenticates offset plus a digest of ALL data, expiry, scope and provenance. */
export function createCursor(handle: SnapshotHandle, offset: number): string {
  if(!Number.isSafeInteger(offset)||offset<0||offset>handle.snapshot.items.length) throw invalid("游标偏移越界");
  return ["f02",handle.id,String(offset),handle.digest,mac(handle.id,offset,handle.digest,handle.key)].join(".");
}
export async function loadCursor(token: string, scope: ListScope, session: string, store=defaultCursorStore,principalSession?:string): Promise<SnapshotHandle> {
  if(typeof token!=="string"||token.length>512)throw invalid("游标格式无效");
  const parts=token.split(".");
  const [v,id,offsetText,hash,signature]=parts;
  if(parts.length!==5||v!=="f02"||!id||!(/^[a-f0-9]{32}$/).test(id)||!offsetText||!(/^(0|[1-9][0-9]*)$/).test(offsetText)||!hash||!HEX.test(hash)||!signature||!HEX.test(signature))throw invalid("游标格式无效");
  let stored:{key:string;text:string};
  try {stored=JSON.parse(await readSnapshotFile(store,id)) as typeof stored;}
  catch {throw expired("游标对应的本地快照已不存在或损坏");}
  if(!stored||typeof stored.text!=="string"||typeof stored.key!=="string"||!HEX.test(stored.key))throw expired("列表快照完整性校验失败");
  const offset=Number(offsetText);
  const expected=mac(id,offset,hash,stored.key);
  if(!Number.isSafeInteger(offset)||!timingSafeEqual(Buffer.from(signature,"hex"),Buffer.from(expected,"hex")))throw invalid("游标签名无效，偏移或内容被修改");
  if(digest(stored.text)!==hash)throw expired("列表快照完整性校验失败");
  let snapshot:ListSnapshot;
  try {snapshot=JSON.parse(stored.text) as ListSnapshot;}catch{throw expired("列表快照损坏");}
  if(snapshot.version!==1||!Array.isArray(snapshot.items)||offset>snapshot.items.length||!Number.isFinite(snapshot.expiresAt))throw expired("列表快照结构无效");
  if(Date.now()>=snapshot.expiresAt)throw expired("列表游标已过期");
  if(snapshot.platform!==scope.platform||snapshot.kind!==scope.kind||(snapshot.partitionId??null)!==(scope.partitionId??null))throw invalid("游标的 platform/kind/partitionId 与本次请求不一致");
  if(snapshot.session!==session&&(!snapshot.principalSession||!principalSession||snapshot.principalSession!==principalSession))throw invalid("游标属于另一账号会话或本地登录态已更换");
  return {id,digest:hash,key:stored.key,snapshot,offset};
}
/** Delivery never fetches; even a final native batch retains its undelivered items. */
export function deliverSnapshot(handle:SnapshotHandle,limit:number|undefined,cached:boolean):ListResult {
  const s=handle.snapshot, start=handle.offset;
  const end=Math.min(s.items.length,start+(limit??s.items.length));
  const remaining=s.items.length-end;
  const hasMore=remaining>0?true:s.hasMore;
  const nextCursor=remaining>0||(hasMore!==false&&s.continuation!==undefined)?createCursor(handle,end):null;
  return {platform:s.platform,kind:s.kind,...(s.partitionId!==undefined?{partitionId:s.partitionId}:{}),items:s.items.slice(start,end),batch:s.batch,orderSource:s.orderSource,source:s.batch.source,
    nextCursor,hasMore,...(s.total!==undefined?{total:s.total}:{}),fetchedAt:s.batch.collectedAt,fromSnapshot:cached,cached,
    delivery:{offset:start,remaining,nativeBatchesRead:cached?0:1,boundary:remaining>0?"remainder":hasMore===false?"platform_end":hasMore===true?"batch_end":"unknown"},raw:s.raw};
}
export async function cleanupExpired(store=defaultCursorStore):Promise<number>{
  let names:string[];try{names=await readdir(store.dir);}catch{return 0;}
  let removed=0;
  for(const name of names){
    if(!/^[a-f0-9]{32}\.json$/.test(name))continue;
    const file=path.join(store.dir,name);
    try{await cursorFileUse(store,name,async()=>{const safe=await safePath(store.dir,name),before=await lstat(safe);if(!before.isFile()||before.size>16*1024*1024)return;const outer=JSON.parse(await readFile(safe,'utf8')),s=JSON.parse(outer.text);if(!isOwnedCursorRecord(outer))return;if(Number.isFinite(s.expiresAt)&&Date.now()>=s.expiresAt){const after=await lstat(await safePath(store.dir,name));if(before.ino!==after.ino||before.mtimeMs!==after.mtimeMs)return;await unlink(safe);removed++;}},1);}
    catch(cause){logger.warn("list snapshot cleanup skipped",{file:name,error:String(cause)});}
  }
  return removed;
}

/** JSON-native state belongs to the adapter, not the pagination engine. */
export type CursorValue = null | boolean | number | string | CursorValue[] | { [key: string]: CursorValue };
export interface PageScope {
  platform: string;
  account: string;
  session: string;
  /** Optional principal-epoch binding (F03 R6/R9 Option B): stays stable across verified
   * same-principal natural refresh while changing on switch, explicit re-login, or revocation. */
  principalSession?: string;
  operation: "search" | "list" | "comments";
  surface: string;
  query: CursorValue;
}
export interface NativePage<T> { positions:T[]; hasMore:boolean|null; continuation?:CursorValue; metadata:unknown }
export interface PageSnapshot<T> { version:2; scope:PageScope; page:NativePage<T>; expiresAt:number }
export interface PageHandle<T> { id:string; digest:string; key:string; snapshot:PageSnapshot<T>; offset:number }
function canonical(value:unknown, seen=new Set<object>()):string {
  if(value===null||typeof value==="string"||typeof value==="boolean")return JSON.stringify(value);
  if(typeof value==="number"&&Number.isFinite(value)&&!Object.is(value,-0))return JSON.stringify(value);
  if(typeof value!=="object"||seen.has(value))throw invalid("游标值必须是可无损持久化的 JSON");
  seen.add(value); let text:string;
  if(Array.isArray(value)) {
    const keys=Reflect.ownKeys(value);
    if(keys.length!==value.length+1||!keys.includes("length"))throw invalid("游标不能包含稀疏数组或额外属性");
    const entries:string[]=[];
    for(let i=0;i<value.length;i++){const d=Object.getOwnPropertyDescriptor(value,String(i));if(!d||!d.enumerable||!("value" in d))throw invalid("游标不能包含稀疏数组或访问器");entries.push(canonical(d.value,seen));}
    text="["+entries.join(",")+"]";
  } else {
    const proto=Object.getPrototypeOf(value), obj=value as Record<string,unknown>;
    if((proto!==Object.prototype&&proto!==null)||Reflect.ownKeys(obj).length!==Object.keys(obj).length)throw invalid("游标不能包含非 JSON 对象");
    text="{"+Object.keys(obj).sort().map(k=>{const d=Object.getOwnPropertyDescriptor(obj,k);if(!d||!("value" in d))throw invalid("游标不能包含访问器");return JSON.stringify(k)+":"+canonical(d.value,seen);}).join(",")+"}";
  }
  seen.delete(value);return text;
}
export function pageScopeKey(scope:PageScope):string {
  if(!scope||typeof scope.platform!=="string"||!scope.platform||typeof scope.account!=="string"||!scope.account||typeof scope.session!=="string"||!scope.session||typeof scope.surface!=="string"||!scope.surface||!["search","list","comments"].includes(scope.operation))throw invalid("游标作用域无效");
  if(scope.principalSession!==undefined&&(typeof scope.principalSession!=="string"||!scope.principalSession))throw invalid("游标主体纪元作用域无效");
  return canonical(scope);
}
/** Compares two scopes under F03 R6 Option B: exact match (same session and non-epoch scope,
 * even if an older cursor predated principalSession) always succeeds; when session changed
 * (e.g. verified same-principal natural refresh advancing materialGeneration within the same
 * principalEpoch), BOTH scopes must carry identical non-empty principalSession, while switch,
 * explicit re-login, or revocation changes principalSession and fails closed. */
export function pageScopesCompatible(saved: PageScope, current: PageScope): boolean {
  if (pageScopeKey(saved) === pageScopeKey(current)) return true;
  const { principalSession: savedPrincipal, ...savedExact } = saved;
  const { principalSession: currentPrincipal, ...currentExact } = current;
  // Same exact materialGeneration session + scope stays compatible even when only one side
  // carries principalSession (e.g. legacy cursors issued before F09 T3b).
  if (canonical(savedExact) === canonical(currentExact)) {
    if (savedPrincipal !== undefined && currentPrincipal !== undefined && savedPrincipal !== currentPrincipal) {
      return false;
    }
    return true;
  }
  if (typeof savedPrincipal !== "string" || !savedPrincipal || typeof currentPrincipal !== "string" || !currentPrincipal) return false;
  if (savedPrincipal !== currentPrincipal) return false;
  const { session: _savedSession, ...savedBase } = savedExact;
  const { session: _currentSession, ...currentBase } = currentExact;
  return canonical(savedBase) === canonical(currentBase);
}
export async function savePageSnapshot<T>(snapshot:PageSnapshot<T>,store=defaultCursorStore):Promise<PageHandle<T>> {
  pageScopeKey(snapshot.scope);
  let text:string;try{text=canonical(snapshot);}catch(cause){throw new AppError("internal","分页快照包含无法无损持久化的数据",{cause});}
  const id=randomBytes(16).toString("hex"),key=randomBytes(32).toString("hex"),hash=digest(text);
  await writeSnapshotRecord(store,id,key,text);
  await cleanupExpired(store).catch(cause=>logger.warn("page snapshot cleanup failed",{error:String(cause)}));
  return {id,digest:hash,key,snapshot:JSON.parse(text) as PageSnapshot<T>,offset:0};
}
export function createPageCursor<T>(handle:PageHandle<T>,offset:number):string {
  if(!Number.isSafeInteger(offset)||offset<0||offset>handle.snapshot.page.positions.length)throw invalid("游标偏移越界");
  return ["f03",handle.id,String(offset),handle.digest,mac(handle.id,offset,handle.digest,handle.key)].join(".");
}
export async function loadPageCursor<T>(token:string,scope:PageScope,store=defaultCursorStore):Promise<PageHandle<T>> {
  const expectedScope=pageScopeKey(scope);
  if(typeof token!=="string"||token.length>512)throw invalid("游标格式无效");
  const parts=token.split("."),[v,id,offsetText,hash,signature]=parts;
  if(parts.length!==5||v!=="f03"||!id||!/^[a-f0-9]{32}$/.test(id)||!offsetText||!/^(0|[1-9][0-9]*)$/.test(offsetText)||!hash||!HEX.test(hash)||!signature||!HEX.test(signature))throw invalid("游标格式无效");
  let stored:{key:string;text:string};try{stored=JSON.parse(await readSnapshotFile(store,id)) as typeof stored;}catch{throw expired("游标对应的本地快照已不存在或损坏");}
  if(!stored||typeof stored!=="object"||typeof stored.text!=="string"||typeof stored.key!=="string"||!HEX.test(stored.key))throw expired("分页快照完整性校验失败");
  const offset=Number(offsetText),expected=mac(id,offset,hash,stored.key);
  if(!Number.isSafeInteger(offset)||!timingSafeEqual(Buffer.from(signature,"hex"),Buffer.from(expected,"hex")))throw invalid("游标签名无效");
  if(digest(stored.text)!==hash)throw expired("分页快照完整性校验失败");
  let snapshot:PageSnapshot<T>;try{snapshot=JSON.parse(stored.text) as PageSnapshot<T>;}catch{throw expired("分页快照损坏");}
  if(!snapshot||typeof snapshot!=="object"||snapshot.version!==2||!snapshot.page||!Array.isArray(snapshot.page.positions)||offset>snapshot.page.positions.length||!Number.isFinite(snapshot.expiresAt))throw expired("分页快照结构无效");
  if(Date.now()>=snapshot.expiresAt)throw expired("分页游标已过期");
  try{pageScopeKey(snapshot.scope);}catch{throw expired("分页快照作用域损坏");}
  if(!pageScopesCompatible(snapshot.scope, scope))throw invalid("游标与平台、账户会话、操作、入口或查询条件不一致");
  return {id,digest:hash,key:stored.key,snapshot,offset};
}
