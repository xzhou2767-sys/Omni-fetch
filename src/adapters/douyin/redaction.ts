/** Douyin private projection: auth/device state never enters raw, cursors or errors.
 * Playback signatures are kept for explicit live media use; fixtures mask them too. */
const REDACTED = '[REDACTED]';
const SECRET_KEY = /(?:token|cookie|authorization|credential|password|csrf|ticket|(?:^|_)(?:sessionid|sid_tt|sid_guard|sid_ucp|ssid_ucp|uid_tt|ms_token|a_bogus|x_bogus|uifid|verifyfp|s_v_web_id|ttwid|odin_tt|webid|device_id|install_id|passport_assist_user|n_mh)(?:_|$))/i;
const DEVICE_KEY = /^(?:did|iid|mid|u_code|fp|fpk1|fpk2|web_id|share_sign)$/i;
const MEDIA_SIGNATURE = /(?:sign|expire|^lk3s$|^timestamp$|^ts$)/i;
const USER_KEY = /^(?:uid|sec_uid|unique_id|short_id|nickname|avatar_uri|author_id|owner_id)$/;
const FIXTURE_SIGNATURE_KEY = /^(?:signature|_signature|x-signature|x-expires|share_sign)$/i;
// Page-state objects use camelCase aliases for the same already-known fields.
// Exact normalized aliases avoid treating every business ID as a credential.
const keyForm = (key: string): string => key.toLowerCase().replace(/[_-]/g, '');
const SECRET_ALIASES = new Set(['sessionid', 'sessionidss', 'sidtt', 'sidguard', 'siducp', 'siducpv1', 'ssiducp', 'ssiducpv1', 'uidtt', 'uidttss', 'mstoken', 'abogus', 'xbogus', 'uifid', 'verifyfp', 'svwebid', 'ttwid', 'odintt', 'webid', 'deviceid', 'installid', 'passportassistuser', 'nmh']);
const DEVICE_ALIASES = new Set(['did', 'iid', 'mid', 'ucode', 'fp', 'fpk1', 'fpk2', 'webid', 'sharesign']);
const USER_ALIASES = new Set(['uid', 'secuid', 'uniqueid', 'shortid', 'nickname', 'avataruri', 'authorid', 'ownerid', 'authoruserid']);
const secretKey = (key: string): boolean => SECRET_KEY.test(key) || SECRET_ALIASES.has(keyForm(key));
const deviceKey = (key: string): boolean => DEVICE_KEY.test(key) || DEVICE_ALIASES.has(keyForm(key));
const userKey = (key: string): boolean => USER_KEY.test(key) || USER_ALIASES.has(keyForm(key));
export interface DouyinRedactionOptions { fixture?: boolean; pseudonyms?: Map<string,string> }

/** Non-mutating, keeps unknown business fields, duplicate arrays and native content IDs. */
export function redactDouyin<T>(value: T, options: DouyinRedactionOptions = {}): T {
 const users = options.pseudonyms ?? new Map<string,string>();
 const pseudonym = (s: string) => { if (/^user-[0-9]+$/.test(s)) return s; let name=users.get(s); if(!name){name='user-'+String(users.size+1).padStart(3,'0');users.set(s,name);}return name; };
 const string = (v: string): string => {
   if (/^\s*[\[{]/.test(v)) { try { return JSON.stringify(walk(JSON.parse(v))); } catch { /* ordinary text */ } }
   if (/^https?:\/\//i.test(v)) {
     try { const u = new URL(v); u.username=''; u.password='';
       for (const k of [...u.searchParams.keys()]) if (secretKey(k)||deviceKey(k)||(options.fixture&&MEDIA_SIGNATURE.test(k))) u.searchParams.set(k,REDACTED);
       if(options.fixture) { u.pathname=u.pathname.replace(/\/([a-f0-9]{32})\/(?=[a-z0-9]{8,}\/)/gi,'/[REDACTED]/'); }
       return u.href;
     } catch { return REDACTED; }
   }
   v = v.replace(/^([^\s:=/?#&]+)\s*([:=]).*$/, (all,k,separator) => secretKey(k)||deviceKey(k)||(options.fixture&&FIXTURE_SIGNATURE_KEY.test(k))?k+separator+REDACTED:all);
   return v.replace(/https?:\/\/[^\s"'<>]+/gi, url => string(url))
     .replace(/([?&#;])([^=&#;\s]+)=([^&#;\s]*)/g,(all,p,k)=>secretKey(k)||deviceKey(k)||(options.fixture&&MEDIA_SIGNATURE.test(k))?p+k+'='+REDACTED:all);
 };
 const walk = (v: unknown): unknown => {
   if(typeof v==='string')return string(v);
   if(Array.isArray(v))return v.map(walk);
   if(!v||typeof v!=='object')return v;
   const record=v as Record<string,unknown>;
   const named=typeof record.name==='string'&&(secretKey(record.name)||deviceKey(record.name));
   const entries=Object.entries(record);const reserved=new Set(entries.map(([k])=>k).filter(k=>string(k)===k));const used=new Set<string>();
   return Object.fromEntries(entries.map(([k,item])=>{let safe=string(k);if(used.has(safe)||(safe!==k&&reserved.has(safe))){let suffix=2;const base=safe;do{safe=base+' [redacted-key-'+suffix+++']';}while(used.has(safe)||reserved.has(safe));}used.add(safe);return [safe,secretKey(k)||deviceKey(k)||(options.fixture&&FIXTURE_SIGNATURE_KEY.test(k))||(named&&k==='value')?REDACTED:options.fixture&&userKey(k)&&typeof item==='string'&&item?pseudonym(item):walk(item)];}));
 };
 return walk(value) as T;
}
