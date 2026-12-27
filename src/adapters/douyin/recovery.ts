import {AppError,type RecoveryAction} from '../../core/errors.js';
import {currentAccount} from '../../core/account-context.js';

export function douyinLoginRecoveryFor(account=currentAccount()):RecoveryAction{
  return {type:'manual_login',platform:'douyin',account,tool:'account_login',arguments:{platform:'douyin',...(account==='default'?{}:{account}),action:'start'},requiresHuman:true};
}
export const douyinLoginRecovery:RecoveryAction=douyinLoginRecoveryFor('default');
export async function withDouyinRecovery<T>(task:()=>Promise<T>):Promise<T>{
  try{return await task();}catch(error){
    if(error instanceof AppError&&error.code==='login_required')throw new AppError(error.code,error.message,{hint:'调用 account_login({platform:"douyin",action:"start"}) 打开人工登录窗口，再按 loginRef 查询 status；CLI: login --platform douyin。沿原 OMNI_DATA_DIR 使用同一账号根。',recovery:douyinLoginRecoveryFor()});
    if(error instanceof AppError&&error.code==='risk_control')throw new AppError(error.code,error.message,{hint:'平台要求人工验证；停止当前自动读取，由用户在正常抖音页面处理验证后再显式重试。重新登录不保证解除挑战。'});
    throw error;
  }
}
