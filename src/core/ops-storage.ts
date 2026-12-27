import {lstat,mkdir,readFile,realpath,rename,unlink,writeFile} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import path from 'node:path';
import {acquireProfileLock} from './profile-lock.js';
import {AppError} from './errors.js';
export async function safePath(root:string,relative=''):Promise<string>{
 const absolute=path.resolve(root),target=path.resolve(absolute,relative);
 if(target!==absolute&&!target.startsWith(absolute+path.sep))throw new AppError('internal','运维路径越界');
 let current=path.parse(target).root;
 for(const part of target.slice(current.length).split(path.sep).filter(Boolean)){
  current=path.join(current,part);
  try{const s=await lstat(current);if(s.isSymbolicLink()||(await realpath(current)).toLowerCase()!==current.toLowerCase())throw new AppError('internal','运维路径含联接或符号链接');}
  catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;}
 }
 return target;
}
export async function ensureOps(root:string):Promise<string>{const dir=await safePath(root,'ops');await mkdir(dir,{recursive:true});await safePath(root,'ops');return dir;}
export async function opsLock<T>(root:string,name:string,run:()=>Promise<T>,budget=5000,signal?:AbortSignal):Promise<T>{
 await ensureOps(root);const dir=await safePath(root,path.join('ops','.locks',name));const unlock=await acquireProfileLock(dir,budget,signal);
 try{return await run();}finally{await unlock();}
}
export async function readJson<T>(root:string,relative:string,missing:()=>T):Promise<T>{
 try{const file=await safePath(root,relative);const s=await lstat(file);if(!s.isFile()||s.size>16*1024*1024)throw Error('invalid store');return JSON.parse(await readFile(file,'utf8')) as T;}
 catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT')return missing();throw new AppError('internal','本地运维状态不可读；保留原件，不自动重置',{cause:e});}
}
export async function atomicJson(root:string,relative:string,value:unknown):Promise<void>{
 const file=await safePath(root,relative),temp=file+'.'+randomUUID()+'.tmp';
 try {
  await writeFile(temp,JSON.stringify(value),{flag:'wx',mode:0o600});
  await replaceOpsFile(temp,file,async()=>{await safePath(root,relative);});
 } finally {await unlink(temp).catch(()=>{});}
}

const windowsRenameWaits = [10, 25, 50, 100, 200];
const transientRenameCodes = new Set(['EPERM', 'EACCES', 'EBUSY']);

/** Retry the same atomic replacement for at most 385 ms of Windows backoff. */
export async function replaceOpsFile(temp: string, file: string, beforeRename: () => void | Promise<void>): Promise<void> {
 for (let attempt = 0; ; attempt++) {
  await beforeRename();
  try {
   await rename(temp, file);
   return;
  } catch (error) {
   const delay = windowsRenameWaits[attempt];
   if (process.platform !== 'win32' || delay === undefined ||
       !transientRenameCodes.has((error as NodeJS.ErrnoException).code ?? '')) throw error;
   await new Promise(resolve => setTimeout(resolve, delay));
  }
 }
}
export function processAlive(pid:number):boolean|'unknown'{try{process.kill(pid,0);return true;}catch(e){return (e as NodeJS.ErrnoException).code==='ESRCH'?false:'unknown';}}
