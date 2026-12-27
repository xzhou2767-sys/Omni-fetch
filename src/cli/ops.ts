import {opsIdentity,opsBudget,currentOpsTask} from '../core/ops-audit.js';
import {parseArgs} from 'node:util';
import {diagnostics} from '../core/ops-diagnostics.js';
import {cleanup} from '../core/ops-cleanup.js';
import {dispatchOperation} from '../core/admission.js';
import {Deadline} from '../core/deadline.js';
import {AppError} from '../core/errors.js';
import {withAccountContext} from '../core/account-context.js';
import {platformRuntimeFor} from '../adapters/index.js';
import {closeAll} from '../core/session.js';
export async function runOpsCLI(command:string,args:string[]):Promise<void>{
 opsIdentity('local');const task=currentOpsTask();if(task)task.platform='local';
 const {values,positionals}=parseArgs({args,strict:true,allowPositionals:true,options:{platform:{type:'string'},account:{type:'string'},'expected-data-dir':{type:'string'},online:{type:'boolean'},target:{type:'string'},identity:{type:'string'},timeout:{type:'string'},'probe-keyword':{type:'string'},'dry-run':{type:'boolean'},now:{type:'string'},'audit-retention-ms':{type:'string'}}});
 if(positionals.length)throw new AppError('invalid_argument','运维命令不接受额外位置参数');
 if(command==='cleanup'){
  if(values.online||values.platform||values.account||values.identity||values.target||values.timeout||values['probe-keyword']||values['expected-data-dir'])throw new AppError('invalid_argument','cleanup 仅接受 dry-run、now 与保留策略');
  const result=await cleanup({dryRun:values['dry-run'],...values.now?{nowMs:Number(values.now)}:{},...values['audit-retention-ms']?{auditRetentionMs:Number(values['audit-retention-ms'])}:{}});process.stdout.write(JSON.stringify(result)+'\n');return;
 }
 if(values['dry-run']||values.now||values['audit-retention-ms'])throw new AppError('invalid_argument','diagnostics 不接受清理参数');
 const result=await diagnostics({platform:values.platform,account:values.account,expectedDataDir:values['expected-data-dir']});
 if(!values.online){if(values.identity||values.target||values.timeout||values['probe-keyword'])throw new AppError('invalid_argument','在线探测需要显式 --online');process.stdout.write(JSON.stringify(result)+'\n');return;}
 if(!values.platform||values.target!=='account'||values.identity!=='managed'||!values.timeout||!/^\d+$/.test(values.timeout)||Number(values.timeout)<1||Number(values.timeout)>180000)throw new AppError('invalid_argument','在线探测需要 platform、target account、identity managed 与 1..180000 毫秒预算');
 if(['youtube','zhihu'].includes(values.platform))throw new AppError('unsupported','本平台不提供受管在线账号探测');
 opsIdentity('managed');opsBudget(Number(values.timeout));const deadline=new Deadline(Number(values.timeout)),controller=new AbortController(),cancel=()=>controller.abort();process.on('SIGINT',cancel);process.on('SIGTERM',cancel);
 try{const probe=await withAccountContext(values.account??'default',()=>dispatchOperation(values.platform!,'login_status',deadline,controller.signal,()=>platformRuntimeFor(values.platform!).loginStatus({timeoutMs:deadline.remaining(),signal:controller.signal,...values['probe-keyword']?{probeKeyword:values['probe-keyword']}:{}})));await closeAll();process.stdout.write(JSON.stringify({...result,networkRequests:null,browsersStarted:null,mode:'explicit-online',online:{target:'account',identity:'managed',evidence:'explicit-current-probe',probe}})+'\n');}
 finally{process.removeListener('SIGINT',cancel);process.removeListener('SIGTERM',cancel);await closeAll();}
}
