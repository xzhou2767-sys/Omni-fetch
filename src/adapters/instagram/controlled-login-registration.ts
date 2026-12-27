import { AppError } from '../../core/errors.js';
import type { Deadline } from '../../core/deadline.js';
import type { InstagramReadIntent } from './verified-auth.js';
import { createInstagramManagedComposer, type InstagramOwnedOpener } from './managed-composer.js';
import { isControlledLoginDriver, isControlledLoginSource, type InstagramControlledLoginSourceDriver } from './controlled-login-source.js';
/** A completion notification carries NO identity/material and is not a positive probe. */
export interface InstagramManualCompletion { manualComplete():void }
/** Private, unregistered assembly. Creating it never starts a browser or acquires a root. */
export function createInstagramControlledLoginRegistration(deps:{source:InstagramControlledLoginSourceDriver;open:InstagramOwnedOpener;cleanupMs?:number}){
  if(!deps||Object.keys(deps).some(k=>!['source','open','cleanupMs'].includes(k))||!isControlledLoginDriver(deps.source))throw new AppError('invalid_argument','受控登录装配需要私有source品牌');
  const composer=createInstagramManagedComposer(deps);
  return Object.freeze({managedSearch:composer.managedSearch,capabilities:Object.freeze({productionEnabled:false,source:deps.source.capabilities,totalSdkLimit:2,totalMsLimit:180000,manualWaitIncluded:true}),
    async publishAfterUserReady(ready:'user-ready',intent:InstagramReadIntent,deadline:Deadline,onWaiting:(control:InstagramManualCompletion)=>void,signal?:AbortSignal){
      if(ready!=='user-ready'||typeof onWaiting!=='function')throw new AppError('invalid_argument','仅用户准备好后显式开始；不自动开启人工窗口');
      return deps.source.withLease(async lease=>{
        const tx=composer.begin(lease,deadline,intent,signal);
        try{const source=await tx.openSource();if(!isControlledLoginSource(source))throw new AppError('internal','受控源角色不匹配');
          onWaiting(Object.freeze({manualComplete:()=>source.manualComplete()}));
          const handle=await tx.sealSource(lease,source,intent);await tx.commit(lease,handle,intent);
        }finally{await tx.finish();}
        return {published:true as const,facts:tx.facts};
      },deadline);
    },
  });
}
