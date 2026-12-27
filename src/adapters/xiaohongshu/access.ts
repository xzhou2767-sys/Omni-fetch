/** Short-lived sensitive access locators; never public content, raw, logs or cursors.
 * Files request mode 0o600; that is NOT a claim of exclusive Windows DACLs. */
import {lstat, mkdir, readFile, rename, writeFile, unlink} from 'node:fs/promises';
import path from 'node:path';import {randomUUID} from 'node:crypto';
import {browserProfileDir} from '../../core/config.js';
import {assertSessionLease,type SessionLease} from '../../core/session.js';
import type {Deadline} from '../../core/deadline.js';import {AppError} from '../../core/errors.js';
export interface XhsLocatorIdentity {kind:'anonymous'|'authorized'; binding:string}
export interface XhsAccessLocator {id:string; token:string; origin:'https://www.xiaohongshu.com'|'https://www.rednote.com'; source:'pc_search'|'pc_feed'}
interface StoredLocator extends XhsAccessLocator {identity:XhsLocatorIdentity; createdAt:number; expiresAt:number}
const TTL=15*60_000,MAX=100,MAX_BYTES=768*1024;
function valid(item:unknown):item is XhsAccessLocator {
 if(!item||typeof item!=='object'||Array.isArray(item))return false;
 const x=item as Record<string,unknown>;
 return typeof x.id==='string' && /^[0-9a-f]{24}$/.test(x.id) && typeof x.token==='string' && x.token.length>0 && x.token.length<=4096 && !/[\s\x00-\x1f\x7f]/.test(x.token) && ['https://www.xiaohongshu.com','https://www.rednote.com'].includes(String(x.origin)) && ['pc_search','pc_feed'].includes(String(x.source));
}
const same=(a:XhsLocatorIdentity,b:XhsLocatorIdentity)=>a.kind===b.kind&&a.binding===b.binding;
function identityValid(i:XhsLocatorIdentity):boolean{return !!i&&['anonymous','authorized'].includes(i.kind)&&typeof i.binding==='string'&&/^[0-9a-f]{64}$/.test(i.binding);}
export function xhsLocatorUrl(item:XhsAccessLocator):string {
 if(!valid(item))throw new AppError('invalid_argument','小红书访问定位格式无效');
 const url=new URL('/explore/'+item.id,item.origin);url.searchParams.set('xsec_source',item.source);url.searchParams.set('xsec_token',item.token);return url.href;
}
/** Constructor dependencies are code-only test seams, never tool input. All operations
 * must remain inside the F03 root lease, including disk read and atomic publication. */
export class XhsLocatorStore {
 private readonly file:string;
 constructor(private readonly directory=path.join(browserProfileDir('xiaohongshu'),'access-locators'),private readonly checkLease:typeof assertSessionLease=assertSessionLease,private readonly now:()=>number=Date.now){this.file=path.join(directory,'locators.json');}
 private check(lease:SessionLease,identity:XhsLocatorIdentity,deadline?:Deadline){this.checkLease(lease,'xiaohongshu');deadline?.remaining();if(!identityValid(identity))throw new AppError('invalid_argument','小红书定位身份范围无效');}
 private async load():Promise<StoredLocator[]>{
  try{
   const info=await lstat(this.file);if(!info.isFile()||info.isSymbolicLink()||info.size>MAX_BYTES)throw new Error('invalid file');
   const parsed=JSON.parse(await readFile(this.file,'utf8')) as {version?:number;entries?:unknown[]};
   if(parsed.version!==1||!Array.isArray(parsed.entries)||parsed.entries.length>MAX)throw new Error('invalid data');
   for(const item of parsed.entries){const x=item as StoredLocator;if(!valid(x)||!identityValid(x.identity)||!Number.isSafeInteger(x.createdAt)||!Number.isSafeInteger(x.expiresAt)||x.expiresAt<=x.createdAt||x.expiresAt-x.createdAt>TTL)throw new Error('invalid entry');}
   return parsed.entries as StoredLocator[];
  }catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return [];throw new AppError('internal','小红书受管访问定位损坏；不会回退或公开原料');}
 }
 async remember(lease:SessionLease,identity:XhsLocatorIdentity,items:readonly XhsAccessLocator[],deadline?:Deadline):Promise<void>{
  this.check(lease,identity,deadline);if(items.some(i=>!valid(i)))throw new AppError('invalid_argument','小红书访问定位目标无效');
  const now=this.now();let entries=(await this.load()).filter(x=>x.expiresAt>now);this.check(lease,identity,deadline);
  for(const item of items){entries=entries.filter(x=>!(x.id===item.id&&same(x.identity,identity)));entries.push({id:item.id,token:item.token,origin:item.origin,source:item.source,identity:{...identity},createdAt:now,expiresAt:now+TTL});}
  entries=entries.slice(-MAX);await mkdir(this.directory,{recursive:true,mode:0o700});const dir=await lstat(this.directory);if(!dir.isDirectory()||dir.isSymbolicLink())throw new AppError('internal','小红书定位目录不安全');
  const temp=path.join(this.directory,'.locators-'+randomUUID()+'.tmp');
  try{const body=JSON.stringify({version:1,entries});if(Buffer.byteLength(body)>MAX_BYTES)throw new AppError('internal','小红书定位缓存超出安全上限');this.check(lease,identity,deadline);await writeFile(temp,body,{mode:0o600,flag:'wx'});this.check(lease,identity,deadline);await rename(temp,this.file);this.check(lease,identity,deadline);}
  finally{try{await unlink(temp);}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw new AppError('internal','小红书定位暂存清理未确认');}}
 }
 async lookup(lease:SessionLease,identity:XhsLocatorIdentity,id:string,deadline?:Deadline):Promise<XhsAccessLocator|undefined>{
  this.check(lease,identity,deadline);if(!/^[0-9a-f]{24}$/.test(id))throw new AppError('invalid_argument','需要小红书原生笔记ID');
  const entries=await this.load();this.check(lease,identity,deadline);const found=entries.find(x=>x.id===id&&same(x.identity,identity));if(!found)return undefined;
  if(found.expiresAt<=this.now())throw new AppError('cursor_expired','小红书短时访问定位已过期',{hint:'请显式重新读取原搜索/列表或提供当前分享链接；不会自动找路'});
  return {id:found.id,token:found.token,origin:found.origin,source:found.source};
 }
}
export const xhsLocators=new XhsLocatorStore();
