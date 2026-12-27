import path from 'node:path';
import { AppError } from '../../core/errors.js';
import { Deadline } from '../../core/deadline.js';
import { config, browserProfileDir } from '../../core/config.js';
import { withSessionLease, assertSessionLease, assertProfileUsable, sessionLeaseDeadline, type SessionLease } from '../../core/session.js';
import { createInstagramLocalControlledLoginOpener, createInstagramOfficialControlledLoginOpener, InstagramControlledLoginSession, type InstagramControlledLoginFixture, type InstagramLocalOpenerDependencies, type InstagramLeasedOpenerDependencies } from './leased-opener.js';
import type { InstagramReadIntent } from './verified-auth.js';
import { assertManualAuthGrant, consumeOfficialManualAuthGrant, type InstagramManualAuthGrant } from './controlled-login-policy.js';

export interface InstagramControlledLoginSourceDriver {
  readonly capabilities: Readonly<{role:'controlled-login-source';productionReady:false;authScope:'unverified'|'local-synthetic-only'|'explicit-official-auth-experiment';child:'exit-and-close-required';manualWait:'within-original-180s'}>;
  withLease<T>(task:(lease:SessionLease)=>Promise<T>,deadline:Deadline):Promise<T>;
  openSource(lease:SessionLease,deadline:Deadline,intent:InstagramReadIntent,uncertain:()=>void,signal?:AbortSignal):Promise<InstagramControlledLoginSession>;
}
const drivers=new WeakSet<object>(),issued=new WeakMap<object,{lease:SessionLease;intent:string}>();
export function isControlledLoginDriver(value:unknown):value is InstagramControlledLoginSourceDriver{return !!value&&typeof value==='object'&&drivers.has(value);}
export function isControlledLoginSource(value:unknown):value is InstagramControlledLoginSession{return !!value&&typeof value==='object'&&issued.has(value);}
export function assertControlledLoginSource(session:InstagramControlledLoginSession,lease:SessionLease,intent:InstagramReadIntent):void{
  const record=issued.get(session);assertSessionLease(lease,'instagram');if(!record||record.lease!==lease||record.intent!==JSON.stringify(intent)||session.deadline!==(sessionLeaseDeadline(lease,'instagram')??session.deadline))throw new AppError('invalid_argument','受控空源capability不属于当前lease/完整intent');
}
/** Proposed private human-auth grant, not an enabled route rule or content-read permission. */
export const instagramControlledLoginExperimentScope=Object.freeze({
  purpose:'human-authentication-only',entry:'https://www.instagram.com/accounts/login/',origin:'https://www.instagram.com',
  beforeNavigation:['http-default-deny','websocket-close','service-worker-block','worker-block','permission-deny'] as const,
  deny:['third-party-account-oauth','extra-account-settings','history','im','unknown-non-auth-writes'] as const,
  secretObservation:'none: no input, headers, request-body, screenshot or console capture',
  missingCapability:'current operator grant/ready timing and real method completeness; a finite auth-purpose candidate exists but is not proven by synthetic auth',
});
function unavailable():never{throw new AppError('unsupported','受控官方人工认证实验未获本次operator grant；默认生产装配未启用');}
/** Fixed platform/default candidate, no URL/profile/reader/UID/material arguments. Does not open anything. */
export function createInstagramControlledLoginSourceDriver():InstagramControlledLoginSourceDriver{
  if(arguments.length)throw new AppError('invalid_argument','受控登录源不接受公共path/UID/材料或URL');
  const driver:InstagramControlledLoginSourceDriver=Object.freeze({capabilities:Object.freeze({role:'controlled-login-source',productionReady:false,authScope:'unverified',child:'exit-and-close-required',manualWait:'within-original-180s'}),withLease:async()=>unavailable(),openSource:async()=>unavailable()});drivers.add(driver);return driver;
}
function localOnly():void{const root=path.resolve(config.dataDir);if(!path.basename(root).startsWith('f07f-controlled-login-')||path.resolve(process.env.TEMP??'')!==root||path.resolve(process.env.TMP??'')!==root)throw new AppError('unsupported','受控空源fixture只在自有临时namespace运行');}
/** Explicit local controls. No production path or natural-login claim. */
export function createInstagramLocalControlledLoginSource(fixture:InstagramControlledLoginFixture,deps:InstagramLocalOpenerDependencies={}){
  localOnly();return controlledDriver(createInstagramLocalControlledLoginOpener(fixture,deps),true);
}
/** Future operator-granted experiment ONLY. Constructing it never opens or reads an old profile. */
export function createInstagramOfficialManualLoginExperimentDriver(grant:InstagramManualAuthGrant,deps:InstagramLeasedOpenerDependencies={}){
  assertManualAuthGrant(grant,'official-experiment');const open=createInstagramOfficialControlledLoginOpener(grant,deps);consumeOfficialManualAuthGrant(grant);return controlledDriver(open,false).driver;
}
function controlledDriver(open:ReturnType<typeof createInstagramLocalControlledLoginOpener>,local:boolean){
  const check=()=>{if(local)localOnly();};const admitted=new WeakSet<object>(),started=new WeakSet<object>(),sessions:InstagramControlledLoginSession[]=[];let used=false;
  const driver:InstagramControlledLoginSourceDriver=Object.freeze({
    capabilities:Object.freeze({role:'controlled-login-source',productionReady:false,authScope:local?'local-synthetic-only':'explicit-official-auth-experiment',child:'exit-and-close-required',manualWait:'within-original-180s'}),
    withLease<T>(task:(l:SessionLease)=>Promise<T>,deadline:Deadline){check();if(used)throw new AppError('invalid_argument','每个受控人工grant只允许一个原lease，不重试／续租');used=true;if(deadline.remaining()>180000)throw new AppError('invalid_argument','人工等待与publication合用原180s上限，不延期');return withSessionLease('instagram',async lease=>{admitted.add(lease);try{return await task(lease);}finally{admitted.delete(lease);}},deadline,{instagram:browserProfileDir('instagram','default')});},
    async openSource(lease:SessionLease,provided:Deadline,intent:InstagramReadIntent,uncertain:()=>void,signal?:AbortSignal){
      check();assertSessionLease(lease,'instagram');if(!admitted.has(lease)||intent.purpose!=='identity-only')throw new AppError('invalid_argument','受控源仅接受本driver的default lease及identity-only意图');
      if(started.has(lease))throw new AppError('invalid_argument','同一人工源lease不重复启动SDK');started.add(lease);
      const deadline=sessionLeaseDeadline(lease,'instagram')??provided;deadline.remaining();if(signal?.aborted)throw new AppError('timeout','受控登录已取消');
      // Only Core pending/revocation barrier metadata; never activeProfile, old materials or a persistent browser.
      // This source is a genuinely empty non-persistent context. It never opens
      // the revoked/pending profile or restores its saved material. A new human
      // candidate may be verified by Core's explicit recovery publication path.
      const session=await open(lease,deadline,intent,uncertain);sessions.push(session);issued.set(session,{lease,intent:JSON.stringify(session.intent)});
      try{if(signal?.aborted)throw new AppError('timeout','受控登录已取消');await session.openManualPage();return session;}catch(e){await session.close();throw e;}
    },
  });drivers.add(driver);
  return Object.freeze({driver,diagnostics:()=>sessions.map(s=>({fresh:s.freshFacts,login:s.loginFacts,resources:s.resourceFacts}))});
}
