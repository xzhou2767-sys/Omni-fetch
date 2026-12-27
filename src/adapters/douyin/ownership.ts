import {AsyncLocalStorage} from 'node:async_hooks';
import {AppError} from '../../core/errors.js';
import {Deadline} from '../../core/deadline.js';
/** Resource association only: carries no lease, identity, profile path or privilege. */
const scope=new AsyncLocalStorage<DouyinOperationOwner>();
export class DouyinOwnedTimeout extends AppError {constructor(){super('timeout','抖音原始操作超过读取预算');}}
export class DouyinOperationOwner {
  private readonly pending=new Set<Promise<unknown>>();
  private stopped=false;
  private resourcesClosed=false;
  constructor(readonly deadline:Deadline,private readonly signal?:AbortSignal,private readonly remaining?:()=>number){}
  private readBudget():number{
    if(this.stopped||this.signal?.aborted)throw new DouyinOwnedTimeout();
    return Math.min(this.deadline.remaining(),this.remaining?.()??Infinity);
  }
  isStopped():boolean{return this.stopped;}
  isResourceClosed():boolean{return this.resourcesClosed;}
  stop():void{this.stopped=true;}
  confirmResourcesClosed():void{this.resourcesClosed=true;}
  private track<T>(actual:Promise<T>):Promise<T>{
    this.pending.add(actual);void actual.then(()=>this.pending.delete(actual),()=>this.pending.delete(actual));return actual;
  }
  private bounded<T>(actual:Promise<T>,ms:number):Promise<T>{
    let timer:NodeJS.Timeout|undefined,abort:(()=>void)|undefined;
    return Promise.race([actual,new Promise<never>((_,reject)=>{
      abort=()=>{this.stop();reject(new DouyinOwnedTimeout());};
      this.signal?.addEventListener('abort',abort,{once:true});
      if(this.signal?.aborted)abort();
      timer=setTimeout(abort,ms);
    })]).finally(()=>{if(timer)clearTimeout(timer);if(abort)this.signal?.removeEventListener('abort',abort);});
  }
  /** Track the ORIGINAL SDK promise, not merely the deadline/cancel view. */
  work<T>(factory:()=>Promise<T>|T):Promise<T>{
    if(this.stopped) return Promise.reject(new DouyinOwnedTimeout());
    const remaining=this.readBudget();
    const actual=this.track(Promise.resolve().then(()=>{this.readBudget();return factory();}));
    return this.bounded(actual,remaining).then(value=>{this.readBudget();return value;});
  }
  /** Preserve the complete event-handler lifetime. No factory runs after actual
   * resource shutdown. A handler must use work/cleanup for every async SDK call. */
  handler(factory:()=>Promise<void>):Promise<void>{
    if(this.resourcesClosed)return Promise.resolve();
    const actual=this.track(Promise.resolve().then(()=>{if(this.resourcesClosed)return;return factory();}));
    const exposed=this.track(actual.then(()=>{},()=>{}));
    return exposed;
  }
  /** Closing/aborting is permitted after read stop, never dispatching new data. */
  cleanup(factory:()=>Promise<void>):Promise<void>{
    if(this.resourcesClosed)return Promise.resolve();
    return this.track(Promise.resolve().then(()=>{if(this.resourcesClosed)return;return factory();}));
  }
  async finish(closeResource:()=>Promise<void>,graceMs:number):Promise<void>{
    this.stop();const grace=new Deadline(graceMs);
    const wait=async<T>(p:Promise<T>):Promise<T>=>{let timer:NodeJS.Timeout|undefined;try{return await Promise.race([p,new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(new AppError('internal','抖音原始SDK或任务结束未确认')),grace.remaining());})]);}finally{if(timer)clearTimeout(timer);}};
    await wait(this.cleanup(closeResource));
    this.confirmResourcesClosed();
    // No new SDK work/handlers can start after confirmed shutdown. Existing
    // handlers/p can still be pending and MUST settle within this SAME grace.
    while(this.pending.size)await wait(Promise.allSettled([...this.pending]));
    grace.remaining();
  }
}
export function withDouyinOperationOwner<T>(owner:DouyinOperationOwner,task:()=>Promise<T>):Promise<T>{return scope.run(owner,task);}
export function requireDouyinOperationOwner():DouyinOperationOwner{
  const owner=scope.getStore();if(!owner)throw new AppError('internal','原生读取必须运行于抖音owned浏览器事务');return owner;
}
