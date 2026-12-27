import {AppError} from './errors.js';
import type {PlatformRuntime} from '../adapters/runtime.js';

/** A request selector only. Never a credential, path, user ID or proof of login. */
export type ContentIdentity='anonymous'|'managed/default';

/** Reserved top-level input gate. Run before runtime, scope, cursor or account
 * access, including for legacy/unknown platforms. No fallback identity exists. */
export function parseContentIdentity(input:Record<string,unknown>,operation:string):ContentIdentity|undefined{
 if(!Object.hasOwn(input,'identity'))return undefined;
 if(input.platform!=='douyin'||input.contractVersion!==2||!(operation==='search'&&input.paginationMode==='cursor'||operation==='comments'))throw new AppError('unsupported','该平台原语不接受 identity');
 const identity=input.identity;
 if(identity!=='anonymous'&&identity!=='managed/default')throw new AppError('invalid_argument','identity 仅支持 anonymous 或 managed/default');
 if(identity==='managed/default'&&operation==='comments'&&(input.parent===undefined||input.parent===null))throw new AppError('unsupported','受管评论选择仅支持显式指定父评论');
 return identity;
}

/** Trusted synchronous selection, after the pure input gate. Anonymous requests
 * keep the exact base runtime; a missing managed registration never borrows it. */
export function selectContentRuntime(base:PlatformRuntime,identity?:ContentIdentity):PlatformRuntime{
 if(identity!=='managed/default')return base;
 if(typeof base.forIdentity!=='function')throw new AppError('unsupported','当前平台尚未注册该受管身份路径');
 const selected=base.forIdentity(identity);
 if(!selected||selected.adapter?.platform!==base.adapter.platform)throw new AppError('invalid_argument','身份运行时与请求平台不一致');
 return selected;
}

/** Keep every old anonymous query byte-for-byte unchanged. The managed variant
 * additionally binds the explicit selector alongside its real F03 generation. */
export function contentIdentityScope(identity?:ContentIdentity):{identity:'managed/default'}|Record<string,never>{
 return identity==='managed/default'?{identity}:{};
}
