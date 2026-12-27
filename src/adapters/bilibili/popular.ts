import { AppError } from "../../core/errors.js";
import type { NativeListBatch } from "../../core/cursor.js";
import type { ContentItem, MediaStats } from "../../core/types.js";
import { unwrap, type BiliEnvelope } from "./parse.js";
import { observeLoginRequired } from "./login-observation.js";

function record(value:unknown):Record<string,unknown>{return value&&typeof value==="object"&&!Array.isArray(value)?value as Record<string,unknown>:{}}
const text=(value:unknown):string|undefined=>typeof value==="string"&&value.trim()?value:undefined;
const number=(value:unknown):number|undefined=>typeof value==="number"&&Number.isFinite(value)&&value>=0?value:undefined;
export async function parseObservedPopularResponse(envelope:unknown,page:number,onLoginRequired:()=>Promise<void>):Promise<NativeListBatch> {
  return observeLoginRequired(async () => parsePopularResponse(envelope,page), onLoginRequired);
}

export function parsePopularResponse(envelope:unknown,page:number,collectedAt=new Date().toISOString()):NativeListBatch {
  const data=record(unwrap(envelope as BiliEnvelope<unknown>,"全站热门"));
  if(!Array.isArray(data.list))throw new AppError("parse_failed","热门响应缺少 list 数组");
  if(data.no_more!==undefined&&typeof data.no_more!=="boolean")throw new AppError("parse_failed","热门 no_more 不是布尔值");
  const items:ContentItem[]=data.list.map((value:unknown,index:number)=>{
    const item=record(value),id=text(item.bvid);
    if(!id||!/^BV[0-9A-Za-z]{10}$/.test(id))throw new AppError("parse_failed", "热门第"+(index+1)+"项缺少合法BV身份；不会跳过条目");
    const title=text(item.title),author=text(record(item.owner).name),cover=text(item.pic),duration=number(item.duration),pub=number(item.pubdate),rawStats=record(item.stat);
    const stats:MediaStats={};
    for(const [from,to] of [["view","play"],["danmaku","danmaku"],["like","like"],["coin","coin"],["favorite","favorite"],["share","share"],["reply","reply"]] as const){const n=number(rawStats[from]);if(n!==undefined)stats[to]=n;}
    const date=pub!==undefined&&pub>0?new Date(pub*1000):undefined;
    return {id,platform:"bilibili",url:"https://www.bilibili.com/video/"+id+"/",...(title!==undefined?{title}:{}),...(author!==undefined?{author}:{}),...(cover?{coverUrl:cover.startsWith("//")?"https:"+cover:cover}:{}),...(date&&Number.isFinite(date.getTime())?{publishedAt:date.toISOString()}:{}),...(Object.keys(stats).length?{stats}:{}),video:duration!==undefined?{durationSec:duration}:{},raw:value};
  });
  const hasMore=typeof data.no_more==="boolean"?!data.no_more:null;
  return {items,batch:{index:page,size:items.length,source:"xhr",collectedAt,pageUrl:"https://www.bilibili.com/v/popular/all",tab:"综合热门",request:{path:"/x/web-interface/popular",parameters:{pn:String(page),ps:"20"}},platform:{pn:page,ps:20,...(data.no_more!==undefined?{no_more:data.no_more}:{})}},orderSource:"popular/all（综合热门，平台原序）",hasMore,...(hasMore!==false?{continuation:{version:1,page:page+1}}:{}),raw:envelope};
}
