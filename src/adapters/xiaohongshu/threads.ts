/** F03-scoped short-lived business context for an observed top-level parent.
 * It permits specified-parent reads without fetching an extra native root batch. */
import {lstat,readFile,writeFile,mkdir,rename,unlink} from 'node:fs/promises';import path from 'node:path';import {randomUUID} from 'node:crypto';
import {config} from '../../core/config.js';import {assertSessionLease,type SessionLease} from '../../core/session.js';import type {Deadline} from '../../core/deadline.js';import {AppError} from '../../core/errors.js';
import {xhsBusinessJson,xhsApiData,parseXhsComment} from './pages.js';
export interface XhsThreadContext {noteId:string;parentId:string;binding:string;root:unknown;collectedAt:string;expiresAt:number}
const TTL=15*60_000,MAX=100;
export class XhsThreadStore {
 constructor(private readonly directory=path.join(config.cursorDir,'xiaohongshu-threads'),private readonly checkLease:typeof assertSessionLease=assertSessionLease,private readonly now:()=>number=Date.now){}
 private get file(){return path.join(this.directory,'contexts.json');}
 private check(lease:SessionLease,binding:string,deadline?:Deadline){this.checkLease(lease,'xiaohongshu');deadline?.remaining();if(!/^[0-9a-f]{64}$/.test(binding))throw new AppError('invalid_argument','父评论上下文身份范围无效');}
 private async load():Promise<XhsThreadContext[]>{try{const s=await lstat(this.file);if(!s.isFile()||s.isSymbolicLink()||s.size>2*1024*1024)throw Error('invalid');const d=JSON.parse(await readFile(this.file,'utf8'));if(d.version!==1||!Array.isArray(d.entries)||d.entries.length>MAX)throw Error('invalid');for(const x of d.entries){if(!x||!Number.isSafeInteger(x.expiresAt)||typeof x.collectedAt!=='string'||!Number.isFinite(Date.parse(x.collectedAt))||x.expiresAt-Date.parse(x.collectedAt)>TTL||!/^[0-9a-f]{64}$/.test(x.binding))throw Error('invalid');const c=parseXhsComment(x.root,{platform:'xiaohongshu',id:x.noteId});if(c.ref.id!==x.parentId||JSON.stringify(xhsBusinessJson(x.root))!==JSON.stringify(x.root))throw Error('invalid');}return d.entries;}catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT')return [];throw new AppError('internal','小红书父评论上下文损坏；不会自动重拉');}}
 async remember(lease:SessionLease,binding:string,noteId:string,json:unknown,collectedAt:string,deadline?:Deadline):Promise<void>{
  this.check(lease,binding,deadline);const data=xhsApiData(json);if(!Array.isArray(data.comments)||!Number.isFinite(Date.parse(collectedAt)))throw new AppError('parse_failed','根评论上下文不可确认');let entries=(await this.load()).filter(x=>x.expiresAt>this.now());
  for(const raw of data.comments){const root=xhsBusinessJson(raw),comment=parseXhsComment(root,{platform:'xiaohongshu',id:noteId});entries=entries.filter(x=>!(x.binding===binding&&x.noteId===noteId&&x.parentId===comment.ref.id));entries.push({noteId,parentId:comment.ref.id,binding,root,collectedAt,expiresAt:Date.parse(collectedAt)+TTL});}entries=entries.slice(-MAX);
  await mkdir(this.directory,{recursive:true,mode:0o700});const dir=await lstat(this.directory);if(!dir.isDirectory()||dir.isSymbolicLink())throw new AppError('internal','父评论上下文目录不安全');const temp=path.join(this.directory,'.contexts-'+randomUUID()+'.tmp');
  try{const body=JSON.stringify({version:1,entries});if(Buffer.byteLength(body)>2*1024*1024)throw new AppError('internal','父评论上下文超出安全上限');this.check(lease,binding,deadline);await writeFile(temp,body,{flag:'wx',mode:0o600});this.check(lease,binding,deadline);await rename(temp,this.file);this.check(lease,binding,deadline);}finally{try{await unlink(temp);}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw new AppError('internal','父评论暂存清理未确认');}}
 }
 async get(lease:SessionLease,binding:string,noteId:string,parentId:string,deadline?:Deadline):Promise<XhsThreadContext>{
  this.check(lease,binding,deadline);const found=(await this.load()).find(x=>x.binding===binding&&x.noteId===noteId&&x.parentId===parentId);this.check(lease,binding,deadline);
  if(!found)throw new AppError('unsupported','该父评论与笔记的关系尚未由本身份实际观察',{hint:'请先显式读取包含该父评论的根评论批次；不会额外抓根批或猜归属'});
  if(found.expiresAt<=this.now())throw new AppError('cursor_expired','父评论已观察上下文过期',{hint:'请显式重新读取根评论；不会自动重抓'});return found;
 }
}
export const xhsThreads=new XhsThreadStore();
