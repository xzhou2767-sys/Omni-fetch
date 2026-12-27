import {restoreStrategyWorkingSession,commitSamePrincipalRefresh} from '../../core/session.js';
import type { AdapterPage, AdapterSearchOptions } from '../contract.js';
import type { SearchV2 } from '../../core/contract-v2.js';
import { AppError } from '../../core/errors.js';
import { keywordParseFailed, managedSearchFailure, type InstagramSearchStage } from './search-diagnostics.js';
import { Deadline } from '../../core/deadline.js';
import { presets } from '../../core/config.js';
import { assertSessionLease, sessionLeaseDeadline, retainSessionLeaseRoot, restoreStrategySessionWithProof, strategySessionBinding, revokeStrategyAccount, leaseOperation, type SessionLease } from '../../core/session.js';
import { authenticationMaterialProof, readAuthenticationMaterial, type AuthenticationStrategy } from '../../core/authentication.js';
import { validateKeywordInput } from './keyword.js';
import { validateKeywordLocator } from './keyword-reader.js';
import { InstagramAuthSession, type InstagramReadIntent } from './verified-auth.js';
import { isObservedInstagramLoginRequired } from './login-observation.js';
export interface InstagramVerifiedSearchDependencies {
  strategy: AuthenticationStrategy<InstagramAuthSession>;
  workingOpen?:InstagramVerifiedSearchDependencies['open'];
  /** Trusted F03 caller supplies a genuinely fresh empty owned SDK, never profile fallback. */
  open(lease:SessionLease,deadline:Deadline,intent:InstagramReadIntent,onUncertain:()=>void):Promise<InstagramAuthSession>;
  restore?:typeof restoreStrategySessionWithProof;
  binding?:typeof strategySessionBinding;
  invalidate?:typeof revokeStrategyAccount;
  cleanupMs?:number;
}
/** Pure input checks also apply while native managed reads are suspended. */
export function validateInstagramSearchOptions(options:AdapterSearchOptions):void {
  if(!options||typeof options!=='object'||Array.isArray(options))throw new AppError('invalid_argument','Instagram 搜索参数无效');
  validateKeywordInput(options.keyword,options.filters);
  if(options.timeoutMs!==undefined&&(!Number.isFinite(options.timeoutMs)||options.timeoutMs<=0))throw new AppError('invalid_argument','Instagram timeout必须为有限正数');
  if(options.preset!==undefined&&!Object.hasOwn(presets.timeoutMs,options.preset))throw new AppError('invalid_argument','Instagram preset无效');
  if(options.limit!==undefined&&(!Number.isSafeInteger(options.limit)||options.limit<1||options.limit>1000))throw new AppError('invalid_argument','Instagram limit必须为1..1000的整数');
  if(options.paginationMode!=='cursor'||options.page!==undefined)throw new AppError('unsupported','Instagram keyword只接受显式cursor单批');
  if(options.cursor!==undefined)validateKeywordLocator(options.cursor,options.keyword);
  if(options.signal?.aborted)throw new AppError('timeout','Instagram 当前搜索已取消');
}
/** Explicit authenticated path only. No registration, generation publication,
 * identity auto-selection or anonymous behavior changes occur in this module. */
export function createInstagramVerifiedSearch(deps:InstagramVerifiedSearchDependencies){
 return async(options:AdapterSearchOptions,lease:SessionLease,provided?:Deadline):Promise<AdapterPage<SearchV2>>=>{
  validateInstagramSearchOptions(options);
  assertSessionLease(lease,'instagram');
  const deadline=sessionLeaseDeadline(lease,'instagram')??provided??new Deadline(options.timeoutMs??presets.timeoutMs[options.preset??'balanced']);
  deadline.remaining();if(options.signal?.aborted)throw new AppError('timeout','Instagram 当前搜索已取消');
  const restore=deps.restore??restoreStrategySessionWithProof,binding=deps.binding??strategySessionBinding,invalidate=deps.invalidate??revokeStrategyAccount;
  return leaseOperation(lease,'instagram',async()=>{
   let phase: InstagramSearchStage = 'binding';
   let session:InstagramAuthSession|undefined,operation:Promise<AdapterPage<SearchV2>>|undefined,closing:Promise<void>|undefined,completed:AdapterPage<SearchV2>|undefined,observedRateLimit:AppError|undefined;
   let timer:NodeJS.Timeout|undefined,cleanupTimer:NodeJS.Timeout|undefined,interrupted=false;
   const check=()=>{if(interrupted||options.signal?.aborted)throw new AppError('timeout','Instagram 当前搜索已取消或超时');return deadline.remaining();};
   const uncertain=()=>retainSessionLeaseRoot(lease,'instagram');
   const close=()=>session?(closing??=session.close()):Promise.resolve();
   let cancel!:(e:AppError)=>void;const cancelled=new Promise<never>((_,reject)=>{cancel=e=>{interrupted=true;void close().catch(()=>{});reject(e);};});
   const abort=()=>cancel(new AppError('timeout','Instagram 当前搜索已取消'));
   try{
    timer=setTimeout(()=>cancel(new AppError('timeout','Instagram 当前搜索预算已耗尽')),check());options.signal?.addEventListener('abort',abort,{once:true});
    operation=(async()=>{
     const before=await binding(lease,'instagram',deps.strategy);check();
     const intent:InstagramReadIntent={purpose:'search',keyword:options.keyword,...(options.cursor===undefined?{}:{continuation:options.cursor as any})};
     phase='fresh-open';session=await (deps.workingOpen??deps.open)(lease,deadline,intent,uncertain);check();
     phase='restore';if(deps.workingOpen)await restoreStrategyWorkingSession(lease,'instagram',{...deps.strategy,openVerification:()=>deps.open(lease,deadline,intent,uncertain)},session,m=>{session!.expectedSubject=m.state.subject as string;});
     const expected=deps.workingOpen?authenticationMaterialProof(await readAuthenticationMaterial(()=>deps.strategy.capture(session!))):await restore(lease,'instagram',deps.strategy,session);check();let invalidated=false;
     const distrust=async()=>{if(invalidated)return;invalidated=true;try{await invalidate(lease,'instagram',deps.strategy);}catch{uncertain();throw new AppError('internal','Instagram 本地绑定失效持久化未确认');}};
     const subjectChanged=()=>Boolean(session!.expectedSubject&&session!.observedSubject&&session!.expectedSubject!==session!.observedSubject);
     try{
      phase='pre-capture';
       if(authenticationMaterialProof(await readAuthenticationMaterial(()=>deps.strategy.capture(session!)))!==expected){await distrust();throw new AppError('login_required','Instagram 恢复材料与已验证代次不一致');}
      check(); // A cancelled capture must not start a new native read on a closing SDK.
      phase='native-read';const native=session.read(intent); // Identity consumes this SAME target q/cursor p.
      const valid=await deps.strategy.probe(session);
      // Cancellation cannot erase a trusted subject mismatch already observed
      // in the same native response. This safety write uses the original lease.
      if(subjectChanged()){if(!deps.workingOpen)await distrust();throw new AppError('login_required','Instagram 可信当前主体与受管绑定不一致');}
      check();
      if(valid!==true){
       throw keywordParseFailed('identity-unproven','Instagram 当前批次身份未能证明，状态未知');
      }
      const result=await native;check();phase='post-capture';
      const mapped:AdapterPage<SearchV2>={contractVersion:2,operation:'search',keyword:options.keyword,positions:result.batch.positions,source:{...result.batch.source,limitations:[...(result.batch.source.limitations??[]),'身份验证与本次完整q/cursor共用单一原生响应，未另抓首批']},hasMore:result.batch.native.hasNextPage===false?false:result.next?true:null,...(result.next?{nextCursor:result.next as any}:{}),raw:result.batch.raw};
      if(deps.workingOpen)await commitSamePrincipalRefresh(lease,'instagram',{...deps.strategy,openVerification:()=>deps.open(lease,deadline,intent,uncertain)},session);
      if(!deps.workingOpen&&(authenticationMaterialProof(await readAuthenticationMaterial(()=>deps.strategy.capture(session!)))!==expected||await binding(lease,'instagram',deps.strategy,session)!==before)){await distrust();throw new AppError('login_required','Instagram 当前取批期间材料或主体改变');}

      return mapped;
     }catch(error){
      if(!deps.workingOpen&&!invalidated&&isObservedInstagramLoginRequired(error))await distrust();
      // Cleanup failure must not erase trusted evidence already observed. Capture
      // failure is unknown, not proof of changed credentials or platform logout.
      if(!deps.workingOpen&&!invalidated&&subjectChanged())await distrust();
      if(!deps.workingOpen&&!invalidated&&!interrupted){let proof:string|undefined;try{proof=authenticationMaterialProof(await readAuthenticationMaterial(()=>deps.strategy.capture(session!)));}catch{}if(proof!==undefined&&proof!==expected)await distrust();}
      throw error;
     }
    })();
    completed=await Promise.race([operation,cancelled]);
   }catch(error){throw managedSearchFailure(error,phase);}
   finally{
    if(timer)clearTimeout(timer);options.signal?.removeEventListener('abort',abort);const wasInterrupted=interrupted||options.signal?.aborted;interrupted=true;
    const settled=operation?operation.then(()=>{},error=>{if(error instanceof AppError&&error.code==='rate_limited')observedRateLimit=error;}):Promise.resolve();
    try{const drain=(async()=>{
     // Even a rejected SDK close must not skip the ORIGINAL operation (including
     // a safety revocation already in flight). A late open is closed once it ends.
     let failed=false;const observeClose=async()=>{try{await close();}catch{failed=true;}};
     await Promise.all([observeClose(),settled]);await observeClose();if(failed)throw Error('sdk-close-unconfirmed');
    })();await Promise.race([drain,new Promise<never>((_,reject)=>{cleanupTimer=setTimeout(()=>reject(Error('owner-unconfirmed')),deps.cleanupMs??5000);})]);}
    catch{uncertain();throw managedSearchFailure(new AppError('internal','Instagram 原SDK/恢复/业务任务未确认结束，保留根锁'),'cleanup');}
    finally{if(cleanupTimer)clearTimeout(cleanupTimer);}
    if(wasInterrupted&&observedRateLimit)throw managedSearchFailure(observedRateLimit,phase);
   }
   try{if(options.signal?.aborted)throw new AppError('timeout','Instagram 当前搜索已取消');deadline.remaining();}
   catch(error){throw managedSearchFailure(error,'cleanup');}
   return completed!;
  });
 };
}
