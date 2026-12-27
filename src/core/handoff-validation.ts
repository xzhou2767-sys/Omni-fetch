import {AsyncLocalStorage} from 'node:async_hooks';
const validation=new AsyncLocalStorage<boolean>();
export class HandoffNativeBoundary extends Error {}
export function withHandoffValidation<T>(task:()=>Promise<T>):Promise<T>{return validation.run(true,task);}
export function checkHandoffNativeBoundary():void{if(validation.getStore())throw new HandoffNativeBoundary();}
