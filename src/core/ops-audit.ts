import {AsyncLocalStorage} from 'node:async_hooks';
import {currentAccount} from './account-context.js';
import {randomUUID,createHash} from 'node:crypto';
import {appendFile,readFile,lstat} from 'node:fs/promises';
import path from 'node:path';
import {config} from './config.js';
import {opsLock,safePath} from './ops-storage.js';
export interface OpsTask {taskId:string;dataDir:string;platform:string;operation:string;dispatchCount:number;stages:string[];business:string;cleanup:string;audit:'read-only'|'pending'|'available'|'write-failed'|'unknown';startedAt:string;completedAt?:string;accountScope:string;identity:string;budgetMs:number|null;parentTaskId?:string;executionId?:string;signal?:AbortSignal}
const tasks=new AsyncLocalStorage<OpsTask>();const recent:OpsTask[]=[];const activeTasks=new Map<string,OpsTask>();
export const activeOpsTasks=(root:string)=>[...activeTasks.values()].filter(t=>t.dataDir===path.resolve(root)).map(auditProjection);
export const currentOpsTask=()=>tasks.getStore();
const permitted=new Set('validated dispatch admission-wait draining settled lease-acquired cooldown-write-failed business-success confirmed uncertain not-needed running failed succeeded available write-failed invalid_argument login_required rate_limited risk_control timeout network_error not_found parse_failed unsupported cursor_expired internal bilibili x xiaohongshu youtube zhihu douyin reddit instagram access search list detail resolve_media resolveMedia comments batch content login login_status account_login account_slots accounts account_binding_status revoke_account handoff_list handoff_resume handoff_cancel ops_diagnostics ops_cleanup diagnostics cleanup capabilities messages_analyze risk_policy risk_classify execute session.open session.close session.status session.policy binding.create binding.capture binding.revoke network.list network.read raw.read raw.release validation help managed anonymous caller-declared local unknown'.split(' '));
const handoffStoreStages = ['check-before-temp', 'write-temp', 'check-before-publish', 'publish'] as const;
export type HandoffStoreStage = typeof handoffStoreStages[number];
export const handoffStoreCodes = ['EACCES', 'EPERM', 'EBUSY', 'ENOSPC', 'EROFS', 'EIO', 'EMFILE', 'ENFILE', 'ENOENT', 'ENOTDIR', 'EISDIR', 'EXDEV', 'EEXIST', 'UNKNOWN'] as const;
const handoffControlCodes = ['invalid_argument', 'login_required', 'rate_limited', 'risk_control', 'timeout', 'network_error', 'not_found', 'parse_failed', 'unsupported', 'cursor_expired', 'internal'] as const;
for (const stage of handoffStoreStages) {
 for (const code of handoffStoreCodes) permitted.add(`handoff-store-${stage}-${code.toLowerCase()}`);
 for (const code of handoffControlCodes) permitted.add(`handoff-control-${stage}-${code}`);
}
permitted.add('workbench');permitted.add('workbench_images');for(const name of ['workbench_panel','panel_current_context','video_overview','video_frames','video_subtitles','video_asr','video_asr_status','panel-current-context','video-overview','video-frames','video-subtitles','video-asr','video-asr-status','asr-configure'])permitted.add(name);
const label=(v:string)=>permitted.has(v)?v:'other';
const stamp=(v:unknown)=>typeof v==='string'&&/^\d{4}-\d\d-\d\dT/.test(v)&&Number.isFinite(Date.parse(v))?new Date(v).toISOString():new Date(0).toISOString();
export function opsStage(stage:string):void{const t=tasks.getStore();if(t&&t.stages.length<32)t.stages.push(label(stage));}
export function opsCleanup(status:'confirmed'|'uncertain'|'not-needed'):void{const t=tasks.getStore();if(t&&t.cleanup!=='uncertain')t.cleanup=status;}
export function opsExecution(executionId:string):void{const t=tasks.getStore();if(t&&/^exec\.[a-f0-9-]{36}$/.test(executionId))t.executionId=executionId;}
export function opsIdentity(identity:'managed'|'anonymous'|'caller-declared'|'local'|'unknown'):void{const t=tasks.getStore();if(t)t.identity=identity;}
export function opsBudget(ms:number):void{const t=tasks.getStore();if(t&&Number.isFinite(ms)&&ms>0)t.budgetMs=ms;}
export function opsStopSignal(signal:AbortSignal):void{const t=tasks.getStore();if(t)t.signal=signal;}
export function opsBusinessSuccess():void{const t=tasks.getStore();if(t)t.business='succeeded';opsStage('business-success');}
export function opsDispatch():void{const t=tasks.getStore();if(t)t.dispatchCount++;opsStage('dispatch');}
/** Positive allowlist, never generic serialization of results/errors/requests. */
export function auditProjection(t:OpsTask):OpsTask{return {taskId:t.taskId,dataDir:t.dataDir,platform:label(t.platform),operation:label(t.operation),dispatchCount:t.dispatchCount,stages:t.stages.map(label),business:label(t.business),cleanup:label(t.cleanup),audit:['read-only','pending','available','write-failed'].includes(t.audit)?t.audit:'unknown',startedAt:stamp(t.startedAt),...t.parentTaskId&&/^task\.[a-f0-9-]{36}$/.test(t.parentTaskId)?{parentTaskId:t.parentTaskId}:{},...t.executionId&&/^exec\.[a-f0-9-]{36}$/.test(t.executionId)?{executionId:t.executionId}:{},accountScope:/^[a-f0-9]{64}$/.test(t.accountScope)?t.accountScope:'unknown',identity:label(t.identity),budgetMs:Number.isFinite(t.budgetMs)&&t.budgetMs!>0?t.budgetMs:null,...t.completedAt?{completedAt:stamp(t.completedAt)}:{}};}
export async function withOpsTask<T>(input:{platform:string;operation:string;dataDir?:string;enabled?:boolean;readOnly?:boolean;account?:string;identity?:string;budgetMs?:number;signal?:AbortSignal;observe?:(task:OpsTask)=>void;independent?:boolean},run:()=>Promise<T>):Promise<T>{
 if(input.enabled===false||tasks.getStore()&&!input.independent)return run();
 const t:OpsTask={taskId:'task.'+randomUUID(),dataDir:path.resolve(input.dataDir??config.dataDir),platform:label(input.platform),operation:label(input.operation),dispatchCount:0,stages:['validated'],business:'running',cleanup:'not-needed',audit:'pending',startedAt:new Date().toISOString(),accountScope:createHash('sha256').update(input.account??currentAccount()).digest('hex'),identity:label(input.identity??'unknown'),budgetMs:input.budgetMs??null,parentTaskId:tasks.getStore()?.taskId,signal:input.signal};
 activeTasks.set(t.taskId,t);process.stderr.write(JSON.stringify({ops:{taskId:t.taskId,dataDirectory:t.dataDir,platform:t.platform,operation:t.operation,stage:'started'}})+'\n');
 return tasks.run(t,async()=>{try{const value=await run();if(t.business==='running'){t.business=(value as {isError?:boolean;ok?:boolean})?.isError||(value as {ok?:boolean})?.ok===false?'failed':'succeeded';if(t.business==='failed')try{t.business=label(JSON.parse((value as any).content[0].text).code);}catch{}}return value;}
 catch(e){if(t.business==='running')t.business=label(String((e as {code?:unknown})?.code??'failed'));throw e;}
 finally{t.completedAt=new Date().toISOString();opsStage('settled');if(input.readOnly)t.audit='read-only';else{try{t.audit='available';await opsLock(t.dataDir,'audit',async()=>{const file=await safePath(t.dataDir,'ops/audit.jsonl');try{const s=await lstat(file);if(!s.isFile()||s.size+Buffer.byteLength(JSON.stringify(auditProjection(t)))+1>16*1024*1024)throw Error('audit capacity');}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;}await appendFile(file,JSON.stringify(auditProjection(t))+'\n',{encoding:'utf8',mode:0o600});});}
 catch{t.audit='write-failed';process.stderr.write('omni-fetch audit unavailable; inspect diagnostics and ops directory permissions\n');}}activeTasks.delete(t.taskId);recent.push(auditProjection(t));if(recent.length>100)recent.shift();try{input.observe?.(auditProjection(t));}catch{/* observations cannot change business */}}});
}
export async function recentAudit(root:string,limit=20){
 let records:OpsTask[]=[],state='available';try{const file=await safePath(root,'ops/audit.jsonl');const s=await lstat(file);if(!s.isFile()||s.size>16*1024*1024)throw Error('audit bounds');const lines=(await readFile(file,'utf8')).trim().split('\n').filter(Boolean);records=lines.slice(-limit).map(x=>{const t=JSON.parse(x);if(!/^task\.[a-f0-9-]{36}$/.test(t.taskId)||!Number.isSafeInteger(t.dispatchCount)||!Array.isArray(t.stages))throw Error('bad record');return auditProjection({...t,dataDir:path.resolve(root)});});}catch(e){state=(e as NodeJS.ErrnoException).code==='ENOENT'?'missing':'read-failed';}
 const active=activeOpsTasks(root);const local=recent.filter(t=>t.dataDir===path.resolve(root));return {state,records,local,active,expiredRecordCount:records.filter(t=>Date.parse(t.completedAt??t.startedAt)<=Date.now()-7*86400000).length,dispatchCount:records.reduce((n,t)=>n+t.dispatchCount,0),countScope:'recent-records',retentionMs:7*86400000,capacityBytes:16*1024*1024};
}
