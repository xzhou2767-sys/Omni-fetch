/** Private ownership primitives. Only actual SDK operations go in these sets;
 * races/event waiters are not proof that the underlying operation has ended. */
import type {Page} from 'playwright';import {AppError} from '../../core/errors.js';
export type XhsOwnedOperations=Set<Promise<unknown>>;
/** Trusted platform classification, not a public caller declaration or message match. */
export interface XhsBusinessObservation {kind:'classified_failure';code:AppError['code'];source:'native_page'|'note_page'|'registered_reader'|'owned_session'}
export type XhsBusinessObserver=(observation:XhsBusinessObservation)=>void;
export function trackXhsOperation<T>(owner:XhsOwnedOperations|undefined,operation:Promise<T>):Promise<T>{
 owner?.add(operation);void operation.then(()=>owner?.delete(operation),()=>owner?.delete(operation));return operation;
}
export function observeXhsOperation<T>(owner:XhsOwnedOperations|undefined,factory:()=>Promise<T>):Promise<T>{
 return trackXhsOperation(owner,Promise.resolve().then(factory));
}
const pageClosings=new WeakMap<object,Promise<void>>();
/** isClosed is only a state flag, not settlement of an earlier close API. */
export function closeXhsPage(page:Pick<Page,'close'>,owner?:XhsOwnedOperations):Promise<void>{
 let operation=pageClosings.get(page);if(!operation){operation=Promise.resolve().then(()=>page.close());pageClosings.set(page,operation);}
 return trackXhsOperation(owner,operation);
}
export async function waitXhsPageClose(page:Pick<Page,'close'>,owner:XhsOwnedOperations,cleanupMs=1000):Promise<void>{
 const actual=closeXhsPage(page,owner);let timer:ReturnType<typeof setTimeout>|undefined;
 try{await Promise.race([actual,new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(new AppError('internal','原页面关闭API尚未结束，须由所属会话最终关闭并排空')),cleanupMs);})]);}
 finally{if(timer)clearTimeout(timer);}
}
