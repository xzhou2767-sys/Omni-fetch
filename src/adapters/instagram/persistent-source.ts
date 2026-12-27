import { chromium, type BrowserContext, type Browser, type Page, type Route } from 'playwright';
import http from 'node:http'; import path from 'node:path';
import { AppError } from '../../core/errors.js'; import { Deadline } from '../../core/deadline.js';
import { config, browserProfileDir } from '../../core/config.js'; import { resolveAccount } from '../../core/accounts.js';
import { withSessionLease, assertSessionLease, sessionLeaseDeadline, leaseOperation, retainSessionLeaseRoot, activeProfile, assertProfileUsable, type SessionLease } from '../../core/session.js';
import { inspectAuthenticationMaterial, normalizeAuthenticationMaterial } from '../../core/authentication.js';
import { InstagramAuthSession, instagramVerifiedInspector, type InstagramReadIntent, type InstagramSessionReader } from './verified-auth.js';
import { InstagramTaskPolicy } from './task-scope.js'; import { withInstagramPage } from './browser.js';
import { readKeywordPage, validateKeywordLocator } from './keyword-reader.js'; import { validateKeywordInput } from './keyword.js';

export interface InstagramPersistentSourceDriver {
  readonly capabilities: Readonly<{ role: 'persistent-sdk-source'; productionReady: false; startup: 'unready' | 'local-service-observed-only'; child: 'unavailable' }>;
  withLease<T>(task: (lease: SessionLease) => Promise<T>, deadline: Deadline): Promise<T>;
  openSource(lease: SessionLease, deadline: Deadline, intent: InstagramReadIntent, uncertain: () => void, signal?: AbortSignal): Promise<InstagramPersistentSourceSession>;
}
const drivers = new WeakSet<object>(), issued = new WeakMap<object, PersistentOwner>();
export function isPersistentSourceDriver(value: unknown): value is InstagramPersistentSourceDriver { return !!value && typeof value === 'object' && drivers.has(value); }
export function isPersistentSourceSession(value: unknown): value is InstagramPersistentSourceSession { return !!value && typeof value === 'object' && issued.has(value); }
export function assertPersistentSource(session: InstagramPersistentSourceSession, lease: SessionLease, intent: InstagramReadIntent): void {
  const owner = issued.get(session); if (!owner || owner.lease !== lease || JSON.stringify(session.intent) !== JSON.stringify(intent) || !owner.facts.guardReady) throw new AppError('invalid_argument', 'persistent source capability不属于当前租约/完整意图');
}
export function persistentSourceClosed(session: InstagramPersistentSourceSession): boolean {
  const o = issued.get(session), f = o?.facts; return !!f && f.guardReady && !f.guardViolation && f.launchFulfilled && f.sdkCloseFulfilled && f.contextClose && f.browserDisconnected && f.pagesClosed && f.originalsSettled && f.handlersSettled;
}
function claim<T>(own: (p: Promise<T>) => void, run: () => T | PromiseLike<T>): Promise<T> { let yes!: (v: T | PromiseLike<T>) => void, no!: (e: unknown) => void; const p = new Promise<T>((a,b) => { yes=a; no=b; }); own(p); try { yes(run()); } catch(e) { no(e); } return p; }
function localNamespace(): void { const d = path.resolve(config.dataDir); if (!path.basename(d).startsWith('f07f-persistent-') || path.resolve(process.env.TEMP ?? '') !== d || path.resolve(process.env.TMP ?? '') !== d) throw new AppError('unsupported', 'local persistent fixture只接受自有临时namespace'); }
function unavailable(): never { throw new AppError('unsupported', 'persistent source启动前guard能力未证，默认保持unready'); }
interface Witness {
  origin: string; html: string; phase: 'prepare'|'boot'|'guarded'|'task'|'closed'; beforeHTTP: number; beforeWS: number;
  forwards: { phase: string; family: string; method: string }[];
  begin(): void; beforeReturn?: (context: BrowserContext, origin: string) => Promise<void>;
}
class PersistentOwner {
  context?: BrowserContext; browser?: Browser; private pages = new Set<Page>(); private pending = new Set<Promise<unknown>>(); private revision = 0;
  private drainers = new Set<() => Promise<void>>(); private sdkClose?: Promise<void>; private sdkRaw?: Promise<void>; private finishing?: Promise<void>;
  private contextDone?: Promise<void>; private browserDone?: Promise<void>; private grace?: Deadline; private timer?: NodeJS.Timeout; private stopped = false; private held = false; private routeFailed = false;
  private cancel!: (e: AppError) => void; readonly cancelled: Promise<never>; private end!: (e?: AppError) => void; private taskPage?: Page; private workerTargets = new Set<string>();
  readonly facts = { role: 'persistent-sdk-source' as const, child: 'unavailable' as const, launchStarted: false, launchFulfilled: false, guardReady: false, guardViolation: false, bootNavigations: 0, contextClose: false, browserDisconnected: false, sdkCloseFulfilled: false, pagesClosed: false, originalsSettled: false, handlersSettled: false, initialBlankPages: 0, initialNonblankPages: 0, initialWorkers: 0, preGuardHTTP: 0, preGuardWS: 0, cleanupStarts: 0, rootRetained: false, httpBlocked: 0, wsClosed: 0, sourceNative: 0, localControls: null as Readonly<Record<string, boolean>> | null };
  constructor(readonly lease: SessionLease, readonly deadline: Deadline, private ms: number, private uncertain: () => void, private witness: Witness, private intent: Readonly<InstagramReadIntent>, private signal?: AbortSignal) {
    this.cancelled = new Promise((_,r)=>{this.cancel=r;}); void this.cancelled.catch(()=>{}); const life = new Promise<void>((a,b)=>{this.end=e=>e?b(e):a();}); void leaseOperation(lease,'instagram',()=>life).catch(()=>{});
    this.timer=setTimeout(()=>{this.stop();void this.finish().catch(()=>{});},deadline.remaining()); signal?.addEventListener('abort',this.abort,{once:true}); if(signal?.aborted)this.abort();
  }
  private abort=()=>{this.stop();void this.finish().catch(()=>{});};
  check(): void { if(this.stopped||this.signal?.aborted)throw new AppError('timeout','persistent source已停止'); assertSessionLease(this.lease,'instagram');this.deadline.remaining(); }
  private hold(): void { if(!this.held){this.held=true;this.facts.rootRetained=true;retainSessionLeaseRoot(this.lease,'instagram');this.uncertain();} }
  task<T>(run:()=>Promise<T>):Promise<T>{this.check();return claim(p=>{this.revision++;this.pending.add(p);void p.then(()=>this.pending.delete(p),()=>this.pending.delete(p));},run);}
  handler(run:()=>Promise<void>):Promise<void>{ const p=claim<void>(p=>{this.revision++;this.pending.add(p);void p.then(()=>this.pending.delete(p),()=>{this.pending.delete(p);this.routeFailed=true;});},run); return p.catch(()=>{}); }
  ownDrain(d:()=>Promise<void>):void{this.drainers.add(d);}
  attach(context:BrowserContext):void{
    this.context=context;this.facts.launchFulfilled=true;this.browser=context.browser()??undefined;
    this.contextDone=new Promise(r=>context.once('close',()=>{this.facts.contextClose=true;r();}));
    if(this.browser){this.browserDone=new Promise(r=>{if(!this.browser!.isConnected()){this.facts.browserDisconnected=true;r();}else this.browser!.once('disconnected',()=>{this.facts.browserDisconnected=true;r();});});}
    const page=(p:Page)=>{this.pages.add(p);p.on('framenavigated',f=>{if(this.stopped||f!==p.mainFrame()||p.url()==='about:blank')return;const allowed=p===this.taskPage&&p.url()===this.witness.origin+'/document';if(!allowed){if(this.facts.guardReady){this.facts.guardViolation=true;this.stop();}else this.facts.bootNavigations++;}});p.on('worker',()=>{if(!this.stopped&&this.facts.guardReady){this.facts.guardViolation=true;this.stop();}});};context.pages().forEach(page);context.on('page',page);if(this.stopped)void this.closeSdk().catch(()=>{});
  }
  private stop():void{if(this.stopped)return;this.stopped=true;this.grace=new Deadline(this.ms);this.facts.cleanupStarts++;if(this.timer)clearTimeout(this.timer);this.signal?.removeEventListener('abort',this.abort);this.cancel(new AppError('timeout','persistent source已取消/收尾'));if(this.context)void this.closeSdk().catch(()=>{});queueMicrotask(()=>void this.finish().catch(()=>{}));}
  private async wait<T>(p:Promise<T>):Promise<T>{let timer:NodeJS.Timeout|undefined;try{return await Promise.race([p,new Promise<never>((_,r)=>{timer=setTimeout(()=>r(Error('persistent-original-pending')),this.grace!.remaining());})]);}finally{if(timer)clearTimeout(timer);}}
  closeSdk():Promise<void>{this.stop();return this.sdkClose??claim(p=>{this.sdkClose=p;},async()=>{
    const raw=this.sdkRaw??claim(p=>{this.sdkRaw=p;},async()=>{if(!this.context)return;await this.context.close();await this.contextDone;if(!this.browser||!this.browserDone)throw Error('browser-close-capability-unavailable');await this.browserDone;if(this.browser.isConnected()||[...this.pages].some(p=>!p.isClosed()))throw Error('pages-or-browser-live');this.facts.pagesClosed=true;this.facts.sdkCloseFulfilled=true;});
    try{await this.wait(raw);}catch{this.hold();throw new AppError('internal','persistent source SDK关闭未确认');}
  });}
  finish():Promise<void>{return this.finishing??claim(p=>{this.finishing=p;},async()=>{
    this.stop();try{await this.wait((async()=>{if(this.context)await this.closeSdk();for(;;){for(const d of this.drainers)this.handler(d);this.drainers.clear();await Promise.allSettled([...this.pending]);const rev=this.revision;await new Promise<void>(r=>setImmediate(r));if(!this.pending.size&&!this.drainers.size&&rev===this.revision)break;}if(!this.context){if(this.facts.launchStarted)throw Error('missing-acquisition');}else{await this.closeSdk();if(!this.facts.sdkCloseFulfilled)throw Error('close-not-fulfilled');}this.facts.originalsSettled=true;this.facts.handlersSettled=true;})());
      if(this.routeFailed||this.facts.guardViolation){const e=new AppError('internal','persistent source路由失败但原操作已结束');this.end(e);throw e;}this.end();
    }catch(e){if(!this.facts.originalsSettled||!this.facts.handlersSettled||this.held)this.hold();const failure=new AppError('internal',this.held?'persistent source原SDK/任务未结束，保留根锁':'persistent source操作失败但已结束');this.end(failure);throw failure;}
  });}
  private policy=new InstagramTaskPolicy();
  async guard():Promise<void>{
    const c=this.context!,b=this.browser;this.check();if(!b)throw new AppError('unsupported','persistent source缺browser闭场观察能力');
    const pages=c.pages();this.facts.initialBlankPages=pages.filter(p=>p.url()==='about:blank').length;this.facts.initialNonblankPages=pages.length-this.facts.initialBlankPages;
    const observer=await this.task(()=>b.newBrowserCDPSession());observer.on('Target.targetCreated',({targetInfo:t})=>{if(!['worker','shared_worker','service_worker'].includes(t.type))return;this.workerTargets.add(t.targetId);if(!this.stopped&&this.facts.guardReady){this.facts.guardViolation=true;this.stop();}});await this.task(()=>observer.send('Target.setDiscoverTargets',{discover:true}));const targets=await this.task(()=>observer.send('Target.getTargets'));for(const t of targets.targetInfos)if(['worker','shared_worker','service_worker'].includes(t.type))this.workerTargets.add(t.targetId);this.facts.initialWorkers=this.workerTargets.size+c.serviceWorkers().length+pages.reduce((n,p)=>n+p.workers().length,0);
    this.facts.preGuardHTTP=this.witness.beforeHTTP;this.facts.preGuardWS=this.witness.beforeWS;
    if(this.facts.initialNonblankPages||this.facts.bootNavigations||this.facts.initialWorkers||this.facts.preGuardHTTP||this.facts.preGuardWS)throw new AppError('unsupported','persistent source启动非静默或guard前已有业务forward，未ready');
    this.policy=new InstagramTaskPolicy({documentUrl:'https://www.instagram.com/explore/search/keyword/?q='+encodeURIComponent(this.intent.keyword),readFamily:'keyword-serp'});
    await this.task(()=>c.route('**/*',r=>this.handler(()=>this.route(r))));await this.task(()=>c.routeWebSocket('**/*',s=>this.handler(async()=>{this.facts.wsClosed++;await s.close();})));
    await this.task(()=>c.addInitScript(()=>{const denied=class{constructor(){throw new DOMException('Source task workers disabled','SecurityError');}};for(const key of ['Worker','SharedWorker'])Object.defineProperty(globalThis,key,{value:denied,writable:false,configurable:false});try{Object.defineProperty(navigator.serviceWorker,'register',{value:()=>Promise.reject(new DOMException('Source service workers disabled','SecurityError')),writable:false,configurable:false});}catch{}}));
    this.check();this.facts.preGuardHTTP=this.witness.beforeHTTP;this.facts.preGuardWS=this.witness.beforeWS;if(this.workerTargets.size||this.facts.bootNavigations||this.facts.preGuardHTTP||this.facts.preGuardWS)throw new AppError('unsupported','persistent source入场前已有业务forward');
    this.facts.guardReady=true;this.witness.phase='guarded';await this.task(()=>c.setOffline(false));this.check();
  }
  private async route(route:Route):Promise<void>{let allowed=false;try{this.check();const r=route.request(),p=r.frame().page();allowed=!!this.taskPage&&p===this.taskPage&&(this.policy.general(r.url(),r.method(),r.resourceType(),r)||(r.method()==='GET'&&r.resourceType()==='document'&&r.url()===this.witness.origin+'/document'));}catch{}if(allowed)await route.fallback();else{this.facts.httpBlocked++;await route.abort();}}
  reader:InstagramSessionReader=(session,intent)=>this.task(async()=>{
    this.check();this.facts.sourceNative++;
    return withInstagramPage(this.deadline,async page=>{
      this.taskPage=page.page;await this.context!.route('**/*',r=>this.handler(()=>this.route(r)));this.witness.phase='task';
      // This overlay exists ONLY in a local factory issued session. The production
      // factory below is unready and never accepts a reader/URL/material override.
      await page.page.route(this.witness.origin+'/document',r=>this.handler(()=>r.continue()));
      await page.page.goto(this.witness.origin+'/document',{timeout:this.deadline.remaining()});
      const controls=await page.page.evaluate(async()=>await(globalThis as any).controls);if(controls&&typeof controls==='object')this.facts.localControls=Object.freeze(Object.fromEntries(['worker','shared','sw','history','im','outside','ws'].map(k=>[k,controls[k]===true])));const data=await page.page.evaluate(()=>(globalThis as any).syntheticNative);
      return readKeywordPage({page:{evaluate:async()=>true},navigate:async()=>{},waitForGraphql:async()=>({variables:{query:intent.keyword,search_session_id:'SYNTHETIC-S',serp_session_id:'SYNTHETIC-T'},postData:'doc_id=SYNTHETIC'}),replayGraphql:async()=>data} as any,this.deadline,intent.keyword,intent.continuation,async()=>{});
    },{task:{documentUrl:'https://www.instagram.com/explore/search/keyword/?q='+encodeURIComponent(intent.keyword),readFamily:'keyword-serp'},borrowedContext:{context:this.context!,abortOwner:()=>this.closeSdk(),ownRouteDrain:d=>this.ownDrain(d)},signal:this.signal,closeTimeoutMs:this.ms,onUncertain:()=>this.hold()});
  });
}
class PersistentSession extends InstagramAuthSession {
  constructor(context:BrowserContext,browser:Browser,deadline:Deadline,intent:InstagramReadIntent,private owner:PersistentOwner){super(context,browser,deadline,()=>{},intent,owner.reader);}
  override abortSdk(){return this.owner.closeSdk();}override close(){return this.owner.finish();}override ownRouteDrain(d:()=>Promise<void>){this.owner.ownDrain(d);}
  runOwned<T>(task:()=>Promise<T>):Promise<T>{return Promise.race([this.owner.task(task),this.owner.cancelled]);}
  get sourceFacts(){return Object.freeze({...this.owner.facts});}
}
export type InstagramPersistentSourceSession=PersistentSession;
/** No real-root source path is enabled by this stage: there is no pre-return startup witness. */
export function createInstagramPersistentSourceDriver():InstagramPersistentSourceDriver{
  if(arguments.length)throw new AppError('invalid_argument','默认source driver不接受path/reader/材料参数');
  const d:InstagramPersistentSourceDriver=Object.freeze({capabilities:Object.freeze({role:'persistent-sdk-source' as const,productionReady:false as const,startup:'unready' as const,child:'unavailable' as const}),withLease:async()=>unavailable(),openSource:async()=>unavailable()});drivers.add(d);return d;
}
/** Explicit, own-namespace-only local observer. It never admits a production root. */
export async function createInstagramLocalPersistentSourceDriver(options:{html:string;cleanupMs?:number;launchPersistentContext?:typeof chromium.launchPersistentContext;beforeReturn?:(context:BrowserContext,origin:string)=>Promise<void>;onTaskRequest?:()=>void}){
  localNamespace();if(!options||Object.keys(options).some(k=>!['html','cleanupMs','launchPersistentContext','beforeReturn','onTaskRequest'].includes(k))||typeof options.html!=='string'||Buffer.byteLength(options.html)>65536)throw new AppError('invalid_argument','local persistent fixture字段无效');
  const ms=options.cleanupMs??2000;if(!Number.isFinite(ms)||ms<1||ms>10000)throw new AppError('invalid_argument','source cleanup必须有界');
  const sockets=new Set<any>(),witness:Witness={origin:'',html:options.html,phase:'prepare',beforeHTTP:0,beforeWS:0,forwards:[],begin(){this.phase='boot';this.beforeHTTP=0;this.beforeWS=0;},beforeReturn:options.beforeReturn};
  const server=http.createServer((req,res)=>{const family=req.url?.startsWith('/document')?'document':req.url?.includes('history')?'history':req.url?.includes('im')?'im':'other';witness.forwards.push({phase:witness.phase,family,method:req.method??'unknown'});if(witness.phase==='boot')witness.beforeHTTP++;res.writeHead(200,{'content-type':'text/html'});res.end(witness.html);if(witness.phase==='task'&&family==='document')queueMicrotask(()=>options.onTaskRequest?.());});
  server.on('connection',s=>{sockets.add(s);s.on('close',()=>sockets.delete(s));});server.on('upgrade',(_r,s)=>{if(witness.phase==='boot')witness.beforeWS++;s.destroy();});await new Promise<void>((yes,no)=>{server.once('error',no);server.listen(0,'127.0.0.1',()=>yes());});witness.origin='http://127.0.0.1:'+(server.address() as any).port;
  const admitted=new WeakSet<object>(),owners:PersistentOwner[]=[],profiles=Object.freeze({instagram:browserProfileDir('instagram')});let launches=0,preparations=0;
  const root=resolveAccount('instagram','default',profiles).profileDir;
  const withLease=<T>(task:(l:SessionLease)=>Promise<T>,deadline:Deadline)=>{localNamespace();if(deadline.remaining()>180000)throw new AppError('invalid_argument','persistent source只接受原180s以内预算');return withSessionLease('instagram',async l=>{admitted.add(l);try{return await task(l);}finally{admitted.delete(l);}},deadline,profiles);};
  const launch=options.launchPersistentContext??chromium.launchPersistentContext.bind(chromium);
  const openSource=async(lease:SessionLease,provided:Deadline,intent:InstagramReadIntent,uncertain:()=>void,signal?:AbortSignal)=>{
    localNamespace();if(!admitted.has(lease))throw new AppError('invalid_argument','source lease不是私有default factory签发');if(!intent||intent.purpose!=='identity-only'||Object.keys(intent).some(k=>!['purpose','keyword','continuation'].includes(k)))throw new AppError('invalid_argument','source只接受完整私有identity-only意图');validateKeywordInput(intent.keyword);if(intent.continuation!==undefined)validateKeywordLocator(intent.continuation,intent.keyword);assertSessionLease(lease,'instagram');const deadline=sessionLeaseDeadline(lease,'instagram')??provided;const owner=new PersistentOwner(lease,deadline,ms,uncertain,witness,intent,signal);owners.push(owner);witness.begin();
    const original=owner.task(async()=>{await assertProfileUsable(root);const profile=await activeProfile(root,async v=>(await inspectAuthenticationMaterial(normalizeAuthenticationMaterial(v),instagramVerifiedInspector)).valid);owner.check();launches++;owner.facts.launchStarted=true;const ctx=await launch(profile,{headless:true,channel:'chrome',offline:true,serviceWorkers:'block',acceptDownloads:false,timeout:deadline.remaining(),args:['--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});owner.attach(ctx);owner.check();if(options.beforeReturn)await options.beforeReturn(ctx,witness.origin);owner.check();await owner.guard();owner.check();const s=new PersistentSession(ctx,owner.browser!,deadline,intent,owner);issued.set(s,owner);return s;});
    try{return await Promise.race([original,owner.cancelled]);}catch(e){try{await owner.finish();}catch{throw new AppError('internal','persistent source启动/闭场未确认');}throw new AppError(e instanceof AppError?e.code:'internal','persistent source未通过本地启动入场门');}
  };
  const driver:InstagramPersistentSourceDriver=Object.freeze({capabilities:Object.freeze({role:'persistent-sdk-source' as const,productionReady:false as const,startup:'local-service-observed-only' as const,child:'unavailable' as const}),withLease,openSource});drivers.add(driver);
  return Object.freeze({driver,origin:witness.origin,
    async prepareProfile(prepare:(context:BrowserContext)=>Promise<void>,deadline:Deadline){localNamespace();witness.phase='prepare';await withLease(async lease=>{const owner=new PersistentOwner(lease,deadline,ms,()=>{},witness,{purpose:'identity-only',keyword:'fixture preparation'});owners.push(owner);try{await owner.task(async()=>{await assertProfileUsable(root);const profile=await activeProfile(root,async v=>(await inspectAuthenticationMaterial(normalizeAuthenticationMaterial(v),instagramVerifiedInspector)).valid);preparations++;owner.facts.launchStarted=true;const ctx=await launch(profile,{headless:true,channel:'chrome',offline:true,serviceWorkers:'block',timeout:deadline.remaining(),args:['--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});owner.attach(ctx);owner.check();await ctx.route('**/*',r=>owner.handler(()=>r.request().url().startsWith(witness.origin+'/')?r.continue():r.abort()));await ctx.setOffline(false);await prepare(ctx);});}finally{await owner.finish();}},deadline);},
    diagnostics:()=>({sourceLaunches:launches,preparationLaunches:preparations,forwards:witness.forwards.map(x=>({...x})),preGuardHTTP:witness.beforeHTTP,preGuardWS:witness.beforeWS,owners:owners.map(o=>({...o.facts})),capabilities:driver.capabilities}),
    async close(){witness.phase='closed';for(const s of sockets)s.destroy();server.closeAllConnections();await new Promise<void>((yes,no)=>server.close(e=>e?no(e):yes()));},
  });
}
