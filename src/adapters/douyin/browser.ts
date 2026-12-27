import {chromium,errors,type Browser,type BrowserContext} from 'playwright';
import {Deadline} from '../../core/deadline.js';
import {AppError} from '../../core/errors.js';
import {assertSessionLease,retainSessionLeaseRoot,type SessionLease} from '../../core/session.js';
import {DouyinOperationOwner,DouyinOwnedTimeout,withDouyinOperationOwner} from './ownership.js';
export interface DouyinBrowserSession {browser:Browser;context:BrowserContext}
interface Dependencies {launch:typeof chromium.launch;assertLease:typeof assertSessionLease;retainRoot:typeof retainSessionLeaseRoot;closeTimeoutMs:number}
/** Fresh anonymous resources only. The private owner is not an identity/lease
 * capability and cannot select or restore any dedicated account profile. */
export function createDouyinBrowserDriver(dependencies:Partial<Dependencies>={}){
 const deps:Dependencies={launch:options=>chromium.launch(options),assertLease:assertSessionLease,retainRoot:retainSessionLeaseRoot,closeTimeoutMs:10000,...dependencies};
 let operating=false;const closings=new WeakMap<Browser,Promise<void>>();
 const close=(b:Browser)=>{let p=closings.get(b);if(!p){p=Promise.resolve().then(()=>b.close());closings.set(b,p);}return p;};
 return {async withLease<T>(lease:SessionLease,deadline:Deadline,task:(s:DouyinBrowserSession)=>Promise<T>,signal?:AbortSignal):Promise<T>{
  deps.assertLease(lease,'douyin');deadline.remaining();if(signal?.aborted)throw new AppError('timeout','抖音调用已取消');if(operating)throw new AppError('internal','抖音尚有进行中浏览器操作');operating=true;
  const owner=new DouyinOperationOwner(deadline,signal);let browser:Browser|undefined,opening:Promise<Browser>|undefined,result:T|undefined,failure:unknown,rootRetained=false;
  const retain=()=>{if(!rootRetained){deps.retainRoot(lease,'douyin');rootRetained=true;}};
  try{
   try{browser=await owner.work(()=>opening=deps.launch({channel:'chrome',headless:true,timeout:deadline.remaining()}));}catch(error){if(error instanceof DouyinOwnedTimeout&&opening){retain();throw new AppError('internal','浏览器启动结束状态不确定，根锁已保留');}if(error instanceof AppError)throw error;throw new AppError(error instanceof errors.TimeoutError?'timeout':'unsupported','无法启动正式Chrome headless，不会自动安装或改用其它身份');}
   const context=await owner.work(()=>browser!.newContext({serviceWorkers:'block',locale:'zh-CN',timezoneId:'Asia/Shanghai'}));
   if(typeof context.routeWebSocket!=='function')throw new AppError('unsupported','当前浏览器不能兑现WebSocket范围限制');
   await owner.work(()=>context.routeWebSocket('**/*',ws=>owner.handler(async()=>{try{await owner.cleanup(()=>ws.close());}catch{/* original settled rejection remains owned */}})));
   result=await owner.work(()=>withDouyinOperationOwner(owner,()=>task({browser:browser!,context})));deadline.remaining();
  }catch(error){failure=error instanceof AppError?new AppError(error.code,error.code==='risk_control'?'抖音页面要求安全验证；未继续读取':'抖音浏览器读取失败'):new AppError('internal','抖音浏览器读取失败');}
  finally{
   owner.stop();
   try{try{await owner.finish(async()=>{if(browser)await close(browser);else if(opening)await opening.then(late=>close(late),()=>{});},deps.closeTimeoutMs);}catch{retain();failure=new AppError('internal','浏览器或原始SDK/handler/任务清理未确认，根锁已保留');}}
   finally{operating=false;}
  }
  if(failure)throw failure;deadline.remaining();if(signal?.aborted)throw new AppError('timeout','抖音调用已取消');return result as T;
 }};
}
export type DouyinBrowserDriver=ReturnType<typeof createDouyinBrowserDriver>;
