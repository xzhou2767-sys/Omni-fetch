import {currentOpsTask,opsBusinessSuccess,opsIdentity} from '../../core/ops-audit.js';
import {dispatchOperation} from '../../core/admission.js';
import {loginSignal} from '../../core/login-control.js';
import {sessionLeaseDeadline} from '../../core/session.js';
import type { Page } from "playwright";
import { AppError } from "../../core/errors.js";
import { Deadline } from "../../core/deadline.js";
import { interceptJson } from "../../core/intercept.js";
import { readList, validateListOptions } from "../../core/list.js";
import { leaseOperation, getContext, localSessionFingerprint, withAccountScope, withPlatformLock, type SessionLease } from "../../core/session.js";
import type { ListOptions, ListResult } from "../../core/types.js";
import { parseObservedPopularResponse } from "./popular.js";
import { createPopularGate } from "./popular-gate.js";
import { loadChannelFeed, loadChannelHeadCards } from "./channel.js";
import { loadHomeFeed } from "./home-feed.js";
import {commitBilibiliSuccessfulRead,discardBilibiliWorkingSession,withSessionLease,localPrincipalSessionFingerprint} from '../../core/session.js';
import {browserProfileDir} from '../../core/config.js';
import {currentAccount} from '../../core/account-context.js';

// Internal ownership is explicit, never inherited by detached async contexts.
declare const ownerBrand: unique symbol;
export interface BilibiliBatchOwner { readonly [ownerBrand]: true }
const activeBatchLeases = new WeakSet<SessionLease>();
type OwnerState = { lease: SessionLease; active: boolean; busy: boolean; children: Promise<PromiseSettledResult<unknown>>[] };
const owners = new WeakMap<BilibiliBatchOwner, OwnerState>();
export function assertBilibiliBatchOwner(owner: BilibiliBatchOwner, lease: SessionLease): void {
  const state = owners.get(owner);
  if (!state || state.lease !== lease || !state.active) throw new AppError("invalid_argument", "B站批次所有权无效");
}
async function runOwned<T>(lease: SessionLease, operation: (owner: BilibiliBatchOwner) => Promise<T>): Promise<T> {
  const owner = Object.freeze({}) as BilibiliBatchOwner;
  const state: OwnerState = { lease, active: true, busy: false, children: [] };
  owners.set(owner, state);
  let value: T | undefined, error: unknown, failed = false;
  try { value = await operation(owner); } catch (cause) { failed = true; error = cause; }
  state.active = false;
  // Each child drains its own descendants, including detached ones, before settling.
  const outcomes = await Promise.all(state.children);
  owners.delete(owner);
  if (failed) throw error;
  const childFailure = outcomes.find(item => item.status === "rejected");
  if (childFailure?.status === "rejected") throw childFailure.reason;
  return value as T;
}
/** @internal Each owner permits exactly one child until its complete subtree drains. */
export function runBilibiliChild<T>(owner: BilibiliBatchOwner, lease: SessionLease, operation: (child: BilibiliBatchOwner) => Promise<T>): Promise<T> {
  const parent = owners.get(owner);
  if (!parent || parent.lease !== lease || !parent.active) {
    const rejected = Promise.reject<T>(new AppError("invalid_argument", "B站批次所有权无效"));
    void rejected.catch(() => {});
    return rejected;
  }
  let result: Promise<T>;
  if (parent.busy) result = Promise.reject(new AppError("invalid_argument", "同一批次不能并发执行子操作"));
  else {
    parent.busy = true;
    result = runOwned(lease, operation).finally(() => { parent.busy = false; });
  }
  parent.children.push(result.then<PromiseSettledResult<unknown>, PromiseSettledResult<unknown>>(
    value => ({status: "fulfilled", value}), reason => ({status: "rejected", reason}),
  ));
  return result;
}
/** @internal Outer operation owns and drains the complete batch subtree. */
export function guardedBilibiliBatch<T>(lease: SessionLease, operation: (owner: BilibiliBatchOwner) => Promise<T>): Promise<T> {
  return leaseOperation(lease, "bilibili", async () => {
    if (activeBatchLeases.has(lease)) throw new AppError("invalid_argument", "同一会话租约不能并发执行 B站批次");
    activeBatchLeases.add(lease);
    try { return await dispatchOperation('bilibili','batch',sessionLeaseDeadline(lease,'bilibili'),loginSignal(),async()=>{opsIdentity('managed');try{const result=await runOwned(lease,operation);await commitBilibiliSuccessfulRead(lease);opsBusinessSuccess();if(currentOpsTask())await discardBilibiliWorkingSession(lease);return result;}catch(error){await discardBilibiliWorkingSession(lease).catch(()=>{});throw error;}}); }
    finally { activeBatchLeases.delete(lease); }
  });
}

const POPULAR="https://www.bilibili.com/v/popular/all";
export interface ListRuntime {
  requireLogin:(deadline?:Deadline)=>Promise<void>;
  navigate:(page:Page,url:string,timeout:number)=>Promise<void>;
  timeout:(options:ListOptions)=>number;
  invalidateLogin:()=>Promise<void>;
}
/** Page-native loading with a request-side one-batch gate (including cross-process continuation). */
export async function loadPopularBatch(pageNumber:number,budget:number | Deadline,runtime:ListRuntime){
  const deadline=budget instanceof Deadline ? budget : new Deadline(budget);
  await runtime.requireLogin(deadline);
  const context=await getContext("bilibili",deadline),page=await context.newPage();
  const remaining=()=>deadline.remaining();
  const gate=createPopularGate(pageNumber);
  await page.route("**/x/web-interface/popular**",gate.route);
  const xhr=interceptJson<unknown>(page,url=>url.hostname==="api.bilibili.com"&&url.pathname==="/x/web-interface/popular"&&url.searchParams.get("pn")===String(pageNumber)&&url.searchParams.get("ps")==="20",remaining());
  try {
    await runtime.navigate(page,POPULAR,remaining());
    if(pageNumber>1){
      // The automatic pn=1 is aborted locally by the gate, not fetched/replayed.
      await page.waitForFunction(()=>{
        const vm=(document.querySelector(".flow-loader") as HTMLElement&{__vue__?:{source?:{loading?:boolean}}})?.__vue__;
        return Boolean(vm?.source&&!vm.source.loading);
      },undefined,{timeout:remaining()});
      const invoked=await page.evaluate((pn)=>{
        type VM={func?:string;source?:{page:number;fetched:boolean;nothing:boolean;error:unknown;noMore:boolean};loadMore?:(query:Record<string,unknown>,force:boolean)=>Promise<unknown>};
        const vm=(document.querySelector(".flow-loader") as HTMLElement&{__vue__?:VM})?.__vue__;
        if(vm?.func!=="getPopularList"||!vm.source||typeof vm.loadMore!=="function")return false;
        vm.source.page=pn-1;vm.source.fetched=true;vm.source.nothing=false;vm.source.error=false;vm.source.noMore=false;
        void vm.loadMore({page:pn},true).catch(()=>undefined);
        return true;
      },pageNumber);
      if(!invoked)throw new AppError("unsupported","热门页原生 FlowLoader 已变化，无法安全定位下一批",{hint:"不会直接请求接口或重放首页；请更新适配器"});
    }
    const response=await xhr.promise;
    const native=await parseObservedPopularResponse(response.json,pageNumber,runtime.invalidateLogin);
    if(gate.observation.allowedRequests!==1)throw new AppError("internal","热门原生批次预算不为1");
    // Evidence that this response is exactly the current rendered list, including ordering and duplicates.
    {
      await page.waitForFunction(expected=>{
        const ids=Array.from(document.querySelectorAll(".card-list .video-card")).map(el=>el.querySelector("a[href*='/video/']")?.getAttribute("href")?.match(/BV[0-9A-Za-z]{10}/)?.[0]);
        const source=(document.querySelector(".flow-loader") as HTMLElement&{__vue__?:{source?:{fetched?:boolean;loading?:boolean}}})?.__vue__?.source;
        return JSON.stringify(ids)===JSON.stringify(expected) && (expected.length>0 || (source?.fetched===true && source.loading===false));
      },native.items.map(item=>item.id),{timeout:remaining()});
    }
    gate.observation.domOrderMatched=true;
    native.batch.observation=gate.observation;
    return native;
  } catch(cause){
    if(cause instanceof AppError)throw cause;
    if(cause instanceof Error&&/timeout/i.test(cause.message))throw new AppError("timeout","读取热门页或对应DOM超时",{cause});
    throw new AppError("parse_failed","热门批次与页面不一致或无法读取",{cause});
  } finally {
    xhr.cancel("list batch completed");
    // Keep gate until close: late auto-prefetch cannot escape the one-batch budget.
    await page.close().catch(()=>undefined);
  }
}
export async function listBilibili(options:ListOptions,runtime:ListRuntime):Promise<ListResult>{
  validateListOptions(options);
  const budget=new Deadline(runtime.timeout(options));
  return withSessionLease("bilibili",lease=>readList(options,{
    session:()=>localSessionFingerprint("bilibili"),
    principalSession:()=>localPrincipalSessionFingerprint('bilibili',currentAccount(),browserProfileDir('bilibili')),
    fetchBatch:async(scope,next)=>dispatchOperation('bilibili','list',budget,loginSignal(),async()=>{try{const result=await fetchBilibiliBatch(scope,next,budget,runtime);await commitBilibiliSuccessfulRead(lease);opsBusinessSuccess();if(currentOpsTask())await discardBilibiliWorkingSession(lease);return result;}catch(error){await discardBilibiliWorkingSession(lease).catch(()=>{});throw error;}})
  }),budget);
}

async function fetchBilibiliBatch(scope: import("../../core/cursor.js").ListScope,next:unknown,budget:Deadline,runtime:ListRuntime) {
      if(scope.kind==="trending"&&scope.partitionId===undefined){
        let page=1;
        if(next!==undefined){
          const value=next as {version?:number;page?:number};
          if(!value || typeof value!=="object" || value.version!==1||!Number.isSafeInteger(value.page)||(value.page??0)<2)throw new AppError("cursor_expired","热门原生续取信息无效");
          page=value.page!;
        }
        return loadPopularBatch(page,budget,runtime);
      }
      if(next!==undefined)throw new AppError("unsupported","该场景尚无已验证的跨批页面原生入口",{hint:"余项耗尽后不会重放前批；请从第一页重新读取"});
      if(scope.kind==="trending"&&scope.partitionId!==undefined)return loadChannelHeadCards(scope.partitionId,budget,runtime);
      if(scope.kind==="feed")return loadHomeFeed(budget,runtime);
      if(scope.kind==="partition"&&scope.partitionId!==undefined)return loadChannelFeed(scope.partitionId,budget,runtime);
      throw new AppError("unsupported","未支持的列表场景",{hint:"可用 trending / feed / partition"});
}
/** Fetch exactly one native batch under an explicit active account lease. */
export function listBilibiliBatchWithLease(scope: import("../../core/cursor.js").ListScope, next: unknown, runtime: ListRuntime, lease: SessionLease, deadline?: Deadline) {
  return guardedBilibiliBatch(lease, owner => listBilibiliBatchInner(scope, next, runtime, lease, owner, deadline));
}
/** @internal Caller must await this inner batch under the owner guard. */
export function listBilibiliBatchInner(scope: import("../../core/cursor.js").ListScope, next: unknown, runtime: ListRuntime, lease: SessionLease, owner: BilibiliBatchOwner, deadline?: Deadline) {
  return runBilibiliChild(owner, lease, async () => {
  if (scope.platform !== "bilibili") throw new AppError("invalid_argument", "平台不匹配");
  validateListOptions({kind:scope.kind, partitionId:scope.partitionId});
  const budget = deadline ?? new Deadline(runtime.timeout({kind:scope.kind, partitionId:scope.partitionId}));
  return fetchBilibiliBatch(scope,next,budget,runtime);
  });
}
