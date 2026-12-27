import {AppError} from '../../core/errors.js';
import type {ContentRef,ContentV2,DetailV2} from '../../core/contract-v2.js';
import {z} from 'zod';
import {boundedZhihuJson,zhihuDomValueSchema} from './caller-input.js';
import {parseZhihuInput,zhihuUrl} from './refs.js';
import {zhihuPublicOutput} from './redaction.js';
const metaSchema=z.object({pageUrl:z.string().min(1).max(8192),collectedAt:z.string().datetime({offset:true})}).strict();
const invalid=(message:string):never=>{throw new AppError('invalid_argument',message);};
/** Actual visible DOM projection, never a native platform JSON or independent permission attestation. */
export function zhihuDetailFromDom(value:unknown,ref:ContentRef,meta:{pageUrl:string;collectedAt:string},check:()=>void=()=>{}):DetailV2{
 check();const input=boundedZhihuJson({value,ref,meta},check) as {value:unknown;ref:ContentRef;meta:unknown};
 const validated=metaSchema.safeParse(input.meta);if(!validated.success)return invalid('DOM实体metadata无效');meta=validated.data;
 const parsed=zhihuDomValueSchema.safeParse(input.value);if(!parsed.success)return invalid('DOM实体投影字段/主体无效');const d=parsed.data;
 let pageUrl:URL;try{pageUrl=new URL(meta.pageUrl);}catch{return invalid('DOM实体页面URL无效');}
 if(pageUrl.href!==meta.pageUrl||pageUrl.username||pageUrl.password||pageUrl.port||pageUrl.search||pageUrl.hash) return invalid('DOM实体只支持已取证的规范目标页面');
 const doc=d.observation?.document;
 if(doc&&(doc.url!==meta.pageUrl||Date.parse(doc.observedAt)>Date.parse(meta.collectedAt)))return invalid('DOM document事实与当前页面/采集时间不一致，不挪旧响应');
 const requested=parseZhihuInput(input.ref),page=parseZhihuInput({platform:'zhihu',id:meta.pageUrl});
 if(!['question','article'].includes(requested.kind)||d.subject.kind!==requested.kind)throw new AppError('unsupported','DOM仅支持已验证的问题和文章主体');
 if(d.subject.nativeId!==requested.nativeId||page.kind!==requested.kind||page.nativeId!==requested.nativeId)return invalid('DOM主体、目标引用和实际页面ID/type不一致');
 const binding=requested.kind==='article'?'canonical-article-title-unique-richtext':'canonical-question-url-title-unique-richtext';
 if(d.observation?.binding!==undefined&&d.observation.binding!==binding)return invalid('DOM绑定说明与目标类型不一致');
 if(requested.kind==='article'&&(d.observation?.binding!==binding||d.observation.normalFreeVisible!==true||d.observation.clipped!==false||d.observation.restricted!==false))throw new AppError('unsupported','文章DOM需要明确主体绑定和正常可见、未裁切、未受限的观察');
 if(d.observation?.restricted===true||d.observation?.clipped===true||d.observation?.normalFreeVisible===false)throw new AppError('unsupported','DOM观测有已知受限/clip或非正常免费可见状态，不输出该正文',{hint:'调用方只能在授权正常免费可见范围取新原料，不绕登录/付费/私密/DRM'});
 for(const link of [...(d.links??[]).map(l=>l.href),...(d.media??[]).map(m=>m.url)]){let u:URL;try{u=new URL(link);}catch{return invalid('DOM链接/媒体提示目标不是可核验的URL');}if(!['https:','http:'].includes(u.protocol)||u.username||u.password||[...u.searchParams.keys()].some(k=>/cookie|authorization|csrf|token|ticket|signature|session|zse/i.test(k)))throw new AppError('unsupported','DOM目标含危险协议/账号凭据或未验证访问参数；不执行或改写为假可用URL');}
 const item:ContentV2={ref:requested.ref,type:requested.kind==='article'?'article':'text',text:d.text,raw:{kind:'caller-dom-task-projection',value:d}};const url=zhihuUrl(requested);if(url)item.url=url;
 if(d.title!==undefined)item.title=d.title;if(d.readMetadata?.author!==undefined)item.author=d.readMetadata.author;if(d.readMetadata?.publishedAt!==undefined)item.publishedAt=d.readMetadata.publishedAt;if(d.readMetadata?.stats!==undefined)item.stats=d.readMetadata.stats;
 check();return zhihuPublicOutput({contractVersion:2,operation:'detail',item,source:{method:'dom',pageUrl:meta.pageUrl,collectedAt:meta.collectedAt,limitations:['正文为调用方实际DOM plain投影，原字符串不按HTML执行/重写；不是平台原生JSON/完整页面。','没有提供的标题/作者/绝对时间/统计/原生字段不补；不以正文截标题，不以父Q标题造回答标题。','正文链接/媒体提示按输入原顺序保存于raw，仅数据不执行，不把提示提升为已验证附件或头像媒体。','DOM排版/HTML格式/不可见节点/未取得原生业务上下文已损失；未确认原生描述/编辑内容未包含，不能用这个表示证明其可见。','主体/可见性/绑定/展开与document事实均为调用方声明，服务器不独立认证浏览器/权限/同次性；没有对应HTTP响应不填0/200。']},raw:{kind:'caller-dom-task-projection',value:d,sourceRole:'dom not native state'}}) as DetailV2;
}
