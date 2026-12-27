import {douyinSearchRequest,type DouyinSearchRequest} from './search-scope.js';
const KEYS=new Set(['aid','lang','pageId','bd_version','subtype','detail','server_sdk_env','mode','fp','h5_check_version','os_name','platform','os_type','h5_sdk_version','webdriver','tmp','a_bogus','xx-tt-dd','msToken']);
const FRAME_KEYS=new Set(['from','fp','env','aid','pageId','scene_level','host','verify_data','extraConfig']);
/** Only native verification transport observed during the explicit human
 * phases of 2026-11-17 and 2026-12-03. Opaque values and answer bodies are never read here. */
export function douyinManualVerificationRequest(f:DouyinSearchRequest&{bodyBytes:number;verificationFrame:boolean},keyword:string,challenged:boolean):'normal'|'verification'|'deny'{
 const ordinary=douyinSearchRequest(f,keyword);if(ordinary.role!=='deny')return 'normal';
 if(!challenged||f.frame==='other')return 'deny';
 let u:URL;try{u=new URL(f.url);}catch{return 'deny';}
 const keys=[...u.searchParams.keys()];if(u.protocol!=='https:'||u.username||u.password||u.port||u.hash||u.href.length>16384||keys.length>32||keys.some(k=>u.searchParams.getAll(k).length!==1)||f.bodyBytes>65536)return 'deny';
 if(f.frame==='child'&&f.resourceType==='document'&&f.method==='GET'&&f.bodyAbsent&&u.origin==='https://rmc.bytedance.com'&&u.pathname==='/verifycenter/captcha/v2'&&keys.every(k=>FRAME_KEYS.has(k)))return 'verification';
 // Native puzzle assets observed 2026-11-17, rendered only for the human in
 // the exact verification iframe. No body inspection, answer extraction or
 // general image/media permission; native client owns any host fallback.
 if(f.frame==='child'&&f.verificationFrame&&f.method==='GET'&&f.bodyAbsent&&f.resourceType==='image'&&keys.length===0&&['https://p3-catpcha.byteimg.com','https://p6-catpcha.byteimg.com','https://p9-catpcha.byteimg.com'].includes(u.origin)&&/^\/tos-cn-i-188rlo5p4y\/[A-Za-z0-9_-]{1,128}~tplv-188rlo5p4y-(?:2\.jpeg|1\.png)$/.test(u.pathname))return 'verification';
 if((f.frame==='main'||f.frame==='child'&&f.verificationFrame)&&u.origin==='https://verify.zijieapi.com'&&['xhr','fetch'].includes(f.resourceType)&&keys.every(k=>KEYS.has(k))){
  if(['/captcha/i18n','/captcha/get'].includes(u.pathname)&&f.method==='GET'&&f.bodyAbsent)return 'verification';
  if(u.pathname==='/captcha/verify'&&f.method==='POST'&&!f.bodyAbsent&&f.bodyBytes>0)return 'verification';
 }
 if((f.frame==='main'||f.verificationFrame)&&f.method==='GET'&&f.bodyAbsent&&f.resourceType==='fetch'&&['https://lf-rc1.yhgfb-cn-static.com/obj/rc-verifycenter/rmc-captcha/1.0.0.1016/index.wasm','https://lf-rc1.yhgfb-cn-static.com/obj/rc-verifycenter/rmc-captcha/1.0.0.1017/index.wasm'].includes(u.href))return 'verification';
 // Same-run observed component loads only. New version/loader shapes do not
 // extend the old frame rules or admit passport POSTs, URL variants or answers.
 if(f.frame==='child'&&f.verificationFrame&&f.method==='GET'&&f.bodyAbsent&&f.bodyBytes===0&&f.resourceType==='fetch'&&u.href==='https://lf-rc1.yhgfb-cn-static.com/obj/rc-verifycenter/rmc-captcha/1.0.0.1051/index.wasm')return 'verification';
 if(f.frame==='main'&&!f.verificationFrame&&f.method==='GET'&&f.bodyAbsent&&f.bodyBytes===0&&f.resourceType==='xhr'&&u.href==='https://lf-rc1.yhgfb-cn-static.com/obj/rc-client-security/secsdk-captcha/@latest/captcha.js')return 'verification';
 return 'deny';
}
