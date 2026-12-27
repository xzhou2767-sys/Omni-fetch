import {createHash} from 'node:crypto';
import {quotaKey} from './admission.js';
import {chromium} from 'playwright';
import {sessionOperationStatus} from './session.js';
import {lstat,readdir} from 'node:fs/promises';
import path from 'node:path';
import {config} from './config.js';
import {MESSAGE_PLATFORMS} from './message-analysis.js';
import {readJson,safePath,processAlive} from './ops-storage.js';
import {admissionState} from './admission.js';
import {recentAudit} from './ops-audit.js';
import {lifecycleStatus} from './lifecycle.js';
import {AppError} from './errors.js';
export interface DiagnosticOptions {dataDir?:string;expectedDataDir?:string;platform?:string;account?:string}
export async function diagnostics(options:DiagnosticOptions={}){
 const root=path.resolve(options.dataDir??config.dataDir);if(options.platform&&!(MESSAGE_PLATFORMS as readonly string[]).includes(options.platform))throw new AppError('invalid_argument','未知诊断平台');
 if(options.account&&!/^[a-zA-Z0-9_-]{1,64}$/.test(options.account))throw new AppError('invalid_argument','无效诊断槽位');
 const slots:unknown[]=[];const failures:string[]=[];
 for(const platform of options.platform?[options.platform]:MESSAGE_PLATFORMS){
  const base=path.join('browser',platform);let accounts=['default'];try{const dir=await safePath(root,path.join(base,'slots'));for(const d of await readdir(dir,{withFileTypes:true}))if(d.isDirectory()&&!d.isSymbolicLink()&&/^[a-zA-Z0-9_-]{1,64}$/.test(d.name))accounts.push(d.name);}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')failures.push(platform+'.slots-unavailable');}
  for(const account of accounts.filter(x=>!options.account||x===options.account)){
   const rel=account==='default'?base:path.join(base,'slots',account);let binding='missing',protection='none',lock:unknown=null;
   try{const m=await readJson<any>(root,path.join(rel,'omni-generations/manifest.json'),()=>null);if(m){binding=/^[a-f0-9]{32}$/.test(m.id)&&m.version===1?'persisted-unverified':'corrupt';if(binding==='persisted-unverified'){const s=await readJson<any>(root,path.join(rel,'omni-generations',m.id,'snapshot.json'),()=>null);protection=['win-dpapi-current-user','filesystem-only'].includes(s?.protection)?s.protection:'legacy-plaintext';}}
    for(const marker of ['omni-session-revoked'])try{await lstat(await safePath(root,path.join(rel,marker)));binding='revoked';}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;}
   }catch{binding='unavailable';}
   try{const dir=await safePath(root,path.join(rel,'.omni-profile-lock'));await lstat(dir);const o=await readJson<any>(root,path.join(rel,'.omni-profile-lock/owner.json'),()=>null);lock={held:true,pid:Number.isSafeInteger(o?.pid)?o.pid:null,processState:Number.isSafeInteger(o?.pid)?processAlive(o.pid):'unknown',createdAt:typeof o?.createdAt==='string'&&Number.isFinite(Date.parse(o.createdAt))?o.createdAt:null,recovery:'确认原进程与所有在途任务结算前，不删除保护锁'};}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')lock={held:'unknown',recovery:'检查联接、权限与锁归属；不自动解锁'};}
   slots.push({platform,account,binding,protection,observationKind:'persisted-unverified',lock});
  }
 }
 let admission:unknown;try{admission={state:'available',entries:(await admissionState(root)).entries.filter(e=>(!options.platform||e.platform===options.platform)&&(!options.account||e.quotaScope!=='account-slot'||e.scopeKey===quotaKey(e.platform,'account-slot',options.account))),limit:1,capacityEntries:1000,dispatchScope:'controlled-native-operation; ancillary browser traffic observed separately'};}catch{admission={state:'unavailable',recovery:'保留 admission-state.json；检查权限、格式与文件锁'};}
 let handoffs:unknown;try{const s=await readJson<any>(root,'ops/handoffs.json',()=>({tickets:[]}));handoffs=Array.isArray(s.tickets)?s.tickets.filter((t:any)=>(!options.platform||t.platform===options.platform)&&(!options.account||t.accountRef?.account===options.account)).slice(-200).map((t:any)=>({ticketId:/^handoff\.[a-f0-9-]{36}$/.test(t.ticketId)?t.ticketId:'invalid',platform:(MESSAGE_PLATFORMS as readonly string[]).includes(t.platform)?t.platform:'unknown',status:['waiting_for_human','in_progress','human_completed','resumed_ok','expired','cancelled'].includes(t.status)?Date.parse(t.expiresAt)<=Date.now()?'expired':t.status:'unknown',expiresAt:Number.isFinite(Date.parse(t.expiresAt))?t.expiresAt:null})):null;}catch{handoffs={state:'unavailable'};}
 const dependencies:any={node:process.version,processId:process.pid,platform:process.platform,dpapi:process.platform==='win32'?'CurrentUser publication check required':'not-supported'};try{const p=chromium.executablePath();dependencies.browser={executableAvailable:(await lstat(p)).isFile(),evidence:'local executable path only',launchAttempted:false};}catch{dependencies.browser={executableAvailable:false,launchAttempted:false};}
 const accessBindings:unknown[]=[];if(!options.platform&&!options.account)try{for(const entry of await readdir(await safePath(root,'access/bindings'),{withFileTypes:true})){if(!entry.isDirectory()||entry.isSymbolicLink()||!/^[a-f0-9-]{36}$/.test(entry.name))continue;try{const rel=path.join('access/bindings',entry.name),d=await readJson<any>(root,path.join(rel,'binding.json'),()=>null);let locked=false;try{await lstat(await safePath(root,path.join(rel,'.omni-profile-lock')));locked=true;}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')locked=true;}accessBindings.push({bindingRef:'binding.'+entry.name,revoked:typeof d?.revoked==='boolean'?d.revoked:null,originCount:Array.isArray(d?.origins)?d.origins.length:null,authentication:'unverified',lockHeld:locked});}catch{accessBindings.push({bindingRef:'binding.'+entry.name,state:'unavailable'});}}}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')failures.push('access-bindings-unavailable');}
 const audit=await recentAudit(root),inScope=(t:any)=>(!options.platform||t.platform===options.platform)&&(!options.account||t.accountScope===createHash('sha256').update(options.account).digest('hex'));audit.records=audit.records.filter(inScope);audit.local=audit.local.filter(inScope);audit.active=audit.active.filter(inScope);audit.dispatchCount=audit.records.reduce((n,t)=>n+t.dispatchCount,0);
 return {schemaVersion:1,observedAt:new Date().toISOString(),evidence:'offline-local-state',dataDirectory:root,dataDirectoryMatch:options.expectedDataDir?(process.platform==='win32'?path.resolve(options.expectedDataDir).toLowerCase()===root.toLowerCase():path.resolve(options.expectedDataDir)===root):null,slots,admission,handoffs,audit,resources:lifecycleStatus(root).filter(inScope),leases:sessionOperationStatus({dataDir:root,platform:options.platform,account:options.account}),dependencies,accessBindings,failures,videoPreview:{root:'cache/video-preview',ttlMs:86400000,capacityBytes:1073741824,localConcurrency:2,persistentAdmission:false},workbench:{root:'workbench',ttlMs:86400000,maxBatches:64},cache:{cursorRetentionMs:config.cursorTtlMs,cursorMaxBytes:config.cursorMaxBytes,cursorMaxEntries:4096,raw:{scope:'process-local',retentionMs:600000,capacityBytes:64*1024*1024}},networkRequests:0,browsersStarted:0};
}
