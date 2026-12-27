import {hashPrincipal} from '../../core/principal-digest.js';
import type { Browser, BrowserContext } from 'playwright';
import type { Deadline } from '../../core/deadline.js';
import { AppError } from '../../core/errors.js';
import { authenticationStatesEqual, normalizeAuthenticationMaterial, type AuthenticationBindingInspector, type AuthenticationStrategy } from '../../core/authentication.js';
import { withInstagramPage } from './browser.js';
import { readKeywordPage, keywordSubject, validateKeywordLocator, type KeywordRead, type KeywordLocator } from './keyword-reader.js';
import { validateKeywordInput } from './keyword.js';
import { instagramCandidateInspector, selectInstagramCandidateCookies, type InstagramCandidateState } from './auth-candidate.js';

export interface InstagramVerifiedState extends InstagramCandidateState { subject: string }
export interface InstagramReadIntent { purpose: 'search' | 'identity-only'; keyword: string; continuation?: KeywordLocator }
export type InstagramSessionReader = (session: InstagramAuthSession, intent: Readonly<InstagramReadIntent>) => Promise<KeywordRead>;
function intentKey(intent: InstagramReadIntent): string {
  if(!intent||typeof intent!=='object'||Array.isArray(intent)||Object.keys(intent).some(k=>!['purpose','keyword','continuation'].includes(k)))throw new AppError('invalid_argument','Instagram 读取意图只接受明确purpose/完整query/原生定位');
  validateKeywordInput(intent.keyword);if(!['search','identity-only'].includes(intent.purpose))throw new AppError('invalid_argument','Instagram 未声明该读取用途');
  if(intent.continuation!==undefined)validateKeywordLocator(intent.continuation,intent.keyword);
  const c=intent.continuation;return JSON.stringify([intent.purpose,intent.keyword,c?[c.v,c.kind,c.keyword,c.after,c.searchSession,c.serpSession]:null]);
}
/** Claim each promise before entering SDK/reader code, which may synchronously reenter cancellation. */
function startOwned<T>(claim:(promise:Promise<T>)=>void,run:()=>Promise<T>):Promise<T>{
  let resolve!:(value:T|PromiseLike<T>)=>void,reject!:(reason:unknown)=>void;
  const promise=new Promise<T>((yes,no)=>{resolve=yes;reject=no;});claim(promise);
  try{resolve(run());}catch(error){reject(error);}return promise;
}
/** Actual SDK handles stay private. One immutable complete intent owns one native
 * read p; identity and content consume that SAME result, regardless of call order. */
export class InstagramAuthSession {
  expectedSubject?: string;
  observedSubject?: string;
  uncertainTask = false;
  readonly intent: Readonly<InstagramReadIntent>;
  private readonly key: string;
  private result?: Promise<KeywordRead>;
  private resultSettled?: Promise<void>;
  private sdkClosing?: Promise<void>;
  private closing?: Promise<void>;
  private readonly routeDrainers = new Set<() => Promise<void>>();
  ownRouteDrain(drain: () => Promise<void>): void { this.routeDrainers.add(drain); }
  constructor(readonly context: BrowserContext, readonly browser: Browser | undefined, readonly deadline: Deadline, readonly onUncertain: () => void, intent: InstagramReadIntent, private readonly reader: InstagramSessionReader = defaultRead, private readonly graceMs = 5000) {
    this.key=intentKey(intent);this.intent=Object.freeze({...intent,...(intent.continuation?{continuation:Object.freeze({...intent.continuation})}:{})});
  }
  read(intent: InstagramReadIntent = this.intent): Promise<KeywordRead> {
    let key: string; try { key=intentKey(intent); } catch(error) { return Promise.reject(error); }
    if(key!==this.key)return Promise.reject(new AppError('invalid_argument','Instagram 同一SDK会话不改写当前完整q/cursor/身份用途'));
    if(this.result)return this.result; // Closing cannot replace an already-owned native read.
    if(this.closing||this.sdkClosing)return Promise.reject(new AppError('internal','Instagram SDK会话正在关闭'));
    return startOwned<KeywordRead>(promise=>{
      this.result=promise;
      // Observation is not completion: close must still await this original task.
      this.resultSettled=promise.then(()=>{},()=>{});
    },()=>this.reader(this,this.intent));
  }
  /** Abort closes the actual SDK only. It must not wait on its own read p. */
  abortSdk(): Promise<void> {
    if(!this.sdkClosing)startOwned<void>(promise=>{this.sdkClosing=promise;},async()=>{let timer:NodeJS.Timeout|undefined;
      try{const actual=this.browser?this.browser.close():this.context.close();await Promise.race([actual,new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(Error('sdk-close-unconfirmed')),this.graceMs);})]);}
      catch{this.onUncertain();throw new AppError('internal','Instagram 实际SDK关闭未确认');}
      finally{if(timer)clearTimeout(timer);}
    });return this.sdkClosing!;
  }
  close(): Promise<void> {
    if(!this.closing)startOwned<void>(promise=>{this.closing=promise;},async()=>{let timer:NodeJS.Timeout|undefined;
      try{const settled=this.resultSettled??Promise.resolve();const drain=(async()=>{await this.abortSdk();await settled;await Promise.all([...this.routeDrainers].map(run=>run()));})();await Promise.race([drain,new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(Error('task-drain-unconfirmed')),this.graceMs);})]);if(this.uncertainTask)throw Error('unconfirmed-page-task');}
      catch{this.onUncertain();throw new AppError('internal','Instagram 原SDK或任务关闭未确认');}
      finally{if(timer)clearTimeout(timer);}
    });return this.closing!;
  }
}
async function defaultRead(session: InstagramAuthSession,intent:Readonly<InstagramReadIntent>):Promise<KeywordRead>{
  const documentUrl='https://www.instagram.com/explore/search/keyword/?q='+encodeURIComponent(intent.keyword);
  return withInstagramPage(session.deadline,page=>readKeywordPage(page,session.deadline,intent.keyword,intent.continuation),{
    task:{documentUrl,readFamily:'keyword-serp'},borrowedContext:{context:session.context,abortOwner:()=>session.abortSdk(),ownRouteDrain:drain=>session.ownRouteDrain(drain)},onUncertain:()=>{session.uncertainTask=true;session.onUncertain();}
  });
}
export const instagramVerifiedInspector: AuthenticationBindingInspector={bindingDomain:'instagram.cookies-and-subject.v1',inspect(material){
  const state=normalizeAuthenticationMaterial(material.state).state;
  if(Object.keys(state).some(k=>!['cookies','origins','subject'].includes(k))||typeof state.subject!=='string'||!/^[a-f0-9]{64}$/.test(state.subject))return{valid:false,bindingMaterial:null};
  const base=instagramCandidateInspector.inspect(normalizeAuthenticationMaterial({cookies:state.cookies,origins:state.origins}));if(base instanceof Promise)throw Error('unexpected inspector');
  return base.valid?{valid:true,bindingMaterial:{credentials:base.bindingMaterial,subject:state.subject}}:{valid:false,bindingMaterial:null};
}};
/** The caller supplies the F03-owned fresh factory and explicit intent. There is
 * no implicit profile selection, default keyword, login or generation publication. */
export function createVerifiedInstagramStrategy(open:()=>Promise<InstagramAuthSession>):AuthenticationStrategy<InstagramAuthSession>{return{
  inspector:instagramVerifiedInspector,
  probePrincipal:async session=>{const subject=keywordSubject(await session.read());session.observedSubject=subject;return subject?hashPrincipal('instagram','instagram.subject.v1',subject):null;},
  capture:async session=>{try{const state=selectInstagramCandidateCookies(await session.context.cookies('https://www.instagram.com'));const subject=session.observedSubject??session.expectedSubject;if(!subject)throw Error('no evidence');return{...state,subject};}catch{throw new AppError('internal','Instagram 必要认证材料读取未确认');}},
  restore:async(session,material)=>{try{const state=normalizeAuthenticationMaterial(material.state).state;if(!(await instagramVerifiedInspector.inspect(normalizeAuthenticationMaterial(state))).valid)throw Error('invalid');const selected=selectInstagramCandidateCookies(state.cookies as any);await session.context.setStorageState(selected);session.expectedSubject=state.subject as string;if(!authenticationStatesEqual(selected,selectInstagramCandidateCookies(await session.context.cookies('https://www.instagram.com'))))throw Error('replace mismatch');}catch{throw new AppError('internal','Instagram 必要认证材料替换未确认');}},
  openVerification:open,closeVerification:session=>session.close(),
  probe:async session=>{const read=await session.read();const subject=keywordSubject(read);session.observedSubject=subject;return !!subject&&(!session.expectedSubject||subject===session.expectedSubject);},
};}
