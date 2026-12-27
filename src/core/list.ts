import { AppError } from "./errors.js";
import { defaultCursorStore, deliverSnapshot, loadCursor, saveSnapshot, type CursorStore, type ListScope, type NativeListBatch } from "./cursor.js";
import type { ListOptions, ListResult } from "./types.js";

export function validateListOptions(options:ListOptions):void {
  if(!options||!["trending","feed","partition"].includes(options.kind))throw new AppError("invalid_argument","kind 必须为 trending/feed/partition");
  if(options.partitionId!==undefined&&(typeof options.partitionId!=="string"||!options.partitionId.trim()))throw new AppError("invalid_argument","partitionId 必须为非空分区标识");
  if(options.kind==="feed"&&options.partitionId!==undefined)throw new AppError("invalid_argument","feed 不接受 partitionId");
  if(options.kind==="partition"&&options.partitionId===undefined)throw new AppError("invalid_argument","partition 必须指定 partitionId");
  if(options.limit!==undefined&&(!Number.isSafeInteger(options.limit)||options.limit<1||options.limit>1000))throw new AppError("invalid_argument","list limit 必须为1至1000的整数；不会自动续翻凑数");
  if(options.cursor!==undefined&&(typeof options.cursor!=="string"||!options.cursor.trim()))throw new AppError("invalid_argument","cursor 不能为空");
}
export interface ListDependencies {
  session:()=>Promise<string>;
  principalSession?:()=>Promise<string|undefined>;
  fetchBatch:(scope:ListScope,continuation:unknown|undefined)=>Promise<NativeListBatch>;
  store?:CursorStore;
}
/** Exactly one fetch at a native boundary; never fetch to fill a short remainder. */
export async function readList(options:ListOptions,deps:ListDependencies):Promise<ListResult>{
  validateListOptions(options);
  const scope:ListScope={platform:"bilibili",kind:options.kind,...(options.partitionId!==undefined?{partitionId:options.partitionId}:{})};
  const store=deps.store??defaultCursorStore;
  const session=await deps.session();
  const principal=await deps.principalSession?.();
  let continuation:unknown|undefined;
  if(options.cursor!==undefined){
    const handle=await loadCursor(options.cursor,scope,session,store,principal);
    if(handle.offset<handle.snapshot.items.length||handle.snapshot.hasMore===false)return deliverSnapshot(handle,options.limit,true);
    continuation=handle.snapshot.continuation;
    if(continuation===undefined)throw new AppError("unsupported","平台没有已验证的下一批定位方式",{hint:"续取事实未知，不会静默重拉首页"});
  }
  const native=await deps.fetchBatch(scope,continuation);
  const after=await deps.session();
  if(after!==session&&(!principal||principal!==await deps.principalSession?.()))throw new AppError("invalid_argument","取数过程中登录会话已改变，请重新调用");
  const handle=await saveSnapshot({...native,...scope,version:1,session:after,...principal?{principalSession:principal}:{},expiresAt:Date.now()+store.ttlMs},store);
  return deliverSnapshot(handle,options.limit,false);
}

import { createPageCursor, loadPageCursor, savePageSnapshot, pageScopeKey, pageScopesCompatible, type CursorValue, type NativePage, type PageHandle, type PageScope } from "./cursor.js";
export interface PageOptions { limit?:number; cursor?:string }
export interface PageDependencies<T> {
  /** Re-evaluated after a fetch to detect account or authentication changes. */
  scope:()=>Promise<PageScope>;
  fetchPage:(continuation:CursorValue|undefined)=>Promise<NativePage<T>>;
  /** Trusted current capability, not a cursor claim. False still permits cached
   * remainders but neither advertises nor executes an unavailable native read. */
  nativeContinuationAvailable?:boolean;
  store?:CursorStore;
}
export interface PageDelivery<T> {
  positions:T[]; metadata:unknown; hasMore:boolean|null; nextCursor:string|null;
  cached:boolean; delivery:{offset:number;remaining:number;nativeBatchesRead:number;boundary:"remainder"|"batch_end"|"platform_end"|"unknown"};
}
function deliverPage<T>(h:PageHandle<T>,limit:number|undefined,cached:boolean,nativeContinuationAvailable:boolean):PageDelivery<T> {
  const page=h.snapshot.page,start=h.offset,end=Math.min(page.positions.length,start+(limit??page.positions.length));
  const remaining=page.positions.length-end,hasMore=remaining>0?true:page.hasMore===false?false:nativeContinuationAvailable?page.hasMore:null;
  const nextCursor=remaining>0||(nativeContinuationAvailable&&hasMore!==false&&page.continuation!==undefined)?createPageCursor(h,end):null;
  return {positions:page.positions.slice(start,end),metadata:page.metadata,hasMore,nextCursor,cached,
    delivery:{offset:start,remaining,nativeBatchesRead:cached?0:1,boundary:remaining>0?"remainder":hasMore===false?"platform_end":hasMore===true?"batch_end":"unknown"}};
}
/** Explicit continuation only; no automatic fetch to fill a requested limit. */
export async function readPage<T>(options:PageOptions,deps:PageDependencies<T>):Promise<PageDelivery<T>> {
  if(!options||options.limit!==undefined&&(!Number.isSafeInteger(options.limit)||options.limit<1||options.limit>1000))throw new AppError("invalid_argument","limit 必须为 1 至 1000 的整数");
  if(options.cursor!==undefined&&(typeof options.cursor!=="string"||!options.cursor.trim()))throw new AppError("invalid_argument","cursor 不能为空");
  const store=deps.store??defaultCursorStore,initialScopeKey=pageScopeKey(await deps.scope()),nativeContinuationAvailable=deps.nativeContinuationAvailable!==false;
  const scope=JSON.parse(initialScopeKey) as PageScope;let continuation:CursorValue|undefined;
  if(options.cursor!==undefined){
    const h=await loadPageCursor<T>(options.cursor,scope,store);
    if(h.offset<h.snapshot.page.positions.length||h.snapshot.page.hasMore===false){
      const after=await deps.scope();
      if(!pageScopesCompatible(scope,after))throw new AppError("invalid_argument","续读过程中账户会话或查询作用域已改变");
      return deliverPage(h,options.limit,true,nativeContinuationAvailable);
    }
    if(!nativeContinuationAvailable){
      const after=await deps.scope();
      if(!pageScopesCompatible(scope,after))throw new AppError("invalid_argument","续读过程中账户会话或查询作用域已改变");
      throw new AppError("unsupported","平台当前未开放原生续批");
    }
    continuation=h.snapshot.page.continuation;
    if(continuation===undefined)throw new AppError("unsupported","平台没有已验证的下一批定位方式");
  }
  let page:NativePage<T>;
  try { page=await deps.fetchPage(continuation); }
  catch (error) {
    // Recheck under the caller's lease even on failure; do not issue another fetch.
    const after=await deps.scope();
    if(!pageScopesCompatible(scope,after))throw new AppError("invalid_argument","取数过程中账户会话或查询作用域已改变");
    throw error;
  }
  const afterScope=await deps.scope();
  if(!pageScopesCompatible(scope,afterScope))throw new AppError("invalid_argument","取数过程中账户会话或查询作用域已改变");
  // Persist the newly fetched native batch under the latest verified materialGeneration.
  const h=await savePageSnapshot({version:2,scope:afterScope,page,expiresAt:Date.now()+store.ttlMs},store);
  return deliverPage(h,options.limit,false,nativeContinuationAvailable);
}
