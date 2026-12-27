import { AppError } from '../../core/errors.js';
declare const grantBrand:unique symbol;
export type InstagramManualAuthGrant=Readonly<{[grantBrand]:true}>;
const grants=new WeakMap<object,'official-experiment'|'local-control'>(),consumed=new WeakSet<object>();
function grant(kind:'official-experiment'|'local-control'):InstagramManualAuthGrant{const value=Object.freeze(Object.create(null));grants.set(value,kind);return value;}
/** Trusted operator-code ONLY. Not called by defaults, a public schema, env or model input. */
export function issueInstagramOfficialManualAuthExperimentGrant(authorization:'operator-approved-official-manual-auth-experiment'):InstagramManualAuthGrant{
  if(authorization!=='operator-approved-official-manual-auth-experiment'||arguments.length!==1)throw new AppError('invalid_argument','需要显式operator人工认证实验授权');return grant('official-experiment');
}
export function localManualAuthControlGrant():InstagramManualAuthGrant{return grant('local-control');}
export function assertManualAuthGrant(value:InstagramManualAuthGrant,kind:'official-experiment'|'local-control'):void{if(!value||grants.get(value)!==kind)throw new AppError('invalid_argument','人工认证grant不是当前私有代码签发的capability');}
export function consumeOfficialManualAuthGrant(value:InstagramManualAuthGrant):void{assertManualAuthGrant(value,'official-experiment');if(consumed.has(value))throw new AppError('invalid_argument','同一人工认证grant不跨driver/lease重用');consumed.add(value);}
export const instagramManualAuthExperiment=Object.freeze({entry:'https://www.instagram.com/accounts/login/',origin:'https://www.instagram.com',productionAuthReady:false,
  scope:'finite first-party authentication candidate routes plus existing static resources; not all same-origin POST',
  limitations:'unproven login completeness/semantics; denied unknown auth or noncritical static is not automatically a hard task failure; no third-party OAuth, account settings, IM/history, secret capture or automatic input',
});
/** Metadata-only experimental candidate. Never reads headers/body, fields or credentials.
 * Route membership is an explicit human-auth grant, NOT proof that unknown platform actions are read-only. */
export class InstagramManualAuthPolicy{
  constructor(value:InstagramManualAuthGrant){if(!value||!grants.has(value))throw new AppError('invalid_argument','人工认证策略需要私有grant');}
  admit(url:string,method:string,type:string):'auth-document'|'auth-transport'|'static'|false{
    let u:URL;try{u=new URL(url);}catch{return false;}if(u.protocol!=='https:'||u.username||u.password||u.port||/%(?:2f|5c|2e)/i.test(u.pathname))return false;
    const same=u.origin===instagramManualAuthExperiment.origin;
    const cdn=u.hostname==='static.cdninstagram.com'||u.hostname.endsWith('.cdninstagram.com')||u.hostname.endsWith('.fbcdn.net');
    const staticPath=new RegExp('^/(?:rsrc[.]php|rsrc-translations[.]php)(?:/|$)').test(u.pathname)||u.pathname.startsWith('/static/');
    if(method==='GET'&&(same||cdn)&&staticPath&&['script','stylesheet','font','image','xhr','fetch'].includes(type))return 'static';
    if(!same)return false;
    const authDocument=['/accounts/login/','/accounts/login/two_factor/','/checkpoint/'].includes(u.pathname)||new RegExp('^/challenge/[A-Za-z0-9_/-]+/$').test(u.pathname);
    if(type==='document')return method==='GET'&&authDocument?'auth-document':false;
    if(!['xhr','fetch'].includes(type)||!['GET','POST'].includes(method))return false;
    const authTransport=['/accounts/login/ajax/','/api/v1/web/accounts/login/ajax/','/api/v1/web/accounts/login/ajax/two_factor/','/api/v1/accounts/two_factor_login/','/api/v1/accounts/send_two_factor_login_sms/'].includes(u.pathname)||new RegExp('^/api/v1/challenge/[A-Za-z0-9_/-]+/$').test(u.pathname);
    return authTransport?'auth-transport':false;
  }
}
