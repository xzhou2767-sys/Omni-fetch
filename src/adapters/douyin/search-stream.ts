import {AppError} from '../../core/errors.js';

type Native = Record<string, unknown>;
export interface DouyinSearchEnvelope {format:'json'|'http-chunked';documents:Native[]}
const record=(v:unknown):v is Native=>!!v&&typeof v==='object'&&!Array.isArray(v);
const invalid=()=>new AppError('parse_failed','抖音搜索流缺少完整、可确认的原生批次');
export const DOUYIN_SEARCH_BODY_CAP=4*1024*1024;

/** The observed stream contains explicit HTTP chunk framing in the decoded
 * response body. Every byte and terminal frame must be accounted for. */
export function decodeDouyinSearch(body:Buffer):DouyinSearchEnvelope {
 if(body.length>DOUYIN_SEARCH_BODY_CAP)throw invalid();
 const json=(value:Buffer):Native=>{let result:unknown;try{result=JSON.parse(value.toString('utf8'));}catch{throw invalid();}if(!record(result))throw invalid();return result;};
 if(!/^[0-9a-fA-F]{1,8}\r\n/.test(body.toString('utf8',0,12)))return {format:'json',documents:[json(body)]};
 const documents:Native[]=[];let at=0,terminal=false;
 while(at<body.length){
  const end=body.indexOf('\r\n',at);if(end<0||end-at>8)throw invalid();
  const header=body.toString('ascii',at,end);if(!/^[0-9a-fA-F]{1,8}$/.test(header))throw invalid();
  const size=Number.parseInt(header,16);at=end+2;
  if(!size){if(body.toString('ascii',at)!=='\r\n')throw invalid();terminal=true;break;}
  if(size>DOUYIN_SEARCH_BODY_CAP||at+size+2>body.length||body[at+size]!==13||body[at+size+1]!==10)throw invalid();
  documents.push(json(body.subarray(at,at+size)));at+=size+2;if(documents.length>256)throw invalid();
 }
 if(!terminal||!documents.length)throw invalid();return {format:'http-chunked',documents};
}

/** Reconstruct only already observed bodies for a local page bootstrap. This
 * never constructs a platform request, signature, cursor or response field. */
export function encodeDouyinSearch(envelope:DouyinSearchEnvelope):Buffer {
 if(envelope.format==='json')return Buffer.from(JSON.stringify(envelope.documents[0]));
 const chunks=envelope.documents.map(d=>{const body=Buffer.from(JSON.stringify(d));return Buffer.concat([Buffer.from(body.length.toString(16)+'\r\n'),body,Buffer.from('\r\n')]);});
 return Buffer.concat([...chunks,Buffer.from('0\r\n\r\n')]);
}

export function assembleDouyinSearch(envelope:DouyinSearchEnvelope,keyword:string):Native {
 if(!envelope||!['json','http-chunked'].includes(envelope.format)||!Array.isArray(envelope.documents)||!envelope.documents.length||envelope.documents.length>256)throw invalid();
 const rows:unknown[]=[];let prediction:Native|undefined,last:Native|undefined,finished=false;
 const accept=(d:Native)=>{if(!Array.isArray(d.data))throw invalid();rows.push(...d.data);last=d;};
 for(const d of envelope.documents){
  if(!record(d))throw invalid();
  const nil=record(d.search_nil_info)?d.search_nil_info:undefined;
  if(typeof nil?.search_nil_type==='string'&&/verify|captcha|challenge/i.test(nil.search_nil_type))throw new AppError('risk_control','抖音搜索要求人工安全验证',{hint:'请在正常抖音搜索窗口由本人完成平台验证；登录成功不代表搜索验证已经通过。'});
  // A nil/error terminal must never silently erase or publish a speculative hit.
  if(nil&&Object.keys(nil).length)throw invalid();
  if(Object.hasOwn(d,'ack')){
   if(d.ack===-1){prediction=undefined;continue;}
   if(d.ack===0&&prediction){accept(prediction);prediction=undefined;continue;}
   throw invalid();
  }
  if(d.status_code!==0||!Array.isArray(d.data))throw invalid();
  if(record(d.global_doodle_config)&&d.global_doodle_config.keyword!==undefined&&d.global_doodle_config.keyword!==keyword)throw invalid();
  if(!Number.isSafeInteger(d.cursor)||Number(d.cursor)<0||![0,1].includes(d.has_more as number))throw invalid();
  if(envelope.format==='json'){
   if(envelope.documents.length!==1||d.result_status!==undefined)throw invalid();accept(d);finished=true;continue;
  }
  if(finished)throw invalid();
  // Observed client constants: PREDICT=2, ACK HIT=0 / MISS=-1,
  // PREDICT_APPEND=4, SHOW=5. Rejected predictions are not search results.
  if(d.result_status===2){if(prediction)throw invalid();prediction=d;continue;}
  if(d.result_status===4||d.result_status===5){if(prediction)throw invalid();accept(d);finished=true;continue;}
  throw invalid();
 }
 if(!finished||prediction||!last)throw invalid();
 return {...last,data:rows};
}
