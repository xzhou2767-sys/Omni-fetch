import {chromium, type Browser} from 'playwright';
import {openManagedBrowser,managedBrowser} from '../../core/managed-browser.js';
import {strategyWorkingProfile} from '../../core/session.js';
import {AppError} from '../../core/errors.js';
import type {Deadline} from '../../core/deadline.js';
import {assertSessionLease,retainSessionLeaseRoot,type SessionLease} from '../../core/session.js';
import {DouyinOperationOwner,withDouyinOperationOwner} from './ownership.js';
import {createDouyinPortableAuthenticationStrategy,type DouyinPortableSession,type probeDouyinPortableContext} from './portable-auth.js';

export interface DouyinManagedSession extends DouyinPortableSession {owner:DouyinOperationOwner;browser:Browser}
export interface DouyinManagedSessionDependencies {launch:typeof chromium.launch;assertLease:typeof assertSessionLease;retainRoot:typeof retainSessionLeaseRoot;closeMs:number;/** Explicit manual search only. */interactiveSearch?:true;/** Trusted test seam; never a public argument. */probe?:typeof probeDouyinPortableContext}
/** Internal lifecycle only. The lease, fixed account and budget come from the
 * trusted caller, never a public profile/credential parameter. Each open owns a
 * new Browser and context; verification cannot reuse a candidate's resources. */
export function createDouyinManagedSessions(lease:SessionLease,deadline:Deadline,signal?:AbortSignal,dependencies:Partial<DouyinManagedSessionDependencies>={}){
 const deps:DouyinManagedSessionDependencies={launch:o=>chromium.launch(o),assertLease:assertSessionLease,retainRoot:retainSessionLeaseRoot,closeMs:10000,...dependencies};
 const owned=new WeakSet<DouyinManagedSession>(),closing=new WeakMap<DouyinManagedSession,Promise<void>>();
 const active=()=>{deps.assertLease(lease,'douyin');deadline.remaining();if(signal?.aborted)throw new AppError('timeout','抖音调用已取消');};
 const close=async(s:DouyinManagedSession):Promise<void>=>{
  if(!owned.has(s))throw new AppError('internal','浏览器所有权不符');
  let p=closing.get(s);if(!p){s.owner.stop();p=s.owner.finish(()=>managedBrowser(s.context)?.close()??s.browser.close(),deps.closeMs).catch(()=>{deps.retainRoot(lease,'douyin');throw new AppError('internal','浏览器及原始操作清理未确认，根锁已保留');});closing.set(s,p);}await p;
 };
 const open=async(options:{interactiveCandidate?:true;working?:true}={}):Promise<DouyinManagedSession>=>{
  active();const owner=new DouyinOperationOwner(deadline,signal);let browser:Browser|undefined,opening:Promise<Browser>|undefined,tracked:Awaited<ReturnType<typeof openManagedBrowser>>|undefined,trackedOpening:Promise<Awaited<ReturnType<typeof openManagedBrowser>>>|undefined;
  try{
   if(!dependencies.launch)await owner.work(async()=>{const profile=options.working?await strategyWorkingProfile(lease,'douyin',strategy):undefined;trackedOpening=openManagedBrowser(profile,{channel:'chrome',headless:options.interactiveCandidate!==true,timeout:deadline.remaining()},{serviceWorkers:'block',locale:'zh-CN',timezoneId:'Asia/Shanghai'},deps.closeMs);tracked=await trackedOpening;});
   browser=tracked?.browser??await owner.work(()=>opening=deps.launch({channel:'chrome',headless:options.interactiveCandidate!==true,timeout:deadline.remaining()}));active();
   const context=tracked?.context??await owner.work(()=>browser!.newContext({serviceWorkers:'block',locale:'zh-CN',timezoneId:'Asia/Shanghai'}));active();
   // Human login is an explicit authentication interaction. Its normal client
   // transport is separate from the read-only verification/content context.
   if(!options.interactiveCandidate){
    if(typeof context.routeWebSocket!=='function')throw new AppError('unsupported','当前浏览器不能限制WebSocket范围');
    await owner.work(()=>context.routeWebSocket('**/*',ws=>owner.handler(async()=>{await owner.cleanup(()=>ws.close());})));active();
   }
   const session:DouyinManagedSession={browser,context,owner,deadline,...(signal?{signal}:{})};owned.add(session);return session;
  }catch(error){
   owner.stop();try{await owner.finish(async()=>{if(trackedOpening)await trackedOpening.then(o=>o.close(),()=>{});else if(browser)await browser.close();else if(opening)await opening.then(b=>b.close(),()=>{});},deps.closeMs);}catch{deps.retainRoot(lease,'douyin');throw new AppError('internal','浏览器启动或清理未确认，根锁已保留');}
   if(error instanceof AppError&&['timeout','unsupported'].includes(error.code))throw new AppError(error.code,'受管浏览器启动未完成');throw new AppError('unsupported','无法启动正式Chrome受管会话');
  }
 };
 const strategy=createDouyinPortableAuthenticationStrategy({openVerification:()=>open(),closeVerification:close,...(deps.probe?{probe:async(session:DouyinManagedSession)=>(await deps.probe!({context:session.context,owner:session.owner,deadline:session.deadline,signal:session.signal})).positive}:{})});
 const run=<T>(session:DouyinManagedSession,task:()=>Promise<T>)=>{if(!owned.has(session))throw new AppError('internal','浏览器所有权不符');active();return session.owner.work(()=>{active();return withDouyinOperationOwner(session.owner,task);}).then(value=>{active();return value;});};
 return {open,close,strategy,run};
}
