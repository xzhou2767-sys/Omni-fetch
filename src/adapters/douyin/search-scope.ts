const ORIGIN='https://www.douyin.com';
const COMMON=new Set(['aid','device_platform','channel','pc_client_type','version_code','version_name','cookie_enabled','screen_width','screen_height','browser_language','browser_platform','browser_name','browser_version','browser_online','engine_name','engine_version','os_name','os_version','cpu_core_num','device_memory','platform','round_trip_time','downlink','effective_type','update_version_code','msToken','a_bogus','verifyFp','fp','webid','pc_libra_divert','support_h265','support_dash','uifid','_zy_number']);
const SEARCH=new Set([...COMMON,'keyword','offset','count','search_id','search_channel','sort_type','publish_time','filter_duration','type','search_source','query_correct_type','is_filter_search','from_group_id','need_filter_settings','list_type','enable_history','disable_rs','pc_search_top_1_params']);
const PASSIVE=new Set(['https://lf-rc1.yhgfb-cn-static.com/obj/rc-verifycenter/rmc-nocaptcha/1.0.0.52/index.html','https://lf-rc1.yhgfb-cn-static.com/obj/rc-verifycenter/rmc-nocaptcha/1.0.0.54/index.html','https://lf-zt.douyin.com/obj/uc-assets/zt/@byted/x-storage-web/4.0.5/dist/latest/index.html','https://live.douyin.com/ucenter/security/storage-bridge/index.html']);
export interface DouyinSearchRequest {url:string;method:string;resourceType:string;frame:'main'|'child'|'other';bodyAbsent:boolean}
export function douyinSearchRequest(f:DouyinSearchRequest,keyword:string):{role:'search'|'document'|'static'|'passive'|'hint'|'identity'|'deny';path?:string;offset?:number;key?:string;searchId?:string} {
 let u:URL;try{u=new URL(f.url);}catch{return {role:'deny'};}
 const keys=[...u.searchParams.keys()];
 if(u.protocol!=='https:'||u.username||u.password||u.port||u.hash||u.href.length>8192||f.method!=='GET'||!f.bodyAbsent||f.frame==='other'||keys.length>64||keys.some(k=>u.searchParams.getAll(k).length>(k==='a_bogus'?2:1)))return {role:'deny'};
 const same=u.origin===ORIGIN,main=f.frame==='main',business=['fetch','xhr'].includes(f.resourceType),q=u.searchParams;
 if(main&&same&&business&&['/aweme/v1/web/general/search/stream/','/aweme/v1/web/general/search/single/'].includes(u.pathname)&&keys.every(k=>SEARCH.has(k))&&q.get('keyword')===keyword&&/^(0|[1-9]\d{0,7})$/.test(q.get('offset')??'')&&/^([1-9]|[1-4]\d|50)$/.test(q.get('count')??'')&&(!q.has('search_id')||Number(q.get('offset'))>0&&/^[A-Za-z0-9_-]{1,128}$/.test(q.get('search_id')!))&&['sort_type','publish_time','filter_duration','is_filter_search'].every(k=>!q.has(k)||q.get(k)==='0')&&(!q.has('from_group_id')||['','0'].includes(q.get('from_group_id')!))&&(!q.has('enable_history')||['0','1'].includes(q.get('enable_history')!)))return {role:'search',path:u.pathname,offset:Number(q.get('offset')),...(q.has('search_id')?{searchId:q.get('search_id')!}:{})};
 if(main&&same&&f.resourceType==='document'&&u.pathname==='/search/'+encodeURIComponent(keyword)&&keys.length===1&&q.get('type')==='general')return {role:'document'};
 if(!main&&f.resourceType==='document'&&PASSIVE.has(u.origin+u.pathname)&&keys.length<=32)return {role:'passive',key:u.origin+u.pathname};
 if(main&&same&&business&&['/aweme/v1/web/query/user/','/aweme/v1/web/user/profile/self/'].includes(u.pathname)&&keys.every(k=>COMMON.has(k)||k==='publish_video_strategy_type'))return {role:'identity',key:u.pathname};
 if(main&&same&&business&&['/aweme/v1/web/hot/search/list/','/aweme/v1/web/api/suggest_words/','/aweme/v1/web/search/sug/'].includes(u.pathname)&&keys.every(k=>COMMON.has(k)||['keyword','business_id','from','source','detail_list','main_billboard_count'].includes(k)))return {role:'hint',key:u.pathname};
 if(main&&business&&!u.search&&[
  'https://lf-douyin-pc-web.douyinstatic.com/obj/douyin-pc-web/ies/douyin_web/route.manifest.1-0-9-5714.json',
  'https://lf3-static.bytednsdoc.com/obj/eden-cn/666eh7nuhfvhpebd/douyin_web/index-ad-22.js',
  'https://unpkg.byted-static.com/byted/webplayer-extensions/0.0.18-2026102101/dist/rtm-session.js',
 ].includes(u.href))return {role:'static',key:u.href};
 if(['script','stylesheet','font'].includes(f.resourceType)&&/\.(?:m?js|css|woff2?|ttf|otf|wasm)$/i.test(u.pathname)&&!/\/(?:aweme|passport|login|history|im|message|account|pay)\//i.test(u.pathname))return {role:'static'};
 return {role:'deny'};
}
