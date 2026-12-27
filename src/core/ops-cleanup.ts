import {cleanupPosters} from '../workbench/posters.js';
import {cleanupPreviews} from '../video/preview.js';
import {cleanupWorkbench} from '../workbench/store.js';
import {isOwnedCursorRecord} from './cursor.js';
import {AppError} from './errors.js';
import {lstat,readdir,readFile,unlink} from 'node:fs/promises';
import {createHash,randomUUID} from 'node:crypto';
import path from 'node:path';
import {config} from './config.js';
import {safePath,opsLock,readJson,atomicJson,replaceOpsFile,processAlive} from './ops-storage.js';
import {admissionState,holderInactive} from './admission.js';
export type CleanupStatus='cleaned'|'in-use'|'permission-failed'|'unknown-owner';
export interface CleanupItem {objectRef:string;kind:string;status:CleanupStatus;count?:number;dryRun:boolean}
export interface CleanupOptions {dataDir?:string;dryRun?:boolean;nowMs?:number;auditRetentionMs?:number}
export async function cleanup(options:CleanupOptions={}){
 const root=path.resolve(options.dataDir??config.dataDir),now=options.nowMs??Date.now(),retention=options.auditRetentionMs??7*86400000,dryRun=options.dryRun===true,items:CleanupItem[]=[];
 if(!Number.isFinite(now)||!Number.isFinite(new Date(now).getTime())||!Number.isSafeInteger(retention)||retention<60000||retention>90*86400000)throw new AppError('invalid_argument','无效清理时钟或保留策略');
 const add=(rel:string,kind:string,status:CleanupStatus,count?:number)=>items.push({objectRef:createHash('sha256').update(rel).digest('hex'),kind,status,...count!==undefined?{count}:{},dryRun});
 const failure=(rel:string,kind:string,e:unknown)=>add(rel,kind,['EACCES','EPERM','EROFS','EBUSY','ETXTBSY'].includes((e as NodeJS.ErrnoException).code??((e as Error)?.cause as NodeJS.ErrnoException)?.code??'')?'permission-failed':(e as {code?:string}).code==='timeout'?'in-use':'unknown-owner');
 const directory=async(rel:string)=>{try{const dir=await safePath(root,rel);return await readdir(dir,{withFileTypes:true});}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')failure(rel,'directory',e);return [];}};
 // Never enumerate browser/, downloads/, or arbitrary paths supplied by a caller.
 for(const entry of await directory('cache/list-snapshots')){
  const rel=path.join('cache/list-snapshots',entry.name);if(!entry.isFile()||entry.isSymbolicLink()||!/^[a-f0-9]{32}\.json$/.test(entry.name)){add(rel,'cursor','unknown-owner');continue;}
  try{await opsLock(root,'cursor-'+entry.name,async()=>{const file=await safePath(root,rel),before=await lstat(file);if(!before.isFile()||before.size>16*1024*1024)throw Error('not owned');const outer=JSON.parse(await readFile(file,'utf8')),s=JSON.parse(outer.text);if(!isOwnedCursorRecord(outer))throw Error('not owned');if(s.expiresAt>now){add(rel,'cursor','in-use');return;}const after=await lstat(await safePath(root,rel));if(before.ino!==after.ino||before.mtimeMs!==after.mtimeMs)throw Error('changed');if(!dryRun)await unlink(file);add(rel,'cursor','cleaned',1);},1);}catch(e){failure(rel,'cursor',e);}
 }
 try{await opsLock(root,'audit',async()=>{const rel='ops/audit.jsonl',file=await safePath(root,rel);let lines:string[];try{const s=await lstat(file);if(!s.isFile()||s.size>16*1024*1024)throw Error('unknown audit');lines=(await readFile(file,'utf8')).split('\n').filter(Boolean);}catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT')return;throw e;}const kept=lines.filter(line=>{const r=JSON.parse(line);if(!/^task\.[a-f0-9-]{36}$/.test(r.taskId)||!Number.isFinite(Date.parse(r.completedAt)))throw Error('unknown record');return Date.parse(r.completedAt)>now-retention;});if(!dryRun&&kept.length!==lines.length){const {writeFile}=await import('node:fs/promises');const temp=await safePath(root,`ops/audit.cleanup.${randomUUID()}.tmp`);try{await writeFile(temp,kept.join('\n')+(kept.length?'\n':''),{flag:'wx',mode:0o600});await replaceOpsFile(temp,file,async()=>{await safePath(root,rel);});}finally{await unlink(temp).catch(()=>{});}}add(rel,'audit',kept.length===lines.length?'in-use':'cleaned',lines.length-kept.length);},10);}catch(e){failure('ops/audit.jsonl','audit',e);}
 try{await opsLock(root,'handoffs-cleanup',async()=>{
  // Share the exact F09 store lock, never race ticket event publication.
  const {acquireProfileLock}=await import('./profile-lock.js');const unlock=await acquireProfileLock(await safePath(root,'ops/.handoffs-lock-root'),10);
  try{const s=await readJson<any>(root,'ops/handoffs.json',()=>null);if(!s)return;if(s.version!==1||!Array.isArray(s.tickets)||s.tickets.some((t:any)=>!/^handoff\.[a-f0-9-]{36}$/.test(t.ticketId)||!Number.isFinite(Date.parse(t.expiresAt))))throw Error('unknown ticket store');
   const active=new Set<string>();for(const t of s.tickets){try{await lstat(await safePath(root,'ops/resume-'+createHash('sha256').update(t.ticketId).digest('hex')+'/.omni-profile-lock'));active.add(t.ticketId);}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')active.add(t.ticketId);}}
   const kept=s.tickets.filter((t:any)=>active.has(t.ticketId)||!(Date.parse(t.expiresAt)<=now||['expired','cancelled','resumed_ok'].includes(t.status)));const count=s.tickets.length-kept.length;if(count&&!dryRun)await atomicJson(root,'ops/handoffs.json',{...s,tickets:kept});add('ops/handoffs.json','handoffs',count?'cleaned':'in-use',count);
  }finally{await unlock();}
 },10);}catch(e){failure('ops/handoffs.json','handoffs',e);}
 try{await opsLock(root,'admission',async()=>{
  const state=await admissionState(root,{includeLegacyLocal:true});
  const initialEntries=state.entries.length;
  state.entries=state.entries.filter(entry=>entry.platform!=='video-local');
  let removed=initialEntries-state.entries.length;
  for(const entry of state.entries){
   const kept=entry.activeHolders.filter(holder=>!holderInactive(holder));
   removed+=entry.activeHolders.length-kept.length;
   entry.activeHolders=kept;
  }
  if(removed&&!dryRun)await atomicJson(root,'ops/admission-state.json',state);
  add('ops/admission-state.json','admission',removed?'cleaned':'in-use',removed);
 },10);}catch(e){failure('ops/admission-state.json','admission',e);}
 for(const entry of await directory('ops/task-temp')){const rel=path.join('ops/task-temp',entry.name);try{const file=await safePath(root,rel),s=await lstat(file);if(!s.isFile()||!/^task\.[a-f0-9-]{36}\.json$/.test(entry.name)||s.size>1024*1024)throw Error('unknown temp');const m=JSON.parse(await readFile(file,'utf8'));if(m.owner!=='omni-fetch-task-v1'||m.taskId+'.json'!==entry.name||!Number.isSafeInteger(m.pid)||m.pid<=0||!Number.isFinite(m.expiresAt))throw Error('unknown temp');if(m.expiresAt>now||processAlive(m.pid)!==false){add(rel,'task-temp','in-use');continue;}if(!dryRun)await unlink(file);add(rel,'task-temp','cleaned',1);}catch(e){failure(rel,'task-temp',e);}}
 for(const entry of await directory('ops'))if(!['audit.jsonl','handoffs.json','admission-state.json','task-temp','.locks','.handoffs-lock-root'].includes(entry.name)&&!/^resume-[a-f0-9]{64}$/.test(entry.name))add(path.join('ops',entry.name),'unknown','unknown-owner');
 for(const maintain of [cleanupWorkbench,cleanupPreviews,cleanupPosters])try{for(const item of await maintain(root,!dryRun,now))add(item.path,item.kind,item.status==='in-use'?'in-use':'cleaned',item.removed);}catch(e){failure('cache/video-preview','video-preview',e);}
 return {schemaVersion:1,dataDirectory:root,observedAt:new Date(now).toISOString(),dryRun,policy:{auditRetentionMs:retention,cursorExpiry:'signed snapshot expiry',protected:['browser','downloads','active locks','unknown owners','links']},items};
}
