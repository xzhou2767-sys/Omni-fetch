import {AsyncLocalStorage} from 'node:async_hooks';
import {createHash,randomUUID} from 'node:crypto';
import {AppError} from './errors.js';
import {Deadline} from './deadline.js';
import {currentAccount} from './account-context.js';
import {currentOpsTask,opsDispatch,opsStage,opsCleanup} from './ops-audit.js';
import {atomicJson,opsLock,processAlive,readJson} from './ops-storage.js';
import {classifyRisk,parseRetryAfter,type RiskClassification,type RiskObservation} from './risk-policy.js';
import path from 'node:path';
export type QuotaScope='platform-global'|'account-slot'|'entry-family';
export interface AdmissionHolder {holderId:string;taskId:string;pid:number;acquiredAt:string;protected?:boolean;resources?:Array<{resourceId:string;pid:number|null;closed:boolean}>}
export interface AdmissionEntry {platform:string;quotaScope:QuotaScope;scopeKey:string;earliestRetryAt:string|null;waitSource:'http-retry-after'|'platform-body'|'local-advisory';observedAt:string;known:boolean;activeHolders:AdmissionHolder[]}
export interface AdmissionState {version:1;entries:AdmissionEntry[]}
const file='ops/admission-state.json',active=new AsyncLocalStorage<{root:string;platform:string;holderId:string}>();
const legacyLocal = 'video-local';
function requireNetworkScope(platform: string): void {
 if (platform === legacyLocal) throw new AppError('invalid_argument', '本地视频解码不使用共享网络准入');
}
export const quotaKey=(platform:string,scope:QuotaScope,account='default',family='content')=>createHash('sha256').update(JSON.stringify([platform,scope,scope==='account-slot'?account:scope==='entry-family'?family:'*'])).digest('hex');
export async function admissionState(root:string,{includeLegacyLocal=false}={}):Promise<AdmissionState>{
 const s=await readJson<AdmissionState>(root,file,()=>({version:1,entries:[]}));
 const keys=(o:object,allowed:string[])=>Object.keys(o).every(k=>allowed.includes(k));
 const iso=(v:unknown)=>typeof v==='string'&&/^\d{4}-\d\d-\d\dT/.test(v)&&Number.isFinite(Date.parse(v));
 const valid=()=>s&&keys(s,['version','entries'])&&s.version===1&&Array.isArray(s.entries)&&s.entries.length<=1000&&s.entries.every(e=>e&&keys(e,['platform','quotaScope','scopeKey','earliestRetryAt','waitSource','observedAt','known','activeHolders'])&&/^[a-z][a-z0-9_-]{0,63}$/.test(e.platform)&&['platform-global','account-slot','entry-family'].includes(e.quotaScope)&&/^[a-f0-9]{64}$/.test(e.scopeKey)&&['http-retry-after','platform-body','local-advisory'].includes(e.waitSource)&&iso(e.observedAt)&&typeof e.known==='boolean'&&(e.earliestRetryAt===null||iso(e.earliestRetryAt))&&Array.isArray(e.activeHolders)&&e.activeHolders.length<=64&&e.activeHolders.every(h=>h&&keys(h,['holderId','taskId','pid','acquiredAt','protected','resources'])&&Number.isSafeInteger(h.pid)&&h.pid>0&&/^holder\.[a-f0-9-]{36}$/.test(h.holderId)&&/^task\.[a-f0-9-]{36}$/.test(h.taskId)&&iso(h.acquiredAt)&&(h.protected===undefined||typeof h.protected==='boolean')&&(h.resources===undefined||Array.isArray(h.resources)&&h.resources.length<=32&&h.resources.every(r=>r&&keys(r,['resourceId','pid','closed'])&&/^resource\.[a-f0-9-]{36}$/.test(r.resourceId)&&(r.pid===null||Number.isSafeInteger(r.pid)&&r.pid>0)&&typeof r.closed==='boolean'))));
 if(!valid())throw new AppError('internal','共享准入记录损坏，保留原件');
 // Older joint builds could leave a permanently protected decoder holder here.
 // Network operations only retain live network scopes when rewriting the table.
 return includeLegacyLocal ? s : {...s, entries:s.entries.filter(e=>e.platform!==legacyLocal)};
}
export async function publishCooldown(root:string,platform:string,wait:RiskClassification['wait'],options:{quotaScope?:QuotaScope;account?:string;family?:string;nowMs?:number}={}):Promise<void>{
 requireNetworkScope(platform);
 const scope=options.quotaScope??'platform-global',key=quotaKey(platform,scope,options.account,options.family),now=options.nowMs??Date.now();
 await opsLock(root,'admission',async()=>{const s=await admissionState(root);let e=s.entries.find(e=>e.scopeKey===key);if(!e){if(s.entries.length>=1000)throw new AppError('internal','共享准入表容量不足；保留已有冷却与保护记录');e={platform,quotaScope:scope,scopeKey:key,earliestRetryAt:null,known:false,waitSource:'local-advisory',observedAt:new Date(now).toISOString(),activeHolders:[]};s.entries.push(e);}
 const next=wait?.known&&wait.earliestRetryAt&&Number.isFinite(Date.parse(wait.earliestRetryAt))?Date.parse(wait.earliestRetryAt):null;
 if(next!==null&&(!e.known||!e.earliestRetryAt||next>=Date.parse(e.earliestRetryAt))){e.earliestRetryAt=new Date(next).toISOString();e.known=true;e.waitSource=['http-retry-after','platform-body','local-advisory'].includes(wait!.source)?wait!.source as AdmissionEntry['waitSource']:'platform-body';e.observedAt=wait!.observedAt;}
 else if(!e.known||!e.earliestRetryAt||Date.parse(e.earliestRetryAt)<=now){e.known=false;e.earliestRetryAt=null;e.observedAt=new Date(now).toISOString();}
 await atomicJson(root,file,s);
 });
}
function cooldownFailure(e:AdmissionEntry,now:number):AppError{const remaining=Math.max(0,Date.parse(e.earliestRetryAt!)-now);let risk:AppError['risk'];if(['bilibili','x','xiaohongshu','youtube','zhihu','douyin','reddit','instagram'].includes(e.platform)){const r=classifyRisk({platform:e.platform,observedAt:new Date(now).toISOString(),httpStatus:429,retryAfter:{value:Date.parse(e.earliestRetryAt!),unit:'epoch-ms',source:e.waitSource}});risk={rulesVersion:r.rulesVersion,category:r.category,scope:r.scope,stopNewRequests:r.stopNewRequests,identityEffect:'none',humanAction:r.humanAction,wait:r.wait};}return new AppError('rate_limited','共享冷却期内，未启动浏览器或派发请求',{retryAfterMs:remaining,...risk?{risk}:{}});}
export async function withAdmission<T>(root:string,platform:string,deadline:Deadline,signal:AbortSignal|undefined,run:()=>Promise<T>,options:{account?:string;family?:string;now?:()=>number}={}):Promise<T>{
 requireNetworkScope(platform);
 root=path.resolve(root);
 const now=options.now??Date.now,account=options.account??currentAccount(),family=options.family??'content',holder:AdmissionHolder={holderId:'holder.'+randomUUID(),taskId:currentOpsTask()?.taskId??'task.'+randomUUID(),pid:process.pid,acquiredAt:new Date(now()).toISOString(),resources:[]};
 const check=()=>{if(signal?.aborted)throw new AppError('timeout','共享准入等待已取消');deadline.remaining();};let acquired=false;
 opsStage('admission-wait');
 while(!acquired){check();acquired=await opsLock(root,'admission',async()=>{check();const s=await admissionState(root),keys=new Set((['platform-global','account-slot','entry-family'] as const).map(q=>quotaKey(platform,q,account,family)));
 for(const e of s.entries.filter(e=>keys.has(e.scopeKey))){if(e.known&&e.earliestRetryAt&&Date.parse(e.earliestRetryAt)>now())throw cooldownFailure(e,now());}
 const key=quotaKey(platform,'platform-global');let e=s.entries.find(e=>e.scopeKey===key);if(!e){if(s.entries.length>=1000)throw new AppError('internal','共享准入表容量不足；保留已有冷却与保护记录');e={platform,quotaScope:'platform-global',scopeKey:key,earliestRetryAt:null,waitSource:'local-advisory',observedAt:new Date(now()).toISOString(),known:false,activeHolders:[]};s.entries.push(e);}
 // Only a positively dead PID can be reclaimed; uncertain/PID reuse stays protected.
 e.activeHolders=e.activeHolders.filter(h=>!holderInactive(h));if(e.activeHolders.length)return false;e.activeHolders.push(holder);await atomicJson(root,file,s);return true;
 },deadline.remaining(),signal);
 if(!acquired)await new Promise<void>(resolve=>{const done=()=>{clearTimeout(timer);signal?.removeEventListener('abort',done);resolve();};const timer=setTimeout(done,Math.min(25,deadline.remaining()));signal?.addEventListener('abort',done,{once:true});if(signal?.aborted)done();});}
 let result:T|undefined,failure:unknown,failed=false;try{check();result=await active.run({root,platform,holderId:holder.holderId},run);}catch(error){failed=true;failure=error;}
 try{await opsLock(root,'admission',async()=>{const s=await admissionState(root);for(const e of s.entries){const h=e.activeHolders.find(h=>h.holderId===holder.holderId);if(h&&(currentOpsTask()?.cleanup==='uncertain'||h.resources?.some(r=>!r.closed)))h.protected=true;else e.activeHolders=e.activeHolders.filter(h=>h.holderId!==holder.holderId);}await atomicJson(root,file,s);});}catch{opsCleanup('uncertain');if(!failed)throw new AppError('internal','共享准入释放未确认；保留原状态并检查诊断');}
 if(failed)throw failure;return result as T;
}
/** Sole controlled dispatch layer. Nested adapters reuse admission; no implicit retry. */
export async function dispatchOperation<T>(platform:string,operation:string,deadline:Deadline|undefined,signal:AbortSignal|undefined,run:()=>Promise<T>):Promise<T>{
 requireNetworkScope(platform);
 const task=currentOpsTask(),owner=active.getStore();
 if (!task || owner?.root === task.dataDir && owner.platform === platform) return run();
 return withAdmission(task.dataDir,platform,deadline??new Deadline(30000),signal??task.signal,async()=>{
  opsDispatch();
  try {return await run();}
  catch (error) {
   if (error instanceof AppError && error.code === 'rate_limited') {
    const observation: RiskObservation = {platform,observedAt:new Date().toISOString(),httpStatus:429};
    if (error.retryAt !== undefined) {
     observation.retryAfter = {value:error.retryAt,unit:'epoch-ms',source:'http-retry-after'};
    } else if (error.retryAfterMs !== undefined && Number.isFinite(error.retryAfterMs) && error.retryAfterMs >= 0) {
     observation.retryAfter = {value:Math.ceil(error.retryAfterMs/1000),unit:'seconds',source:platform==='bilibili'&&error.retryAfterMs===30000?'local-advisory':'http-retry-after'};
    }
    const wait = error.risk?.wait ?? parseRetryAfter(observation);
    try {await publishCooldown(task.dataDir,platform,wait);} catch {opsStage('cooldown-write-failed');}
   }
   throw error;
  }
 },{account:currentAccount(),family:operation});
}

export function holderInactive(h:AdmissionHolder):boolean{
 if(processAlive(h.pid)!==false)return false;
 const resources=h.resources??[];
 // A retained holder may outlive a late confirmed close. Recover only fully
 // registered, closed resources whose original processes are positively dead.
 if(h.protected)return resources.length>0&&resources.every(r=>r.closed===true&&typeof r.pid==='number'&&Number.isSafeInteger(r.pid)&&r.pid>0&&processAlive(r.pid)===false);
 return resources.every(r=>r.closed||r.pid!==null&&processAlive(r.pid)===false);
}
export async function admissionResource(resourceId:string){const owner=active.getStore();if(!owner)return {pid:async(_pid:number)=>{},closed:async()=>{}};
 const update=async(change:(h:AdmissionHolder)=>void)=>opsLock(owner.root,'admission',async()=>{const s=await admissionState(owner.root);const h=s.entries.flatMap(e=>e.activeHolders).find(h=>h.holderId===owner.holderId);if(!h)throw new AppError('internal','资源准入所有权已失效');change(h);await atomicJson(owner.root,file,s);});
 await update(h=>{(h.resources??=[]).push({resourceId,pid:null,closed:false});});return {pid:async(pid:number)=>{if(!Number.isSafeInteger(pid)||pid<=0)throw new AppError('internal','受管子进程 PID 未确认');return update(h=>{h.resources!.find(r=>r.resourceId===resourceId)!.pid=pid;});},closed:async()=>update(h=>{h.resources!.find(r=>r.resourceId===resourceId)!.closed=true;})};}

export async function checkSharedCooldown(root:string,platform:string,family:string,account=currentAccount()){const keys=new Set((['platform-global','account-slot','entry-family'] as const).map(q=>quotaKey(platform,q,account,family)));for(const e of (await admissionState(root)).entries)if(keys.has(e.scopeKey)&&e.known&&e.earliestRetryAt&&Date.parse(e.earliestRetryAt)>Date.now())throw cooldownFailure(e,Date.now());}
