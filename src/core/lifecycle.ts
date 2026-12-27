import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {Deadline} from './deadline.js';
import {AppError} from './errors.js';
import {currentOpsTask,opsCleanup,opsStage} from './ops-audit.js';
export interface LifecycleFacts {resourceId:string;dataDirectory?:string;platform?:string;accountScope?:string;taskId:string|null;state:'active'|'draining'|'context-closing'|'process-closing'|'confirmed'|'late-confirmed'|'uncertain';pending:number;contextCloseReturned:boolean;pid?:number;deadlineExceeded?:boolean;contextCloseOutcome?:'fulfilled'|'transport-closed-after-confirmed-exit';processExitConfirmed:boolean;recovery?:string}
const records=new Map<string,LifecycleFacts>();
export function lifecycleStatus(root?:string){return [...records.values()].filter(x=>!root||x.dataDirectory===path.resolve(root)).map(x=>({...x}));}
export class ResourceLifecycle {
 readonly facts:LifecycleFacts={resourceId:'resource.'+randomUUID(),taskId:currentOpsTask()?.taskId??null,...currentOpsTask()?{dataDirectory:currentOpsTask()!.dataDir,platform:currentOpsTask()!.platform,accountScope:currentOpsTask()!.accountScope}:{},state:'active',pending:0,contextCloseReturned:false,processExitConfirmed:false};
 private pending=new Set<Promise<unknown>>();private closing?:Promise<void>;
 constructor(){records.set(this.facts.resourceId,this.facts);if(records.size>200){for(const [id,f]of records)if(f.state==='confirmed'){records.delete(id);break;}}}
 track<T>(run:()=>Promise<T>):Promise<T>{
  if(this.facts.state!=='active')return Promise.reject(new AppError('timeout','资源已停止接纳新操作'));
  let yes!:(value:T|PromiseLike<T>)=>void,no!:(error:unknown)=>void;const p=new Promise<T>((resolve,reject)=>{yes=resolve;no=reject;});this.pending.add(p);this.facts.pending=this.pending.size;try{yes(run());}catch(e){no(e);}
  void p.then(()=>this.settled(p),()=>this.settled(p));return p;
 }
 private settled(p:Promise<unknown>){this.pending.delete(p);this.facts.pending=this.pending.size;}
 close(hooks:{stop?:()=>Promise<unknown>;contextClose:()=>Promise<unknown>;processClose:()=>Promise<unknown>;flush?:()=>Promise<unknown>},budgetMs:number):Promise<void>{
  return this.closing??=(async()=>{const deadline=new Deadline(budgetMs);let timer:NodeJS.Timeout|undefined;
   const original=(async()=>{this.facts.state='draining';opsStage('draining');await hooks.stop?.();while(this.pending.size)await Promise.allSettled([...this.pending]);this.facts.state='context-closing';await hooks.contextClose();this.facts.contextCloseReturned=true;this.facts.state='process-closing';await hooks.processClose();this.facts.processExitConfirmed=true;await hooks.flush?.();this.facts.state=this.facts.deadlineExceeded?'late-confirmed':'confirmed';opsCleanup(this.facts.deadlineExceeded?'uncertain':'confirmed');})();void original.catch(()=>{});
   try{await Promise.race([original,new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(Error('drain deadline')),deadline.remaining());})]);}
   catch{this.facts.deadlineExceeded=true;this.facts.state='uncertain';this.facts.recovery='保留账号根锁；先检查诊断 resourceId、原进程 PID 与在途任务，确认真实退出和 SQLite 结束后由所有者处理锁；不自动删 SingletonLock';opsCleanup('uncertain');throw new AppError('internal','资源排空、context.close 返回或真实进程退出未确认；保留根锁',{hint:this.facts.recovery});}
   finally{if(timer)clearTimeout(timer);}
  })();
 }
}
/** Playwright 1.64.1 persistent BrowserServer closes its transport before the
 * close RPC acknowledgement. A rejected RPC is NEVER itself exit evidence. */
export async function completeContextClose(close:()=>Promise<unknown>,exited:()=>Promise<unknown>,confirmed:()=>boolean,facts:LifecycleFacts):Promise<void>{
 try{await close();facts.contextCloseOutcome='fulfilled';}
 catch(error){if(!(error instanceof Error)||!/browserContext[.]close: Browser closed$/.test(error.message))throw error;await exited();if(!confirmed())throw error;facts.contextCloseOutcome='transport-closed-after-confirmed-exit';}
}
/** Track original SDK promises, not timeout/cancellation views. No extra polling delay. */
export function instrumentContext(context:any,life:ResourceLifecycle):void{
 const seen=new WeakSet<object>();
 const response=(r:any)=>{if(!r||seen.has(r))return;seen.add(r);for(const name of ['body','text','json'])if(typeof r[name]==='function'){const method=r[name].bind(r);r[name]=(...args:unknown[])=>life.track(()=>method(...args));}};
 const page=(p:any)=>{if(!p||seen.has(p))return;seen.add(p);p.on?.('response',response);if(typeof p.route==='function'){const route=p.route.bind(p);p.route=(url:unknown,handler:(...args:any[])=>unknown,...args:unknown[])=>route(url,(...values:any[])=>life.facts.state==='active'?life.track(async()=>handler(...values)):values[0].abort(),...args);}for(const name of ['goto','reload','waitForResponse','evaluate','waitForFunction'])if(typeof p[name]==='function'){const method=p[name].bind(p);p[name]=(...args:unknown[])=>life.track(async()=>{const value=await method(...args);if(name==='goto'||name==='reload'||name==='waitForResponse')response(value);return value;});}};
 for(const p of context.pages?.()??[])page(p);
 if(context.request){for(const name of ['get','post','fetch','head'])if(typeof context.request[name]==='function'){const method=context.request[name].bind(context.request);context.request[name]=(...args:unknown[])=>life.track(async()=>{const r=await method(...args);response(r);return r;});}}
 if(typeof context.newPage==='function'){const method=context.newPage.bind(context);context.newPage=(...args:unknown[])=>life.track(async()=>{const p=await method(...args);page(p);return p;});}
 for(const name of ['route','routeWebSocket'])if(typeof context[name]==='function'){const method=context[name].bind(context);context[name]=(url:unknown,handler:(...args:any[])=>unknown,...args:unknown[])=>method(url,(...values:any[])=>life.facts.state==='active'?life.track(async()=>handler(...values)):name==='route'?values[0].abort():values[0].close(),...args);}
}
