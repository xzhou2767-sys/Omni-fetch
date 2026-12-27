import {admissionResource} from './admission.js';
import {chromium, type Browser, type BrowserContext, type BrowserServer} from 'playwright';
import {lstat, open, readdir} from 'node:fs/promises';
import path from 'node:path';
import {AppError} from './errors.js';
import {Deadline} from './deadline.js';
import {ResourceLifecycle,instrumentContext,completeContextClose} from './lifecycle.js';

export interface ManagedBrowser {browser:Browser; context:BrowserContext; close():Promise<void>}
const owners=new WeakMap<BrowserContext,ManagedBrowser>();
export function managedBrowser(context:BrowserContext):ManagedBrowser|undefined{return owners.get(context);}

/** Playwright 1.64.1 BrowserServerLauncherImpl supports _userDataDir and
 * _sharedBrowser. Kept behind this single adapter and exercised with real local
 * Chromium. The work role never supplies freshness evidence to a verifier. */
export async function openManagedBrowser(profile:string|undefined,options:Parameters<typeof chromium.launch>[0]={},contextOptions:Parameters<Browser['newContext']>[0]={},cleanupMs=10000):Promise<ManagedBrowser>{
 let server:BrowserServer|undefined,browser:Browser|undefined,context:BrowserContext|undefined;
 let exit=false,childClose=false,contextClose=false,disconnected=false;
 let childDone:Promise<unknown>|undefined;let closing:Promise<void>|undefined;
 const lifecycle=new ResourceLifecycle();const admission=await admissionResource(lifecycle.facts.resourceId);let closeContext:(()=>Promise<void>)|undefined;
 const close=():Promise<void>=>closing??=(async()=>{
  const deadline=new Deadline(cleanupMs);let timer:NodeJS.Timeout|undefined;
  const original=(async()=>{
   if(!server)throw Error('missing child owner');
   await lifecycle.close({stop:async()=>{await Promise.all((context?.pages?.()??[]).map(p=>p.close()));await context?.request?.dispose?.();},contextClose:async()=>{if(closeContext)await completeContextClose(closeContext,async()=>{await childDone;},()=>exit&&childClose&&contextClose&&disconnected,lifecycle.facts);},processClose:async()=>{await server!.close();await childDone;
    if(browser?.isConnected())await browser.close();
    if(!exit||!childClose||context&&!contextClose||browser&&!disconnected)throw Error('incomplete close evidence');},flush:async()=>{if(profile)await flushProfileDatabases(profile);await admission.closed();}},deadline.remaining());
  })();void original.catch(()=>{});
  try{await Promise.race([original,new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(Error('close unconfirmed')),deadline.remaining());})]);}
  catch{throw new AppError('internal','受管 Profile 的上下文、真实进程退出或 SQLite 落盘未确认；须保留根锁');}
  finally{if(timer)clearTimeout(timer);}
 })();
 try{
  const channel=options?.channel??(process.env.OMNI_PLAYWRIGHT_CHANNEL||undefined);
  const launch={...options,...(channel?{channel}:{}),host:'127.0.0.1',...(profile?{_userDataDir:profile,_sharedBrowser:true,...contextOptions}:{})};
  server=await chromium.launchServer(launch as Parameters<typeof chromium.launchServer>[0]);
  const child=server.process();if(!child||child.exitCode!==null||child.signalCode!==null)throw Error('unowned child');
  childDone=Promise.all([new Promise<void>(resolve=>child.once('exit',()=>{exit=true;resolve();})),new Promise<void>(resolve=>child.once('close',()=>{childClose=true;resolve();}))]);
  lifecycle.facts.pid=child.pid;await admission.pid(child.pid!);
  const endpoint=new URL(server.wsEndpoint());if(endpoint.protocol!=='ws:'||endpoint.hostname!=='127.0.0.1'||!endpoint.port||endpoint.username||endpoint.password||endpoint.search||endpoint.hash)throw Error('nonlocal transport');
  browser=await chromium.connect(endpoint.href,{timeout:options?.timeout});
  browser.once('disconnected',()=>{disconnected=true;});
  if(profile){if(browser.contexts().length!==1)throw Error('persistent context missing');context=browser.contexts()[0]!;}
  else{if(browser.contexts().length)throw Error('not isolated');context=await browser.newContext(contextOptions);}
  context.once('close',()=>{contextClose=true;});
  closeContext=typeof context.close==='function'?context.close.bind(context):undefined;instrumentContext(context,lifecycle);
  const result={browser,context,close};owners.set(context,result);return result;
 }catch(error){if(server)await close();throw error;}
}

/** Non-destructive flush after process exit. Never delete/checkpoint WAL files.
 * Restart read-back tests establish Cookie persistence, separately from fsync. */
export async function flushProfileDatabases(profile:string):Promise<void>{
 for(const lock of ['SingletonLock','SingletonSocket','SingletonCookie']){
  try{await lstat(path.join(profile,lock));throw Error('singleton remains');}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;}
 }
 const visit=async(dir:string,depth:number):Promise<void>=>{
  if(depth>4)return;
  for(const entry of await readdir(dir,{withFileTypes:true})){
   if(entry.isSymbolicLink())throw Error('profile link');
   const file=path.join(dir,entry.name);
   if(entry.isDirectory()){if(['Default','Network','Local Storage','Session Storage','WebStorage'].includes(entry.name))await visit(file,depth+1);continue;}
   if(!entry.isFile()||!/^(Cookies|Web Data|Login Data|.*[.]sqlite)(-wal|-journal)?$/.test(entry.name))continue;
   const h=await open(file,'r+');try{const before=await h.stat();await h.sync();const after=await h.stat();if(before.size!==after.size||before.mtimeMs!==after.mtimeMs)throw Error('database still changing');}finally{await h.close();}
  }
 };await visit(profile,0);
}
