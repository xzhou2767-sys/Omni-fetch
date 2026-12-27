import {ResourceLifecycle,instrumentContext,completeContextClose} from '../../core/lifecycle.js';
import {admissionResource} from '../../core/admission.js';
import {opsCleanup} from '../../core/ops-audit.js';
import {flushProfileDatabases} from '../../core/managed-browser.js';
import {strategyWorkingProfile} from '../../core/session.js';
import {createVerifiedInstagramStrategy} from './verified-auth.js';
import {chromium,type Browser,type BrowserContext,type BrowserServer,type Route,type WebSocketRoute,type Page,type Request,type Cookie} from 'playwright';
import {Deadline} from '../../core/deadline.js';
import {AppError} from '../../core/errors.js';
import {assertSessionLease,leaseOperation,retainSessionLeaseRoot,sessionLeaseDeadline,type SessionLease} from '../../core/session.js';
import {InstagramTaskPolicy} from './task-scope.js';
import {validateKeywordInput} from './keyword.js';
import {validateKeywordLocator} from './keyword-reader.js';
import {withInstagramPage} from './browser.js';
import {readKeywordPage} from './keyword-reader.js';
import {InstagramAuthSession,type InstagramReadIntent,type InstagramSessionReader} from './verified-auth.js';
import {InstagramManualAuthPolicy,assertManualAuthGrant,localManualAuthControlGrant,instagramManualAuthExperiment,type InstagramManualAuthGrant} from './controlled-login-policy.js';

/** Trusted private-code dependencies only: no profile, material, URL or environment selector. */
export interface InstagramLeasedOpenerDependencies {
  launchServer?:typeof chromium.launchServer;
  connect?:typeof chromium.connect;
  cleanupMs?:number;
}
/** Separate local control entry, never accepted by the production opener. All traffic is fulfilled/aborted. */
export interface InstagramLocalFixture {documentUrl:string;html:string}
export interface InstagramLocalOpenerDependencies extends InstagramLeasedOpenerDependencies {reader?:InstagramSessionReader}
export interface InstagramFreshFacts {allCookies:0;allOrigins:0;indexedDBObserved:true;pages:0;workers:0;scopeBeforePage:true}

function frozenIntent(input:InstagramReadIntent):Readonly<InstagramReadIntent>{
  if(!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).some(k=>!['purpose','keyword','continuation'].includes(k))||!['search','identity-only'].includes(input.purpose))throw new AppError('invalid_argument','Instagram factory需要完整code-only读取意图');
  validateKeywordInput(input.keyword);if(input.continuation!==undefined)validateKeywordLocator(input.continuation,input.keyword);
  return Object.freeze({...input,...(input.continuation?{continuation:Object.freeze({...input.continuation})}:{})});
}
function checkedFixture(value:InstagramLocalFixture):Readonly<InstagramLocalFixture>{
  let u:URL;try{u=new URL(value.documentUrl);}catch{throw new AppError('invalid_argument','本地fixture URL无效');}
  if(Object.keys(value).some(k=>!['documentUrl','html'].includes(k))||!/^http:[/][/]127[.]0[.]0[.]1:[0-9]+[/]/.test(value.documentUrl)||u.protocol!=='http:'||u.hostname!=='127.0.0.1'||!u.port||u.username||u.password||u.hash||typeof value.html!=='string'||Buffer.byteLength(value.html)>65536)throw new AppError('invalid_argument','仅接受有限literal-loopback本地fulfilled fixture');
  return Object.freeze({documentUrl:u.href,html:value.html});
}
function checkedDependencies(deps:InstagramLeasedOpenerDependencies,local=false):number{
  if(!deps||typeof deps!=='object'||Array.isArray(deps)||Object.keys(deps).some(k=>!['launchServer','connect','cleanupMs',...(local?['reader']:[])].includes(k)))throw new AppError('invalid_argument','Instagram factory只接受明确的私有SDK依赖');
  const ms=deps.cleanupMs??5000;if(!Number.isFinite(ms)||ms<1||ms>10000)throw new AppError('invalid_argument','factory cleanup allowance必须为有限1..10000ms');return ms;
}
function localEndpoint(value:string):string{
  let u:URL;try{u=new URL(value);}catch{throw new AppError('internal','SDK endpoint不可用');}
  if(!value.startsWith('ws://127.0.0.1:')||u.protocol!=='ws:'||u.hostname!=='127.0.0.1'||!u.port||u.username||u.password||u.search||u.hash)throw new AppError('internal','SDK transport必须为literal-loopback');return value;
}
function claim<T>(own:(p:Promise<T>)=>void,run:()=>T|PromiseLike<T>):Promise<T>{
  let yes!:(value:T|PromiseLike<T>)=>void,no!:(error:unknown)=>void;
  const p=new Promise<T>((resolve,reject)=>{yes=resolve;no=reject;});own(p);
  try{yes(run());}catch(error){no(error);}return p;
}

/** One lease, one original Deadline and ONE absolute resource-only cleanup allowance. */
class LeasedSdkOwner {
  server?:BrowserServer;browser?:Browser;context?:BrowserContext;
  readonly lifecycle=new ResourceLifecycle();
  admission?:Awaited<ReturnType<typeof admissionResource>>;
  readonly facts={httpForwards:0,httpAborts:0,localFulfills:0,wsCloses:0,childExit:false,childClose:false,contextClose:false,browserDisconnected:false,serverCloseCalls:0,cleanupStarts:0};
  freshness?:InstagramFreshFacts;
  private pending=new Set<Promise<unknown>>();private acquisitions=new Set<Promise<unknown>>();private revision=0;
  private drainers=new Set<()=>Promise<void>>();private closes=new Map<object,Promise<unknown>>();
  private childDone?:Promise<unknown>;private contextDone?:Promise<void>;
  private sdkRaw?:Promise<void>;private sdkClosing?:Promise<void>;private closing?:Promise<void>;
  private grace?:Deadline;private timer?:NodeJS.Timeout;private interrupted?:AppError;
  private stopped=false;private resourcesClosed=false;private held=false;private sdkFailed=false;
  private cancel!:(error:AppError)=>void;readonly cancelled:Promise<never>;
  private end!:(error?:AppError)=>void;
  constructor(readonly lease:SessionLease,readonly deadline:Deadline,readonly cleanupMs:number,private onUncertain:()=>void){
    this.cancelled=new Promise((_,reject)=>{this.cancel=reject;});void this.cancelled.catch(()=>{});
    const lifetime=new Promise<void>((resolve,reject)=>{this.end=error=>error?reject(error):resolve();});
    // Actual resource lifetime, not an early cancellation view, remains under the lease.
    void leaseOperation(lease,'instagram',()=>lifetime).catch(()=>{});
    this.timer=setTimeout(()=>{this.stop(new AppError('timeout','Instagram factory原预算已耗尽'));void this.finish().catch(()=>{});},deadline.remaining());
  }
  check():number{if(this.stopped)throw this.interrupted??new AppError('timeout','Instagram factory已停止');return this.deadline.remaining();}
  private stop(error=new AppError('timeout','Instagram factory已停止')):void{
    if(this.stopped)return;this.stopped=true;this.interrupted=error;this.grace=new Deadline(this.cleanupMs);this.facts.cleanupStarts++;this.cancel(error);
    if(this.timer)clearTimeout(this.timer);
  }
  private hold():void{opsCleanup('uncertain');if(this.held)return;this.held=true;retainSessionLeaseRoot(this.lease,'instagram');this.onUncertain();}
  private track<T>(p:Promise<T>,sdk:boolean,acquisition:boolean):void{
    this.revision++;this.pending.add(p);if(acquisition)this.acquisitions.add(p);
    void p.then(()=>{this.pending.delete(p);this.acquisitions.delete(p);},()=>{if(sdk)this.sdkFailed=true;this.pending.delete(p);this.acquisitions.delete(p);});
  }
  private start<T>(run:()=>T|PromiseLike<T>,sdk=false,acquisition=false,active=true):Promise<T>{
    if(active)this.check();return claim(p=>this.track(p,sdk,acquisition),run);
  }
  task<T>(run:()=>Promise<T>):Promise<T>{return this.start(run);}
  sdk<T>(run:()=>Promise<T>,acquisition=false):Promise<T>{return this.start(run,true,acquisition);}
  handler(run:()=>Promise<void>):Promise<void>{
    if(this.resourcesClosed)return Promise.resolve();return this.start(run,true,false,false).then(()=>{},()=>{});
  }
  cleanup(run:()=>Promise<void>):Promise<void>{return this.start(run,true,false,false);}
  ownDrainer(drain:()=>Promise<void>):void{this.drainers.add(drain);}
  attachServer(server:BrowserServer):void{
    this.server=server;const child=server.process();this.lifecycle.facts.pid=child.pid;if(!child)throw new AppError('unsupported','BrowserServer未提供可归属child');
    const exited=new Promise<void>(resolve=>{if(child.exitCode!==null||child.signalCode!==null){this.facts.childExit=true;resolve();}else child.once('exit',()=>{this.facts.childExit=true;resolve();});});
    const closed=new Promise<void>(resolve=>{child.once('close',()=>{this.facts.childClose=true;resolve();});});this.childDone=Promise.all([exited,closed]);
    if(this.stopped)this.closeKnown();
  }
  attachBrowser(browser:Browser):void{this.browser=browser;this.facts.browserDisconnected=!browser.isConnected();browser.once('disconnected',()=>{this.facts.browserDisconnected=true;});if(this.stopped)this.closeKnown();}
  attachContext(context:BrowserContext):void{this.context=context;instrumentContext(context,this.lifecycle);this.contextDone=new Promise(resolve=>context.once('close',()=>{this.facts.contextClose=true;resolve();}));if(this.stopped)this.closeKnown();}
  private memoClose(key:object,run:()=>Promise<unknown>):Promise<unknown>{
    return this.closes.get(key)??claim(p=>{this.closes.set(key,p);this.track(p,true,false);},run);
  }
  private closeKnown():void{
    // The owned BrowserServer terminates the real child; the client disconnect and
    // context-close events are separately required, never inferred from close().
    if(this.server){
      void this.memoClose(this.server,()=>this.lifecycle.close({stop:async()=>{await Promise.all((this.context?.pages?.()??[]).map(p=>p.close()));await this.context?.request?.dispose?.();},contextClose:async()=>{if(this.context)await this.memoClose(this.context,()=>completeContextClose(()=>this.context!.close(),async()=>{await this.childDone;},()=>this.facts.childExit&&this.facts.childClose&&this.facts.contextClose&&this.facts.browserDisconnected,this.lifecycle.facts));},processClose:async()=>{this.facts.serverCloseCalls++;await this.server!.close();await this.childDone;if(this.browser?.isConnected())await this.browser.close();if(!this.facts.childExit||!this.facts.childClose||this.context&&!this.facts.contextClose)throw Error('close proof missing');}},this.cleanupMs)).catch(()=>{});
      // Do not race three SDK close protocols against each other. Once the real
      // child is closed, any late client/context still needs its own close.
      if(this.facts.childClose){
        if(this.context&&!this.facts.contextClose)void this.memoClose(this.context,()=>this.context!.close()).catch(()=>{});
        if(this.browser&&this.browser.isConnected())void this.memoClose(this.browser,()=>this.browser!.close()).catch(()=>{});
      }
    }else if(this.browser)void this.memoClose(this.browser,()=>this.browser!.close()).catch(()=>{});
    else if(this.context)void this.memoClose(this.context,()=>this.context!.close()).catch(()=>{});
  }
  private async waitGrace<T>(p:Promise<T>):Promise<T>{
    let timer:NodeJS.Timeout|undefined;
    try{return await Promise.race([p,new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(Error('resource-unconfirmed')),this.grace!.remaining());})]);}
    finally{if(timer)clearTimeout(timer);}
  }
  /** Does NOT await native read/full task: those may themselves be awaiting SDK abort. */
  closeSdk():Promise<void>{
    this.stop();return this.sdkClosing??claim(p=>{this.sdkClosing=p;},async()=>{
      const original=this.sdkRaw??claim<void>(p=>{this.sdkRaw=p;},async()=>{
        this.closeKnown();while(this.acquisitions.size)await Promise.allSettled([...this.acquisitions]);
        this.closeKnown();await Promise.allSettled([...this.closes.values()]);
        if(this.server)await this.childDone;if(this.context)await this.contextDone;
        if(this.browser&&this.browser.isConnected())throw Error('sdk-still-connected');
      });
      try{await this.waitGrace(original);}catch{this.hold();throw new AppError('internal','Instagram factory原SDK/child关闭未确认');}
    });
  }
  finish():Promise<void>{
    this.stop();return this.closing??claim(p=>{this.closing=p;},async()=>{
      try{
        await this.waitGrace((async()=>{
          await Promise.allSettled([this.closeSdk()]);
          for(;;){
            for(const drain of this.drainers)this.start(drain,true,false,false);this.drainers.clear();
            await Promise.allSettled([...this.pending]);const revision=this.revision;
            await new Promise<void>(resolve=>setImmediate(resolve));
            if(!this.pending.size&&!this.drainers.size&&revision===this.revision)break;
          }
          this.closeKnown();await Promise.allSettled([...this.closes.values()]);
          if(this.server)await this.childDone;if(this.context)await this.contextDone;
          if(this.browser&&this.browser.isConnected())throw Error('sdk-still-connected');
        })());
        await this.admission?.closed();this.resourcesClosed=true;opsCleanup('confirmed');
      }catch{
        this.hold();const error=new AppError('internal','Instagram factory原SDK/child/任务未确认结束，保留根锁');this.end(error);throw error;
      }
      const error=this.sdkFailed?new AppError('internal','Instagram factory SDK任务失败但资源已确认结束'):undefined;
      this.end(error);if(error)throw error;
    });
  }
}

export class InstagramLeasedSession extends InstagramAuthSession {
  constructor(context:BrowserContext,browser:Browser,deadline:Deadline,onUncertain:()=>void,intent:InstagramReadIntent,private owner:LeasedSdkOwner,reader:InstagramSessionReader){
    // Base installs the immutable same-q/cursor memo before this wrapper claims
    // the ORIGINAL reader task and synchronously enters the SDK/reader callback.
    super(context,browser,deadline,onUncertain,intent,(session,scope)=>owner.task(()=>reader(session,scope)));
  }
  get freshFacts():Readonly<InstagramFreshFacts>{if(!this.owner.freshness)throw new AppError('unsupported','工作 Profile 不提供全新空态证明');return Object.freeze({...this.owner.freshness});}
  get resourceFacts(){return Object.freeze({...this.owner.facts});}
  override ownRouteDrain(drain:()=>Promise<void>):void{this.owner.ownDrainer(drain);}
  override abortSdk():Promise<void>{return this.owner.closeSdk();}
  override close():Promise<void>{return this.owner.finish();}
  /** Trusted private full-task seam; raw task stays owned if its caller view is cancelled. */
  runOwned<T>(task:()=>Promise<T>):Promise<T>{
    try{return Promise.race([this.owner.task(task),this.owner.cancelled]).catch(error=>{throw error instanceof AppError?error:new AppError('internal','Instagram owned任务失败');});}
    catch(error){return Promise.reject(error instanceof AppError?error:new AppError('internal','Instagram owned任务未启动'));}
  }
}
const defaultReader:InstagramSessionReader=(session,intent)=>{
  const documentUrl='https://www.instagram.com/explore/search/keyword/?q='+encodeURIComponent(intent.keyword);
  return withInstagramPage(session.deadline,page=>readKeywordPage(page,session.deadline,intent.keyword,intent.continuation),{
    task:{documentUrl,readFamily:'keyword-serp'},borrowedContext:{context:session.context,abortOwner:()=>session.abortSdk(),ownRouteDrain:drain=>session.ownRouteDrain(drain)},onUncertain:()=>{session.uncertainTask=true;session.onUncertain();}
  });
};
function opener(deps:InstagramLeasedOpenerDependencies,cleanupMs:number,fixture?:Readonly<InstagramLocalFixture>,reader:InstagramSessionReader=defaultReader,login?:Readonly<{fixture?:InstagramControlledLoginFixture;grant:InstagramManualAuthGrant}>,material?:Readonly<{cookies:Cookie[]}>,working=false){
  return (lease:SessionLease,provided:Deadline,input:InstagramReadIntent,onUncertain:()=>void=()=>{}):Promise<InstagramLeasedSession>=>{
    assertSessionLease(lease,'instagram');const intent=frozenIntent(input),deadline=sessionLeaseDeadline(lease,'instagram')??provided;deadline.remaining();
    const policy=new InstagramTaskPolicy({documentUrl:'https://www.instagram.com/explore/search/keyword/?q='+encodeURIComponent(intent.keyword),readFamily:'keyword-serp'});
    return leaseOperation(lease,'instagram',async()=>{
      const owner=new LeasedSdkOwner(lease,deadline,cleanupMs,onUncertain);
      const profile=working?await strategyWorkingProfile(lease,'instagram',createVerifiedInstagramStrategy(async()=>{throw Error('path inspection only');})):undefined;
      if(profile)owner.ownDrainer(()=>flushProfileDatabases(profile));
      const operation=owner.task(async()=>{
        owner.admission=await admissionResource(owner.lifecycle.facts.resourceId);
        // Private persistent launch takes the server-side enum, rather than the
        // public newContext boolean. Preserve the same download-denial policy.
        await owner.sdk(async()=>{const server=await(deps.launchServer??chromium.launchServer.bind(chromium))({...profile?{_userDataDir:profile,_sharedBrowser:true,serviceWorkers:'block',locale:'en-US',acceptDownloads:'deny'}:{},headless:!login||!!login.fixture,channel:'chrome',host:'127.0.0.1',timeout:owner.check(),args:fixture||login?.fixture?['--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']:[]});owner.attachServer(server);await owner.admission?.pid(server.process().pid!);return server;},true);
        await owner.sdk(async()=>{const browser=await(deps.connect??chromium.connect.bind(chromium))(localEndpoint(owner.server!.wsEndpoint()),{timeout:owner.check()});owner.attachBrowser(browser);return browser;},true);
        if(owner.browser!.contexts().length!==(profile?1:0))throw new AppError('internal','factory context role不匹配');
        const context=await owner.sdk(async()=>{const context=profile?owner.browser!.contexts()[0]!:await owner.browser!.newContext({serviceWorkers:'block',locale:'en-US',acceptDownloads:false});owner.attachContext(context);return context;},true);
        const loginFence=login?new ControlledLoginFence(context,owner,login,policy):undefined;
         const abort=(route:Route)=>owner.cleanup(()=>route.abort());
        await owner.sdk(()=>context.route('**/*',route=>owner.handler(async()=>{
          try{owner.check();}catch{owner.facts.httpAborts++;await abort(route);return;}
          const request=route.request();
           if(loginFence){await loginFence.route(route);return;}
          if(fixture){
            if(request.method()==='GET'&&request.resourceType()==='document'&&request.url()===fixture.documentUrl){owner.facts.localFulfills++;await owner.cleanup(()=>route.fulfill({status:200,contentType:'text/html',body:fixture.html}));}
            else{owner.facts.httpAborts++;await abort(route);}return;
          }
          if(policy.general(request.url(),request.method(),request.resourceType(),request)){owner.facts.httpForwards++;await owner.sdk(()=>route.continue());}
          else{owner.facts.httpAborts++;await abort(route);}
        })));
        await owner.sdk(()=>context.routeWebSocket('**/*',(socket:WebSocketRoute)=>owner.handler(async()=>{owner.facts.wsCloses++;await owner.cleanup(()=>socket.close());})));
        await owner.sdk(()=>context.addInitScript(()=>{
          const blocked=class {constructor(){throw new DOMException('Task workers disabled','SecurityError');}};
          for(const key of ['Worker','SharedWorker'])Object.defineProperty(globalThis,key,{value:blocked,writable:false,configurable:false});
          try{if(navigator.serviceWorker)Object.defineProperty(navigator.serviceWorker,'register',{value:()=>Promise.reject(new DOMException('Task service workers disabled','SecurityError')),writable:false,configurable:false});}catch{/* engine serviceWorkers:block remains authoritative */}
        }));
        const state=await owner.sdk(()=>context.storageState({indexedDB:true})),all=await owner.sdk(()=>context.cookies());
        const pages=context.pages().length,workers=context.serviceWorkers().length;
        if(!profile&&(all.length||state.cookies.length||state.origins.length||pages||workers))throw new AppError('internal','factory并非全新空态/静默上下文');owner.check();
        if(!profile)owner.freshness={allCookies:all.length as 0,allOrigins:state.origins.length as 0,indexedDBObserved:true,pages:pages as 0,workers:workers as 0,scopeBeforePage:true};
        if(profile){for(const page of context.pages()){if(page.url()!=='about:blank')throw new AppError('internal','工作 Profile 带有未获准恢复页面');await owner.sdk(()=>page.close());}if(workers)throw new AppError('internal','工作 Profile 有不受管 worker');}
        if(material){await owner.sdk(()=>context.clearPermissions());await owner.sdk(()=>context.addCookies(material.cookies));owner.check();}
        return loginFence?new InstagramControlledLoginSession(context,owner.browser!,deadline,onUncertain,intent,owner,reader,loginFence):new InstagramLeasedSession(context,owner.browser!,deadline,onUncertain,intent,owner,reader);
      });
      try{return await Promise.race([operation,owner.cancelled]);}
      catch(error){await owner.finish();throw error instanceof AppError?new AppError(error.code,'Instagram leased factory未完成'):new AppError('internal','Instagram leased factory未完成');}
    });
  };
}
/** Production private opener: not registered and does not accept localFixture/reader/profile/material. */
export function createInstagramLeasedOpener(deps:InstagramLeasedOpenerDependencies={}){return opener(deps,checkedDependencies(deps));}
/** Explicit code-only loopback/fulfilled controls; NEVER a public selector or env override. */
export function createInstagramLocalFixtureOpener(fixture:InstagramLocalFixture,deps:InstagramLocalOpenerDependencies={}){
  return opener(deps,checkedDependencies(deps,true),checkedFixture(fixture),deps.reader??(async()=>{throw new AppError('unsupported','本地fixture不声明Instagram业务读取');}));

}

/** Local mechanical controls ONLY. These are not Instagram auth endpoints. */
export const controlledLoginFixtureUrls=Object.freeze({login:'http://127.0.0.1:32189/controlled-login',auth:'http://127.0.0.1:32189/controlled-auth',task:'http://127.0.0.1:32189/controlled-keyword'});
export interface InstagramControlledLoginFixture {loginHtml:string;taskHtml:string}
class ControlledLoginFence {
  private phase:'manual'|'restricting'|'task'|'closed'='manual';private page?:Page;private opening?:Promise<void>;private narrowing?:Promise<void>;
  private complete!:(value:boolean)=>void;private readonly manual:Promise<boolean>;private signalled=false;
  private flights=new Map<Request,()=>void>();private network=new Set<Promise<void>>();
  readonly facts={manualSignals:0,loginNavigations:0,authRequests:0,taskDocuments:0,denied:0,authInFlightAtSwitch:0,authSettledBeforeTask:false,loginPageClosed:false,permissionsDenied:false};
  private authPolicy:InstagramManualAuthPolicy;
  constructor(private context:BrowserContext,private owner:LeasedSdkOwner,private setup:Readonly<{fixture?:InstagramControlledLoginFixture;grant:InstagramManualAuthGrant}>,private taskPolicy:InstagramTaskPolicy){
    this.authPolicy=new InstagramManualAuthPolicy(setup.grant);
    this.manual=new Promise(resolve=>{this.complete=resolve;});
    const settled=(r:Request)=>{this.flights.get(r)?.();this.flights.delete(r);};context.on('requestfinished',settled);context.on('requestfailed',settled);
    context.once('close',()=>{for(const resolve of this.flights.values())resolve();this.flights.clear();});
    owner.ownDrainer(async()=>{this.stop();await Promise.all([...this.network]);});
  }
  get state(){return this.phase;}
  checkTask():void{this.owner.check();if(this.phase!=='task')throw new AppError('invalid_argument','人工完成只准后续验证；受控源尚未收紧到只读任务');}
  signal():void{this.owner.check();if(this.phase!=='manual'||!this.page||this.signalled)throw new AppError('invalid_argument','人工完成信号不在当前等待窗口');this.signalled=true;this.facts.manualSignals++;this.complete(true);}
  stop():void{this.phase='closed';this.complete(false);}
  open():Promise<void>{return this.opening??claim(p=>{this.opening=p;},()=>this.owner.task(async()=>{
    // Fresh permission defaults deny all grants. No grantPermissions or browser UI permission acceptance.
    await this.owner.sdk(()=>this.context.clearPermissions());this.facts.permissionsDenied=true;
    const page=await this.owner.sdk(async()=>{const p=await this.context.newPage();this.page=p;return p;},true);this.owner.check();
    this.facts.loginNavigations++;await this.owner.sdk(()=>page.goto(this.setup.fixture?controlledLoginFixtureUrls.login:instagramManualAuthExperiment.entry,{timeout:this.owner.check()}).then(()=>{}));
  }));}
  restrict():Promise<void>{return this.narrowing??claim(p=>{this.narrowing=p;},()=>this.owner.task(async()=>{
    const completed=await this.manual;this.owner.check();if(!completed||!this.page)throw new AppError('timeout','受控人工等待结束，未允许业务读取');
    // Revoke auth admission SYNCHRONOUSLY, before any await or SDK callback can reenter.
    this.phase='restricting';this.facts.authInFlightAtSwitch=this.network.size;
    // Observe actual requestfinished/requestfailed while the page is still attached;
    // destroying it first may discard the SDK completion event. No new auth is admitted.
    await Promise.all([...this.network]);this.owner.check();
    await this.owner.sdk(()=>this.page!.close());this.facts.loginPageClosed=this.page.isClosed();
    if(!this.facts.loginPageClosed||this.context.pages().some(p=>p.url()!=='about:blank')||this.context.serviceWorkers().length)throw new AppError('internal','受控登录页／传输未静默结束');
    this.facts.authSettledBeforeTask=true;this.phase='task';
  }));}
  private trackTransport(r:Request):void{const p=new Promise<void>(resolve=>this.flights.set(r,resolve));this.network.add(p);void p.then(()=>this.network.delete(p));}
  async route(route:Route):Promise<void>{
    const r=route.request(),url=r.url(),method=r.method(),type=r.resourceType();let body:string|undefined;
    if(!this.setup.fixture){
      let ownedPage=false;try{ownedPage=r.frame().page()===this.page;}catch{}
      if(this.phase==='manual'&&ownedPage&&this.authPolicy.admit(url,method,type)){this.facts.authRequests++;this.trackTransport(r);this.owner.facts.httpForwards++;await this.owner.sdk(()=>route.continue());return;}
      if(this.phase==='task'&&this.taskPolicy.general(url,method,type,r)){this.owner.facts.httpForwards++;await this.owner.sdk(()=>route.continue());return;}
      this.facts.denied++;this.owner.facts.httpAborts++;await this.owner.cleanup(()=>route.abort());return;
    }
    if(this.phase==='manual'&&method==='GET'&&type==='document'&&url===controlledLoginFixtureUrls.login&&this.authPolicy.admit(instagramManualAuthExperiment.entry,method,type))body=this.setup.fixture.loginHtml;
    else if(this.phase==='manual'&&method==='POST'&&['xhr','fetch'].includes(type)&&url===controlledLoginFixtureUrls.auth&&this.authPolicy.admit('https://www.instagram.com/api/v1/web/accounts/login/ajax/',method,type)){body='{"syntheticAuthTransport":true}';this.facts.authRequests++;}
    else if(this.phase==='task'&&method==='GET'&&type==='document'&&url===controlledLoginFixtureUrls.task){body=this.setup.fixture.taskHtml;this.facts.taskDocuments++;}
    if(body===undefined){this.facts.denied++;this.owner.facts.httpAborts++;await this.owner.cleanup(()=>route.abort());return;}
    // Original transport settlement remains owned independently from the route-fulfill promise.
    this.trackTransport(r);
    this.owner.facts.localFulfills++;await this.owner.cleanup(()=>route.fulfill({status:200,contentType:method==='POST'?'application/json':'text/html',body}));
  }
}
/** Separate role: no read before explicit manual signal AND auth-scope revocation. */
export class InstagramControlledLoginSession extends InstagramLeasedSession {
  private controlledRead?:ReturnType<InstagramLeasedSession['read']>;
  constructor(context:BrowserContext,browser:Browser,deadline:Deadline,uncertain:()=>void,intent:InstagramReadIntent,owner:LeasedSdkOwner,reader:InstagramSessionReader,private fence:ControlledLoginFence){super(context,browser,deadline,uncertain,intent,owner,reader);}
  openManualPage(){return this.fence.open();}
  manualComplete():void{this.fence.signal();}
  restrictToTask(){return this.fence.restrict();}
  get loginFacts(){return Object.freeze({...this.fence.facts,phase:this.fence.state});}
  override read(intent:InstagramReadIntent=this.intent){
    try{const n=frozenIntent(intent),key=(i:InstagramReadIntent)=>{const c=i.continuation;return JSON.stringify([i.purpose,i.keyword,c?[c.v,c.kind,c.keyword,c.after,c.searchSession,c.serpSession]:null]);};if(key(n)!==key(this.intent))throw new AppError('invalid_argument','受控源不改写完整intent');if(this.controlledRead)return this.controlledRead;this.fence.checkTask();}catch(e){return Promise.reject(e);}
    return claim(p=>{this.controlledRead=p;},()=>super.read(intent));
  }
  override abortSdk(){this.fence.stop();return super.abortSdk();}
  override close(){this.fence.stop();return super.close();}
}
/** No production URL/reader/material override: explicit local fixture role only. */
export function createInstagramOfficialControlledLoginOpener(grant:InstagramManualAuthGrant,deps:InstagramLeasedOpenerDependencies={}){
  assertManualAuthGrant(grant,'official-experiment');const open=opener(deps,checkedDependencies(deps),undefined,defaultReader,Object.freeze({grant}));
  return async(...args:Parameters<typeof open>)=>await open(...args) as InstagramControlledLoginSession;
}

export function createInstagramAuthorizedMaterialOpener(material:Readonly<{cookies:Cookie[]}>,deps:InstagramLeasedOpenerDependencies={}){
  if(!material||typeof material!=='object'||Object.keys(material).some(k=>k!=='cookies')||!Array.isArray(material.cookies)||!material.cookies.length||material.cookies.some(c=>!c||typeof c!=='object'||typeof c.name!=='string'||!c.name||typeof c.value!=='string'||!c.value||!['.instagram.com','www.instagram.com','instagram.com'].includes(c.domain)||c.path!=='/'||!['Strict','Lax','None',undefined].includes(c.sameSite as any)||c.partitionKey!==undefined))throw new AppError('invalid_argument','授权材料只接受内存Instagram Cookie数组');
  const open=opener(deps,checkedDependencies(deps),undefined,defaultReader,undefined,Object.freeze({cookies:material.cookies.map(c=>({...c}))}));
  return (...args:Parameters<typeof open>)=>open(...args);
}
/** Local control only: literal-loopback fulfilled document and explicit reader, no IG. */
export function createInstagramLocalAuthorizedMaterialOpener(fixture:InstagramLocalFixture,material:Readonly<{cookies:Cookie[]}>,deps:InstagramLocalOpenerDependencies={}){
  if(!deps.reader)throw new AppError('invalid_argument','本地授权材料opener需要显式reader');
  const open=opener(deps,checkedDependencies(deps,true),checkedFixture(fixture),deps.reader,undefined,Object.freeze({cookies:material.cookies.map(c=>({...c}))}));
  return (...args:Parameters<typeof open>)=>open(...args);
}
export function createInstagramLocalControlledLoginOpener(fixture:InstagramControlledLoginFixture,deps:InstagramLocalOpenerDependencies={}){
  if(!fixture||Object.keys(fixture).some(k=>!['loginHtml','taskHtml'].includes(k))||![fixture.loginHtml,fixture.taskHtml].every(x=>typeof x==='string'&&Buffer.byteLength(x)<=65536))throw new AppError('invalid_argument','受控登录fixture只接受有限本地文档');
  const reader:InstagramSessionReader=deps.reader??(async(session,intent)=>{
    const page=await session.context.newPage();try{await page.goto(controlledLoginFixtureUrls.task,{timeout:session.deadline.remaining()});const payload=await page.evaluate(()=>(globalThis as any).syntheticNative);
      return await readKeywordPage({page:{evaluate:async()=>true},navigate:async()=>{},waitForGraphql:async()=>({variables:{query:intent.keyword,search_session_id:'SYNTHETIC-S',serp_session_id:'SYNTHETIC-T'},postData:'doc_id=SYNTHETIC-LOCAL'}),replayGraphql:async()=>payload} as any,session.deadline,intent.keyword,intent.continuation);
    }finally{await page.close();}
  });
  const open=opener(deps,checkedDependencies(deps,true),undefined,reader,Object.freeze({fixture:Object.freeze({...fixture}),grant:localManualAuthControlGrant()}));
  return async(...args:Parameters<typeof open>)=>await open(...args) as InstagramControlledLoginSession;
}

/** Work role has no freshFacts and is never eligible as publication source/target. */
export function createInstagramWorkingOpener(deps:InstagramLeasedOpenerDependencies={}){return opener(deps,checkedDependencies(deps),undefined,defaultReader,undefined,undefined,true);}
