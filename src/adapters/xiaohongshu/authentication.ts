import {loginDeadline,loginSignal} from '../../core/login-control.js';
import type { BrowserContext, Cookie } from 'playwright';
import { authenticationStatesEqual, normalizeAuthenticationMaterial, type AuthenticationBindingInspector, type AuthenticationStrategy } from '../../core/authentication.js';
import { AppError } from '../../core/errors.js';
import { Deadline } from '../../core/deadline.js';
import { classifyXhsFinalUrl } from './acquire.js';
import { closeXhsPage, trackXhsOperation } from './owned.js';
import {hashPrincipal} from '../../core/principal-digest.js';
const principals=new WeakMap<object,string>();
export function observedXhsPrincipal(session:object):string|null{return principals.get(session)??null;}

/** 2026-11-06 restricted isolated-restoration experiment: these six .xiaohongshu.com
 * Cookies restored guest:false /v2/user/me and two real search batches. Exact selected
 * material remained unchanged. Visitor/risk cookies were rebuilt, not exported. */
const names = ['a1', 'webId', 'web_session', 'id_token', 'x-rednote-datactry', 'x-rednote-holderctry'];
const required = ['a1', 'webId', 'web_session'];
const keys = ['name', 'value', 'domain', 'path', 'expires', 'httpOnly', 'secure', 'sameSite', 'partitionKey'];
export interface XhsAuthenticationSession { context: Pick<BrowserContext, 'storageState' | 'setStorageState'>; pendingAuthentication?: Set<Promise<unknown>>; authenticationUncertain?: boolean }
interface TrackedAuthenticationSession {pendingAuthentication?: Set<Promise<unknown>>; authenticationUncertain?: boolean}
function observeAuthentication<T>(session:TrackedAuthenticationSession,promise:Promise<T>):Promise<T>{
 const pending=session.pendingAuthentication??(session.pendingAuthentication=new Set());return trackXhsOperation(pending,promise);
}
async function boundedAuthentication<T>(session:TrackedAuthenticationSession,task:(check:()=>void)=>Promise<T>,timeoutMs=30_000):Promise<T>{
 if(session.authenticationUncertain)throw new AppError('internal','认证资源状态尚未确认');
 const deadline=new Deadline(timeoutMs);let expired=false,timer:ReturnType<typeof setTimeout>|undefined;const check=()=>{try{if(expired)throw new Error('expired');deadline.remaining();}catch{expired=true;session.authenticationUncertain=true;throw new AppError('internal','认证材料操作结束未确认');}};
 const operation=observeAuthentication(session,Promise.resolve().then(()=>{check();return task(check);}));
 try{const value=await Promise.race([operation,new Promise<never>((_,reject)=>{timer=setTimeout(()=>{expired=true;session.authenticationUncertain=true;reject(new AppError('internal','认证材料操作结束未确认'));},timeoutMs);})]);check();return value;}finally{if(timer)clearTimeout(timer);}
}
export function selectedXhsState(raw: unknown): {cookies: Cookie[]; origins: []} {
  const state = normalizeAuthenticationMaterial(raw).state;
  const cookies = (state.cookies as unknown as Cookie[]).filter(c => c && names.includes(c.name) && c.domain === '.xiaohongshu.com')
    .map(c => Object.fromEntries(keys.filter(k => (c as unknown as Record<string, unknown>)[k] !== undefined).map(k => [k, (c as unknown as Record<string, unknown>)[k]])) as unknown as Cookie)
    .sort((a,b) => a.name.localeCompare(b.name));
  return {cookies, origins: []};
}
export const xhsAuthenticationInspector: AuthenticationBindingInspector = {
  bindingDomain: 'xiaohongshu.cookies.v1',
  inspect(material) {
    const state = normalizeAuthenticationMaterial(material.state).state;
    if (Object.keys(state).some(k => !['cookies','origins'].includes(k)) || (state.origins as unknown[]).length !== 0) return {valid:false,bindingMaterial:null};
    const cookies = state.cookies as unknown as Cookie[];
    if (cookies.length < required.length || cookies.length > names.length) return {valid:false,bindingMaterial:null};
    const seen = new Set<string>();
    for (const c of cookies) {
      if (!c || !names.includes(c.name) || seen.has(c.name) || c.domain !== '.xiaohongshu.com' || c.path !== '/' || typeof c.value !== 'string' || !c.value.trim() ||
        typeof c.expires !== 'number' || !Number.isFinite(c.expires) || (c.expires !== -1 && c.expires*1000 <= Date.now()) ||
        typeof c.httpOnly !== 'boolean' || typeof c.secure !== 'boolean' || !['Strict','Lax','None'].includes(c.sameSite) ||
        c.partitionKey !== undefined || Object.keys(c).some(k => !keys.includes(k))) return {valid:false,bindingMaterial:null};
      seen.add(c.name);
    }
    if (required.some(n => !seen.has(n))) return {valid:false,bindingMaterial:null};
    return {valid:true,bindingMaterial: cookies.map(c => ({name:c.name,value:c.value,domain:c.domain,path:c.path})).sort((a,b) => a.name.localeCompare(b.name))};
  },
};
const safe = async <T>(task:()=>Promise<T>):Promise<T> => {try{return await task();}catch{throw new AppError('internal','小红书认证材料操作失败');}};
export function createXhsAuthenticationStrategy<S extends XhsAuthenticationSession>(dependencies: {
  openVerification():Promise<S>; closeVerification(session:S):Promise<void>; probe(session:S):Promise<boolean>; probePrincipal?(session:S):Promise<string|null>; stateOperationTimeoutMs?:number;
}): AuthenticationStrategy<S> {
  if(dependencies.stateOperationTimeoutMs!==undefined&&(!Number.isFinite(dependencies.stateOperationTimeoutMs)||dependencies.stateOperationTimeoutMs<=0||dependencies.stateOperationTimeoutMs>30_000))throw new AppError('invalid_argument','认证材料预算无效');
  return {
    inspector:xhsAuthenticationInspector,
    probePrincipal:dependencies.probePrincipal??(async session=>observedXhsPrincipal(session)??(await dependencies.probe(session)?observedXhsPrincipal(session):null)),
    capture: session => safe(()=>boundedAuthentication(session,async()=>selectedXhsState(await session.context.storageState({indexedDB:true})),dependencies.stateOperationTimeoutMs)),
    restore: (session,material)=>safe(()=>boundedAuthentication(session,async check=>{
      const normalized=normalizeAuthenticationMaterial(material.state);
      if (!(await xhsAuthenticationInspector.inspect(normalized)).valid) throw new Error('invalid material');
      const state=selectedXhsState(normalized.state);
      check();await session.context.setStorageState(state);check();
      if(!authenticationStatesEqual(state,await session.context.storageState({indexedDB:true})))throw new Error('restore mismatch');
    },dependencies.stateOperationTimeoutMs)),
    openVerification:()=>safe(dependencies.openVerification),closeVerification:s=>safe(()=>dependencies.closeVerification(s)),
    probe:async session=>{
      try {const result=await dependencies.probe(session);if(typeof result!=='boolean')throw new Error('invalid result');return result;}
      catch(error){
        if(error instanceof AppError && ['network_error','rate_limited','risk_control','timeout'].includes(error.code))throw new AppError(error.code,'小红书认证平台探测失败',{retryAfterMs:typeof error.retryAfterMs==='number'&&Number.isFinite(error.retryAfterMs)&&error.retryAfterMs>=0?error.retryAfterMs:undefined});
        throw new AppError('internal','小红书认证平台证据无法安全确认');
      }
    },
  };
}

/** Platform proof, not Cookie presence. All stages share 30s (plus finite cleanup).
 * Unsettled operations stay attached to the owned session until its F03 finalizer
 * closes the Browser/context AND drains them. A timeout is never a negative login. */
export interface XhsProbeOptions {timeoutMs?:number;cleanupMs?:number;signal?:AbortSignal}
export async function probeXhsLogin(session: {context: Pick<BrowserContext,'newPage'>} & TrackedAuthenticationSession, options:XhsProbeOptions={}):Promise<boolean>{
  options={...options,signal:options.signal??loginSignal()};
  const timeoutMs=Math.min(options.timeoutMs??30_000,loginDeadline()?.remaining()??30_000),cleanupMs=options.cleanupMs??1000;
  if(!Number.isFinite(timeoutMs)||timeoutMs<=0||timeoutMs>30_000||!Number.isFinite(cleanupMs)||cleanupMs<=0||cleanupMs>10_000)throw new AppError('invalid_argument','认证探测预算无效');
  if(session.authenticationUncertain)throw new AppError('internal','认证资源尚未确认结束');
  if(options.signal?.aborted)throw new AppError('timeout','认证探测已取消');
  const deadline=new Deadline(timeoutMs),pending=new Set<Promise<unknown>>();let page:Awaited<ReturnType<BrowserContext['newPage']>>|undefined;
  let closing:Promise<void>|undefined,stopping=false,timer:ReturnType<typeof setTimeout>|undefined,rejectStop!:(e:AppError)=>void;
  const stopped=new Promise<never>((_,reject)=>{rejectStop=reject;});void stopped.catch(()=>{});
  const observe=<T>(p:Promise<T>):Promise<T>=>{const tracked=observeAuthentication(session,p);pending.add(tracked);void tracked.then(()=>pending.delete(tracked),()=>pending.delete(tracked));return tracked;};
  const closePage=():Promise<void>=>{if(!page)return Promise.resolve();if(!closing)closing=observe(closeXhsPage(page,session.pendingAuthentication));return closing;};
  const stop=()=>{if(!stopping){stopping=true;rejectStop(new AppError('timeout','小红书认证探测超时或已取消'));}void closePage().catch(()=>{});};
  const check=()=>{if(stopping||options.signal?.aborted)throw new AppError('timeout','小红书认证探测超时或已取消');return deadline.remaining();};
  const stage=async<T>(factory:()=>Promise<T>):Promise<T>=>{check();const operation=observe(Promise.resolve().then(()=>{check();return factory();}));return Promise.race([operation,stopped]);};
  const bounded=async<T>(p:Promise<T>,ms:number):Promise<T>=>{let t:ReturnType<typeof setTimeout>|undefined;try{return await Promise.race([p,new Promise<never>((_,reject)=>{t=setTimeout(()=>reject(new AppError('internal','认证探测清理未确认')),ms);})]);}finally{if(t)clearTimeout(t);}};
  options.signal?.addEventListener('abort',stop,{once:true});
  try{
    timer=setTimeout(stop,check());
    const opening=observe(Promise.resolve().then(()=>{check();return session.context.newPage();}));
    void opening.then(value=>{page=value;if(stopping)void closePage().catch(()=>{});},()=>{});
    page=await stage(()=>opening);
    await stage(()=>page!.route('**/*',route=>observe(Promise.resolve().then(async()=>{
      const request=route.request(),url=new URL(request.url());
      const metadata=url.hostname==='edith.xiaohongshu.com'&&((request.method()==='GET'&&['/api/sns/web/v2/user/me','/api/sns/web/v1/system/config','/api/sns/web/global/config'].includes(url.pathname))||(request.method()==='POST'&&url.pathname==='/api/sns/web/v1/config'&&!request.postData()));
      const document=request.method()==='GET'&&request.resourceType()==='document'&&url.origin==='https://www.xiaohongshu.com'&&['/explore','/explore/','/404','/website-login/error'].includes(url.pathname);
      const asset=request.method()==='GET'&&['script','stylesheet','font'].includes(request.resourceType())&&/(?:^|\.)xhscdn\.com$/.test(url.hostname);
      if(!stopping&&!options.signal?.aborted&&url.protocol==='https:'&&!url.username&&!url.password&&!url.port&&(metadata||document||asset))await route.continue();else await route.abort();
    }))));
    const response=observe(Promise.resolve().then(()=>{check();return page!.waitForResponse(r=>r.url()==='https://edith.xiaohongshu.com/api/sns/web/v2/user/me'&&r.request().method()==='GET',{timeout:check()});}));
    await stage(()=>page!.goto('https://www.xiaohongshu.com/explore',{waitUntil:'domcontentloaded',timeout:check()}));
    const failure=classifyXhsFinalUrl(page.url());if(failure)throw new AppError(failure.code,'小红书认证页面被平台拦截');
    const received=await stage(()=>response);if(received.status()===429)throw new AppError('rate_limited','小红书认证探测限流');
    if(received.status()!==200)throw new AppError('network_error','小红书认证探测HTTP失败');
    const body=await stage(()=>received.json()) as {success?:boolean;code?:number;data?:{guest?:boolean;user_id?:string}};
    check();let loggedIn:boolean;
    if(body.success===true&&body.code===0&&body.data?.guest===true)loggedIn=false;
    else if(body.success===true&&body.code===0&&body.data?.guest===false&&typeof body.data.user_id==='string'&&/^[0-9a-f]{24}$/.test(body.data.user_id))loggedIn=true;
    else throw new AppError('parse_failed','小红书认证证据未知，不推断注销');
    principals.delete(session);if(loggedIn)principals.set(session,hashPrincipal('xiaohongshu','xiaohongshu.user-me.v1',body.data!.user_id!));
    await stage(closePage);check();return loggedIn;
  }catch(error){if(error instanceof AppError)throw error;throw new AppError(error instanceof Error&&/timeout/i.test(error.name)?'timeout':'network_error','小红书认证探测未完成');}
  finally{
    stopping=true;if(timer)clearTimeout(timer);options.signal?.removeEventListener('abort',stop);
    const cleanup=new Deadline(cleanupMs);
    try{
      await bounded(closePage(),cleanup.remaining());
      while(pending.size)await bounded(Promise.allSettled([...pending]),cleanup.remaining());
    }catch{session.authenticationUncertain=true;throw new AppError('internal','认证探测页面或实际操作结束未确认；须由F03关闭并排空所属会话');}
  }
}
