import { z } from 'zod';
import { AppError } from '../../core/errors.js';
import type { ContentRef, ContentV2, DetailV2 } from '../../core/contract-v2.js';
import { boundedZhihuJson } from './caller-input.js';
import { classifyZhihuFailure } from './errors.js';
import { parseZhihuInput, zhihuUrl, type ZhihuRef } from './refs.js';
import { zhihuHtmlText } from './search.js';
import { zhihuPublicOutput } from './redaction.js';

/** Private pure mapping only. Native visibility flags are not independent permission/DOM proof. */
const metaSchema=z.object({pageUrl:z.string().min(1).max(8192),collectedAt:z.string().datetime({offset:true}),httpStatus:z.number().int().min(100).max(599)}).strict();
export type ZhihuDetailObservation=z.infer<typeof metaSchema>;
const isRecord=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v);
const invalid=(message:string):never=>{throw new AppError('invalid_argument',message);};
const failed=():never=>{throw new AppError('parse_failed','知乎状态未包含与请求及本次页面对应的正常目标实体；不猜删除/权限原因');};
const restrictionKeys=['visibleOnlyToAuthor','isPrivate','isPaid','is_paid','is_zhi_plus_content','drmProtected'] as const;
const restricted=(o:Record<string,unknown>)=>o.isVisible!==true||restrictionKeys.some(key=>Object.hasOwn(o,key)&&o[key]!==false);
function pageContext(meta:ZhihuDetailObservation):ZhihuRef{
 const parsed=metaSchema.safeParse(meta);if(!parsed.success||!Number.isFinite(Date.parse(meta.collectedAt)))return invalid('知乎详情观察metadata无效');
 let u:URL;try{u=new URL(meta.pageUrl);}catch{return invalid('知乎详情页面URL无效');}
 if(u.href!==meta.pageUrl||u.protocol!=='https:'||u.username||u.password||u.port||u.hash||u.search||!['https://www.zhihu.com','https://zhuanlan.zhihu.com'].includes(u.origin))return invalid('知乎详情来源超出已取证规范页面范围');
 const known=classifyZhihuFailure({status:meta.httpStatus,location:u.pathname});
 if(u.pathname==='/signin'||u.pathname==='/account/unhuman'){if(known)throw known;return failed();}
 if(meta.httpStatus!==200&&meta.httpStatus!==403){if(known)throw known;throw new AppError('unsupported','该document状态与详情表示组合尚未取证');}
 return parseZhihuInput({platform:'zhihu',id:u.href});
}
function questionId(o:Record<string,unknown>):string|undefined{if(!isRecord(o.question))return undefined;if(Object.hasOwn(o.question,'type')&&o.question.type!=='question')return invalid('回答原生所属关系显式type不是question');return typeof o.question.id==='string'&&/^[1-9][0-9]{0,19}$/.test(o.question.id)?o.question.id:undefined;}
export function zhihuDetailFromState(state:unknown,ref:ContentRef,meta:ZhihuDetailObservation,check:()=>void=()=>{}):DetailV2{
 check();const input=boundedZhihuJson({state,ref,meta},check) as {state:unknown;ref:ContentRef;meta:ZhihuDetailObservation};
 meta=input.meta;const target=parseZhihuInput(input.ref),page=pageContext(meta),material=input.state;
 if(!isRecord(material)||!isRecord(material.initialState)||!isRecord(material.initialState.entities))return failed();
 if(isRecord(material.error)&&typeof material.error.code==='number'){const e=classifyZhihuFailure({status:meta.httpStatus,body:JSON.stringify({error:{code:material.error.code}})});if(e)throw e;}
 const entities=material.initialState.entities,group=target.kind==='question'?'questions':target.kind==='answer'?'answers':'articles',collection=entities[group];
 const native=isRecord(collection)?collection[target.nativeId]:undefined;
 if(!isRecord(native)||native.type!==target.kind||native.id!==target.nativeId)return failed();
 const q=target.kind==='answer'?questionId(native):undefined;
 if(target.kind==='answer'&&q&&isRecord(entities.questions)){const parent=entities.questions[q];if(isRecord(parent)&&(Object.hasOwn(parent,'id')&&parent.id!==q||Object.hasOwn(parent,'type')&&parent.type!=='question'))return invalid('父问题实体字典身份/type与回答原生关系矛盾');}
 if(target.kind==='question'){if(!(page.kind==='question'&&page.nativeId===target.nativeId||page.kind==='answer'&&page.questionId===target.nativeId))return invalid('问题目标与页面上下文不一致');}
 else if(target.kind==='answer'){if(!q||!(page.kind==='answer'&&page.nativeId===target.nativeId&&page.questionId===q||page.kind==='question'&&page.nativeId===q)||target.questionId&&target.questionId!==q)return invalid('回答目标/原生所属问题与本次页面不一致');}
 else if(page.kind!=='article'||page.nativeId!==target.nativeId)return invalid('文章目标与本次页面不一致');
 if(restricted(native))throw new AppError('unsupported','该实体缺少已取证正常可见标记或有已知受限标记；不输出隐藏正文',{hint:'调用方须在授权正常免费可见范围重新取得原料，不绕过登录/付费/私密/DRM边界'});
 const item:ContentV2={ref:target.ref,type:target.kind==='article'?'article':'text',raw:native};
 const link=zhihuUrl({...target,...(target.kind==='answer'?{questionId:q}:{})});if(link)item.url=link;
 if(typeof native.title==='string'&&native.title)item.title=zhihuHtmlText(native.title,check);
 const body=target.kind==='question'?native.detail:native.content;if(typeof body==='string')item.text=zhihuHtmlText(body,check);
 if(isRecord(native.author)&&typeof native.author.name==='string'&&native.author.name)item.author=native.author.name;
 const created=target.kind==='answer'?native.createdTime:native.created;if(typeof created==='number'&&Number.isFinite(created)&&created>0){const d=new Date(created*1000);if(!Number.isNaN(d.getTime()))item.publishedAt=d.toISOString();}
 const stats=Object.fromEntries([['like',native.voteupCount],['reply',native.commentCount],['favorite',native.favlistsCount],['play',native.visitCount]].filter(([,n])=>typeof n==='number'&&Number.isSafeInteger(n)&&n>=0));if(Object.keys(stats).length)item.stats=stats;
 const omitted:unknown[]=[];const context:Record<string,unknown>={};
 for(const key of ['questions','answers','articles']){const values=entities[key];if(!isRecord(values))continue;context[key]=Object.fromEntries(Object.entries(values).map(([id,value])=>{if(isRecord(value)&&restricted(value)){omitted.push({group:key,id,reason:'normal visibility unproven or restricted; body not returned'});return[id,{...(typeof value.id==='string'?{id:value.id}:{}),...(typeof value.type==='string'?{type:value.type}:{}),observedRestrictionFlags:Object.fromEntries(['isVisible',...restrictionKeys].filter(k=>typeof value[k]==='boolean').map(k=>[k,value[k]])),bodyOmitted:true}];}return[id,value];}));}
 check();return zhihuPublicOutput({contractVersion:2,operation:'detail',item,source:{method:'page_state',pageUrl:meta.pageUrl,collectedAt:meta.collectedAt,limitations:[
 '只映射调用方提供的task实体与原生父子上下文，不是完整页面/原平台JSON；account/env/其它state未进入返回。',
 'document HTTP'+meta.httpStatus+'与实际实体分别表达，不因403抹掉已取得实体，也不因富state/isVisible认定全部权限/全文实际可见。',
 '正文为已提供HTML的惰性文本派生，原字段保留；native contentNeedTruncated/isVisible仅原始事实，公开验收仍需同次DOM实际可见范围核对。',
 '实体字典次序不是原生回答列表排序；不推断未取得上下文/隐藏部分，不自动展开或访问其它目标。',
 ...(omitted.length?['受限或缺少正常可见标记的上下文实体仅保留身份与省略说明，不输出其正文。']:[]),
 ]},raw:{kind:'task-entity-business-projection',observation:{httpStatus:meta.httpStatus},target:{kind:target.kind,id:target.nativeId,...(q?{questionId:q}:{})},entities:context,omittedContext:omitted}}) as DetailV2;
}
