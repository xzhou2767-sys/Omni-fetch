import {parseArgs} from 'node:util';
import {readFile} from 'node:fs/promises';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {InMemoryTransport} from '@modelcontextprotocol/sdk/inMemory.js';
import {createServer} from '../mcp/tools.js';
import {AppError} from '../core/errors.js';
import {closeAll} from '../core/session.js';

/** The CLI uses the same registered schemas/handlers as MCP, in-process only.
 * There is no second replay implementation or implicit browser/login path. */
export async function runHandoffCLI(command:string,args:string[]):Promise<void>{
 let parsed;try{parsed=parseArgs({args,allowPositionals:true,options:{platform:{type:'string'},account:{type:'string'},input:{type:'string'},timeout:{type:'string'},stage:{type:'string'}}});}catch{throw new AppError('invalid_argument','暂停票据命令参数无效');}
 const {values,positionals}=parsed;if(positionals.length!==1||!values.platform)throw new AppError('invalid_argument','需要一个票据ID与显式 --platform');
 const request:Record<string,unknown>={platform:values.platform,...values.account?{account:values.account}:{},ticketId:positionals[0]};
 if(command==='handoff-resume'){
  if(!values.input||!values.timeout||!values.stage||!/^\d+$/.test(values.timeout))throw new AppError('invalid_argument','handoff-resume 需要 --input 原请求JSON文件 --stage human_completed|continue --timeout 毫秒');
  let original:unknown;try{original=JSON.parse(await readFile(values.input,'utf8'));}catch{throw new AppError('invalid_argument','原请求JSON文件无效');}
  Object.assign(request,{request:original,stage:values.stage,timeout_ms:Number(values.timeout)});
 }else if(values.input||values.timeout||values.stage)throw new AppError('invalid_argument','handoff-cancel 不接受请求或预算');
 const [ct,st]=InMemoryTransport.createLinkedPair(),server=createServer(),client=new Client({name:'omni-fetch-cli-handoff',version:'1'});let output:string|undefined;
 try{
  await server.connect(st);await client.connect(ct);
  const result=await client.callTool({name:command.replace('-','_'),arguments:request});
  const text=(result.content as Array<{type:string;text?:string}>).find(x=>x.type==='text')?.text;
  if(!text)throw new AppError('internal','票据入口未返回结果');
  if(result.isError){const error=JSON.parse(text);throw new AppError(error.code??'internal',error.message??'票据控制失败');}
  output=text;
 }finally{try{await client.close();await server.close();}finally{await closeAll();}}
 process.stdout.write(output+'\n');
}
