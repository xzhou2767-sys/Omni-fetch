import {mkdirSync,appendFileSync} from 'node:fs';
import path from 'node:path';
import {config} from '../../core/config.js';

/** Opt-in local verifier diagnostics. No public argument, arbitrary output
 * path, native body, URL query values, credentials or image content. */
export function douyinSearchDiagnostics():((event:Record<string,unknown>)=>void)|undefined{
 if(process.env.OMNI_DOUYIN_SEARCH_DIAGNOSTICS!=='1')return;
 const dir=path.join(config.dataDir,'diagnostics');
 const file=path.join(dir,'douyin-search-'+Date.now()+'-'+process.pid+'.jsonl');
 try{mkdirSync(dir,{recursive:true});}catch{return;}
 let count=0;return event=>{try{
  if(count++>=256)return;
  const safe:Record<string,unknown>={at:new Date().toISOString()};
  for(const key of ['blocked','blockedSearch','searchIdMatchesHistory','method','type','frame','verificationFrame','challengeObserved','inFlight','status','offset','responseRole','failureRole','failureCode']){
   const v=event[key];if(typeof v==='boolean'||typeof v==='number'||v===null)safe[key]=v;
   else if(typeof v==='string'&&/^[A-Za-z0-9_:-]{1,64}$/.test(v))safe[key]=v;
  }
  if(typeof event.origin==='string'&&/^https:\/\/[a-z0-9.-]+$/.test(event.origin))safe.origin=event.origin;
  if(typeof event.path==='string')safe.path=event.path.replace(/[A-Za-z0-9_-]{24,}/g,'[opaque]').slice(0,256);
  if(Array.isArray(event.keys))safe.keys=event.keys.slice(0,64).map(k=>typeof k==='string'&&/^[A-Za-z0-9_]{1,64}$/.test(k)?k:'[unknown-key]');
  if(event.nativeEnvelope&&typeof event.nativeEnvelope==='object'){
   const value=event.nativeEnvelope as {documents?:Array<Record<string,unknown>>};
   safe.fragments=value.documents?.map(d=>({status:typeof d.status_code==='number'?d.status_code:null,resultStatus:typeof d.result_status==='number'?d.result_status:null,ack:typeof d.ack==='number'?d.ack:null,count:Array.isArray(d.data)?d.data.length:null,cursor:typeof d.cursor==='number'?d.cursor:null,hasMore:typeof d.has_more==='number'?d.has_more:null,nilPresent:!!d.search_nil_info}));
  }
  appendFileSync(file,JSON.stringify(safe)+'\n',{encoding:'utf8',mode:0o600});
 }catch{/* Diagnostics cannot change the read or its cleanup. */}};
}
