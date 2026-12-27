import {restoreStrategyWorkingSession,commitSamePrincipalRefresh} from '../../core/session.js';
import {AppError} from '../../core/errors.js';
import {Deadline} from '../../core/deadline.js';
import {browserProfileDir} from '../../core/config.js';
import {recordAccountObservation} from '../../core/accounts.js';
import {authenticationMaterialProof,readAuthenticationMaterial,type AuthenticationMaterial,type AuthenticationStrategy} from '../../core/authentication.js';
import {withSessionLease,sessionLeaseDeadline,restoreStrategySessionWithProof,strategySessionBinding,strategyAccountBindingStatus,revokeStrategyAccount,commitStrategySession,commitOrRecoverStrategySession,type SessionLease} from '../../core/session.js';
import {createDouyinManagedSessions,type DouyinManagedSession,type DouyinManagedSessionDependencies} from './managed-session.js';
import {douyinPortableAuthenticationInspector,createDouyinPortableAuthenticationStrategy,probeDouyinPortableContext} from './portable-auth.js';

export const DOUYIN_LOGIN_HINT='调用 account_login 打开抖音登录窗口，由用户完成登录后查询该任务状态；CLI：npm run cli -- login --platform douyin。CLI/MCP 须使用同一 OMNI_DATA_DIR，可从 capabilities.accountStorage 核对。登录完成后重新发起原请求，不复用旧代次游标。';

/** Saved-only runtime bindings use only the inspector. Opening a browser always
 * requires the operation's actual F03 lease/deadline below. */
export const douyinSavedAuthentication=createDouyinPortableAuthenticationStrategy<DouyinManagedSession>({
 openVerification:async()=>{throw new AppError('unsupported','受管验证需要原始操作租约');},closeVerification:async()=>{throw new AppError('internal','未关联的受管会话');},
});
class DouyinNegativeProbe extends AppError {constructor(){super('login_required','平台未确认受管身份',{hint:DOUYIN_LOGIN_HINT});}}
async function requireSavedAccount(lease:SessionLease){
 const state=await strategyAccountBindingStatus(lease,'douyin',douyinSavedAuthentication);
 if(state.status!=='valid')throw new AppError('login_required',state.status==='revoked'?'抖音本地会话已撤销':'抖音尚无可用的已验证本地会话；这不表示平台已注销',{hint:DOUYIN_LOGIN_HINT});
}
export async function withDouyinManagedSession<T>(lease:SessionLease,deadline:Deadline,signal:AbortSignal|undefined,task:(session:DouyinManagedSession)=>Promise<T>,deps:Partial<DouyinManagedSessionDependencies>={}):Promise<T>{
 const lifecycle=createDouyinManagedSessions(lease,deadline,signal,deps),strategy=lifecycle.strategy;
 await requireSavedAccount(lease);
 const expectedBinding=await strategySessionBinding(lease,'douyin',strategy);
 let session:DouyinManagedSession|undefined,expectedProof:string|undefined,expiryIndependentProof:string|undefined,invalidated=false,taskError:unknown;
 const withoutExpiry=(material:AuthenticationMaterial)=>JSON.stringify({...material.state,cookies:(material.state.cookies as Array<Record<string,unknown>>).map(({expires:_expires,...cookie})=>cookie)});
 const consistent=async()=>{
  if(!session||!expectedProof||invalidated)return;
  const material=await readAuthenticationMaterial(()=>strategy.capture(session!));
  const binding=await strategySessionBinding(lease,'douyin',strategy,session);
  if(binding!==expectedBinding){await revokeStrategyAccount(lease,'douyin',strategy);invalidated=true;throw new AppError('login_required','受管认证身份已改变',{hint:DOUYIN_LOGIN_HINT});}
  if(authenticationMaterialProof(material)!==expectedProof){
   if(deps.interactiveSearch&&expiryIndependentProof===withoutExpiry(material))return;
   // The credential binding is unchanged, but the full captured material is
   // different (for example an expiry refresh). Reject this read and require a
   // fresh verified publication; do not misclassify this as an account switch.
   invalidated=true;throw new AppError('login_required','抖音认证材料的元数据已改变，须重新验证；原保存代次保留',{hint:DOUYIN_LOGIN_HINT});
  }
 };
 try{
  session=await lifecycle.open(deps.interactiveSearch?{interactiveCandidate:true}:{working:true});
  if(!deps.launch&&!deps.interactiveSearch){await restoreStrategyWorkingSession(lease,'douyin',strategy,session);expectedProof=authenticationMaterialProof(await readAuthenticationMaterial(()=>strategy.capture(session!)));}
  else expectedProof=await restoreStrategySessionWithProof(lease,'douyin',strategy,session);
  if(deps.interactiveSearch)expiryIndependentProof=withoutExpiry(await readAuthenticationMaterial(()=>strategy.capture(session!)));
  if(deps.launch||deps.interactiveSearch)await consistent();
  if(!await strategy.probe(session)){await consistent();await revokeStrategyAccount(lease,'douyin',strategy);invalidated=true;throw new DouyinNegativeProbe();}
  if(deps.launch||deps.interactiveSearch)await consistent();
  const value=await lifecycle.run(session,()=>task(session!));
  if(!deps.launch&&!deps.interactiveSearch){await commitSamePrincipalRefresh(lease,'douyin',strategy,session);expectedProof=undefined;}else await consistent();return value;
 }catch(error){if(!deps.launch)expectedProof=undefined;taskError=error instanceof AppError&&error.code==='login_required'&&!error.hint?new AppError(error.code,error.message,{hint:DOUYIN_LOGIN_HINT}):error;throw taskError;}finally{
  try{
   if(session){
    // Check selected credentials even when the business read failed. Closing is
    // mandatory if that check itself rejects; the original browser is retained
    // under its owner until the full cleanup barrier has settled.
    try{if(expectedProof&&!session.owner.isStopped())await consistent();}finally{await lifecycle.close(session);}
   }
  }catch(error){
   // A cleanup/consistency timeout must not hide the private safe hint of the
   // original read failure; the propagated code/message still describe cleanup.
   if(error instanceof AppError&&!error.hint&&taskError instanceof AppError&&taskError.hint)throw new AppError(error.code,error.message,{hint:taskError.hint,cause:taskError});
   throw error;
  }
 }
}

export async function douyinManagedLoginStatus(deadline=new Deadline(75000)){
 return withSessionLease('douyin',async lease=>{
  await requireSavedAccount(lease);
  const before=await strategySessionBinding(lease,'douyin',douyinSavedAuthentication);
  let loggedIn=true;
  try{await withDouyinManagedSession(lease,sessionLeaseDeadline(lease,'douyin')??deadline,undefined,async()=>{});}catch(error){if(error instanceof DouyinNegativeProbe)loggedIn=false;else throw error;}
  if(loggedIn&&await strategySessionBinding(lease,'douyin',douyinSavedAuthentication)!==before)throw new AppError('login_required','受管代次已改变');
  const checkedAt=new Date().toISOString();await recordAccountObservation(browserProfileDir('douyin'),{loggedIn,checkedAt});return {platform:'douyin',loggedIn,checkedAt};
 },deadline,{douyin:browserProfileDir('douyin','default')});
}

/** Internal one-time authorized-slot migration. The caller supplies detached
 * material obtained from the fixed dedicated slot, never a public argument.
 * F03 publishes only after a separate fresh browser has restored exactly,
 * positively probed and closed. No auto-import occurs during content reads. */
export interface DouyinCandidateVerification {signal?:AbortSignal;/** Sensitive in-process proof, never public/persisted. */expectedPrincipal?:string;/** Explicit interactive candidate only. */recoverPending?:boolean}
export async function commitDouyinPortableCandidate(material:AuthenticationMaterial,lease:SessionLease,deadline:Deadline,dependencies:Partial<DouyinManagedSessionDependencies>={},verification:DouyinCandidateVerification={}){
 if(verification.expectedPrincipal!==undefined&&!/^[a-f0-9]{64}$/.test(verification.expectedPrincipal)||verification.recoverPending&&!verification.expectedPrincipal)throw new AppError('invalid_argument','人工登录缺少同主体验证条件');
 if(!(await douyinPortableAuthenticationInspector.inspect(material)).valid)throw new AppError('login_required','专用槽位的最小认证材料无效',{hint:DOUYIN_LOGIN_HINT});
 const fixed=JSON.stringify(material.state),lifecycle=createDouyinManagedSessions(lease,deadline,verification.signal,dependencies),inner=lifecycle.strategy;
 type Candidate={kind:'candidate'}|{kind:'verification';session:DouyinManagedSession};
 const strategy:AuthenticationStrategy<Candidate>={
  inspector:inner.inspector,
  probePrincipal:s=>{if(s.kind!=='verification')throw new AppError('internal','验证会话类型错误');return inner.probePrincipal?.(s.session)??Promise.resolve(null);},
  capture:s=>s.kind==='candidate'?Promise.resolve(JSON.parse(fixed) as unknown):inner.capture(s.session),
  restore:(s,m)=>{if(s.kind!=='verification')throw new AppError('internal','验证会话类型错误');return inner.restore(s.session,m);},
  openVerification:async()=>({kind:'verification',session:await lifecycle.open()}),
  probe:async s=>{
   if(s.kind!=='verification')throw new AppError('internal','验证会话类型错误');
   if(!verification.expectedPrincipal){
    // This adapter knows false means an explicit native guest/cancelled actor.
    // Generic authentication keeps false/unknown verification failures internal.
    if(!await inner.probe(s.session))throw new AppError('login_required','平台未确认抖音受管身份');
    return true;
   }
   const result=await (dependencies.probe??probeDouyinPortableContext)({context:s.session.context,owner:s.session.owner,deadline:s.session.deadline,signal:s.session.signal});
   if(!result.positive||result.principalDigest!==verification.expectedPrincipal)throw new AppError('login_required','恢复后的抖音主体与本次人工登录不一致');
   return true;
  },
  closeVerification:s=>{if(s.kind!=='verification')throw new AppError('internal','验证会话类型错误');return lifecycle.close(s.session);},
 };
 await (verification.recoverPending?commitOrRecoverStrategySession:commitStrategySession)(lease,'douyin',strategy,{kind:'candidate'});
}
