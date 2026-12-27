/** Research-only controls for explicitly budgeted public-client experiments.
 * Not imported by the production adapter: DOM candidates are not verified mappers. */
export const redditClientTargets = [
  { kind: 'comments', post: 't3_1xepizf', url: 'https://www.reddit.com/r/beamng_leakedmods/comments/1xepizf/' },
  { kind: 'gallery', post: 't3_1xp56u6', url: 'https://www.reddit.com/gallery/1xp56u6' },
] as const;
const ASSETS = new Set(['www.redditstatic.com', 'redditstatic.com', 'www.reddit.com', 'reddit.com']);
export function redditClientRequest(url: string, method: string, type: string, post: string): {allow: boolean; category: string} {
  let u: URL; try { u = new URL(url); } catch { return {allow: false, category: 'invalid-url'}; }
  if (u.protocol !== 'https:' || u.username || u.password || u.port) return {allow: false, category: 'transport-boundary'};
  if (method !== 'GET') return {allow: false, category: 'unverified-method'};
  if (/\/(?:api|svc|graphql|oauth|user|message|notifications?|account|prefs|settings|login|register)(?:\/|$)|\.json$/i.test(u.pathname)) return {allow: false, category: 'account-api-or-unknown-effect'};
  if (type === 'document') {
    const id = post.slice(3);
    const same = (u.hostname === 'www.reddit.com' || u.hostname === 'reddit.com') &&
      (u.pathname.split('/').some((part, i, a) => part === 'comments' && a[i + 1] === id) || u.pathname === '/gallery/' + id || u.pathname === '/gallery/' + id + '/');
    return {allow: same, category: same ? 'target-document' : 'non-target-document'};
  }
  const staticPath = /\.(?:js|mjs|css)$/i.test(u.pathname);
  if (ASSETS.has(u.hostname) && ['script', 'stylesheet'].includes(type) && staticPath) return {allow: true, category: 'public-static'};
  return {allow: false, category: ['image', 'media', 'font'].includes(type) ? 'automatic-media' : 'unverified-non-task-request'};
}
/** One observed dynamic static-module loader family. This grants no API/body
 * capture or generic /js reads. The policy instance belongs to one experiment. */
export class RedditObservedStaticPolicy {
 private accepted=0;
 private readonly seen=new WeakSet<object>();
 constructor(readonly post:string) {}
 decide(url:string,method:string,type:string,request?:object):{allow:boolean;category:string}{
  let u:URL;try{u=new URL(url);}catch{return{allow:false,category:'invalid-url'};}
  const loaderPath=u.pathname.startsWith('/js/');
  if(loaderPath){
   const keys=[...u.searchParams.keys()];
   const exact=u.origin==='https://www.redditstatic.com'&&u.protocol==='https:'&&!u.username&&!u.password&&!u.port&&method==='GET'&&type==='script'&&/^\/js\/[A-Za-z0-9._~-]{1,128}$/.test(u.pathname)&&!/%(?:2f|5c)/i.test(url.split(/[?#]/,1)[0]!)&&keys.length===2&&keys.includes('prefix')&&keys.includes('chunks')&&u.searchParams.getAll('prefix').length===1&&u.searchParams.getAll('chunks').length===1&&keys.every(k=>k==='prefix'||k==='chunks')&&['prefix','chunks'].every(k=>Boolean(u.searchParams.get(k))&&u.searchParams.get(k)!.length<=16384);
   if(!exact)return{allow:false,category:'unverified-static-loader'};
   if(request&&this.seen.has(request))return{allow:true,category:'observed-static-loader'};
   if(this.accepted>=3)return{allow:false,category:'static-loader-budget'};
   this.accepted++;if(request)this.seen.add(request);return{allow:true,category:'observed-static-loader'};
  }
  return redditClientRequest(url,method,type,this.post);
 }
 count():number{return this.accepted;}
}

/** Diagnostic category only: no raw SDK message is exported or used as auth. */
export function classifyRedditClientObservationError(error: unknown): string {
  const message = error instanceof Error ? error.message : '';
  if (/execution context was destroyed|cannot find context with specified id|most likely because of a navigation/i.test(message)) return 'document-context-changed';
  if (/target (?:page|context|browser).*closed|targetclosed/i.test(message)) return 'target-closed';
  return 'other-dom-read-error';
}
const SAFE_PATH_WORDS = new Set(['api','api2','svc','shreddit','graphql','cdn-cgi','challenge-platform','_challenge','challenge','verify','verification','captcha','recaptcha','orchestrate','bootstrap','init','initialize','config','client','static','assets','js','css','v1','v2','v3','v4','h','b','g','f','me','user','history','message','notifications','account','login','register','comments','post','posts','search','pow','events','track','pixel','favicon.ico']);
/** Request metadata only. No URL values, user path segments, body, or headers. */
export function describeRedditClientRequest(url: string, method: string, type: string, post?: string): Record<string, unknown> {
  let u: URL; try { u = new URL(url); } catch { return {site: 'invalid-url', method, type}; }
  const site = ['www.reddit.com','reddit.com'].includes(u.hostname) ? 'reddit' : ['www.redditstatic.com','redditstatic.com'].includes(u.hostname) ? 'reddit-static' : ['www.google.com','www.gstatic.com'].includes(u.hostname) ? 'unapproved-captcha-or-external-provider' : 'outside-allowed-site';
  const shape = site === 'outside-allowed-site' ? '[UNRETAINED_PATH]' : u.pathname.split('/').map(part => part === '' ? '' : SAFE_PATH_WORDS.has(part.toLowerCase()) ? part.toLowerCase() : '[segment]').join('/');
  const queryKeyNames = [...new Set([...u.searchParams.keys()].map(key => /^[a-z][a-z0-9_.-]{0,40}$/i.test(key) ? key : '[unretained-key]'))];
  const base = post?.startsWith('t3_') ? post.slice(3) : undefined;
  const targetPostMatch = Boolean(base && ((u.pathname.split('/').includes(base)||u.pathname.split('/').includes(post!)) || [...u.searchParams.values()].some(v => v === base || v === post)));
  return {site, pathShape: shape, queryKeyNames, targetPostMatch, method: /^[A-Z]{3,8}$/.test(method) ? method : 'other', type: ['document','fetch','xhr','script','stylesheet','image','font','media','other'].includes(type) ? type : 'other'};
}
const AUTH = /cookie|authorization|authenticationtoken|(?:access|refresh|id|auth|bearer|session|csrf)token|password|credential|secret|storage(?:state)?|websession|redditsession|modhash/i;
function secretKey(key: string): boolean { try { key = decodeURIComponent(key); } catch {} return AUTH.test(key.replace(/[^a-z0-9]/gi, '')); }
export function redditClientPublicUrl(value: string): string {
  try {
    const u = new URL(value); if (u.protocol !== 'https:' || u.username || u.password || u.port) return '[REDACTED_URL]';
    if (['www.reddit.com', 'reddit.com'].includes(u.hostname)) {
      const m = /\/comments\/([a-z0-9]{1,13})(?:\/|$)/.exec(u.pathname);
      if (m) return u.origin + '/comments/' + m[1] + '/';
      if (/^\/gallery\/[a-z0-9]{1,13}\/?$/.test(u.pathname)) return u.origin + u.pathname;
      return u.origin + '/[UNRETAINED_PATH]';
    }
    if (['i.redd.it','preview.redd.it','external-preview.redd.it','v.redd.it'].includes(u.hostname) && /^\/[a-z0-9._/-]{1,240}$/i.test(u.pathname)) return u.origin + u.pathname;
    return '[OUTSIDE_TASK_URL]';
  } catch { return '[INVALID_URL]'; }
}
function text(value: string): string {
  value = value.replace(/https?:\/\/[^\s<>"']+/gi, redditClientPublicUrl);
  value = value.replace(/\b(cookie|set-cookie|authorization|proxy-authorization)\s*:[^\r\n]*/gi, '$1: [REDACTED]');
  return value.replace(/\b(authentication[_-]?token|access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|session[_-]?token|csrf[_-]?token|password|web_session|reddit_session)\s*["']?\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;<>]+)/gi, '$1=[REDACTED]');
}
/** Strict private projection before any evidence is printed or retained. Keeps
 * unknown business keys; never mistakes masked output for credential attestation. */
export function projectRedditClientEvidence(value: unknown): unknown {
  const seen = new WeakSet<object>();
  function visit(v: unknown): unknown {
    if (typeof v === 'string') return text(v);
    if (!v || typeof v !== 'object') return v;
    if (seen.has(v)) return '[CIRCULAR]'; seen.add(v);
    let result: unknown;
    if (Array.isArray(v)) result = v.map(visit);
    else {
      const obj = v as Record<string, unknown>;
      const header = typeof obj.name === 'string' && secretKey(obj.name);
      const originals=new Set(Object.keys(obj)),used=new Set<string>();
      const entries=Object.entries(obj).map(([key,item])=>{
        const assignment=/^\s*([^\s:=/?#&]+)\s*[:=]/.exec(key);
        const assignmentLabel=Boolean(assignment&&secretKey(assignment[1]!));
        // Classify the same once-decoded label as secretKey, but retain its
        // original spelling. Only its key-carried value is projected.
        const base=assignmentLabel?key.slice(0,assignment![0].length)+'[REDACTED]':text(key);let projectedKey=base,suffix=0;
        while(used.has(projectedKey)||(projectedKey!==key&&originals.has(projectedKey)))projectedKey=base+' [redacted-key#'+(++suffix)+']';
        used.add(projectedKey);
        const credentialLabel=secretKey(key);
        const scalarMetadata=assignmentLabel&&(item===null||typeof item==='number'||typeof item==='boolean');
        return [projectedKey,(credentialLabel&&!scalarMetadata)||(header&&key.toLowerCase()==='value')?'[REDACTED]':visit(item)];
      });
      result=Object.fromEntries(entries);
    }
    seen.delete(v); return result;
  }
  return visit(value);
}
