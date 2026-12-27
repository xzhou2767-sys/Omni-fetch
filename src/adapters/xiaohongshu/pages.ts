/** Mapping of restricted, real 2026-11-06 native search/comment payloads. */
import type {Attachment,CommentRef,CommentV2,ContentRef,ContentV2,PositionV2} from '../../core/contract-v2.js';
import {AppError} from '../../core/errors.js';import {redactAccessTokens,type XhsLimitation} from './content.js';
const obj=(v:unknown):Record<string,unknown>=>v&&typeof v==='object'&&!Array.isArray(v)?v as Record<string,unknown>:{};
const str=(v:unknown)=>typeof v==='string'&&v.length>0?v:undefined;
const number=(v:unknown):number|undefined=>typeof v==='number'&&Number.isSafeInteger(v)&&v>=0?v:typeof v==='string'&&/^[0-9]{1,15}$/.test(v)&&Number.isSafeInteger(Number(v))?Number(v):undefined;
const id=(v:unknown):v is string=>typeof v==='string'&&/^[0-9a-f]{24}$/.test(v);
export function xhsBusinessJson(value:unknown):unknown {
 const limitations:XhsLimitation[]=[];const result=redactAccessTokens(value,limitations,'native');
 const data=obj(obj(result).data);if(Object.hasOwn(data,'user_id'))delete data.user_id;
 return result;
}
export function xhsApiData(value:unknown):Record<string,unknown>{const x=obj(value);if(x.success!==true||x.code!==0||!x.data||typeof x.data!=='object'||Array.isArray(x.data))throw new AppError('parse_failed','小红书原生响应未给出成功业务数据；不推断未登录/删除/空列表');return x.data as Record<string,unknown>;}
function image(item:unknown):Attachment{const x=obj(item);const list=Array.isArray(x.info_list)?x.info_list:Array.isArray(x.infoList)?x.infoList:[];const preferred=list.find(v=>obj(v).image_scene==='WB_DFT'||obj(v).imageScene==='WB_DFT');const url=str(x.url_default)??str(x.urlDefault)??str(obj(preferred).url)??str(obj(list[0]).url)??str(x.url_pre)??str(x.url);return {type:'image',...(url?{url}:{}),raw:item};}
export function parseXhsSearch(value:unknown):{positions:PositionV2[];hasMore:boolean|null}{
 const data=xhsApiData(value);if(!Array.isArray(data.items))throw new AppError('parse_failed','小红书搜索 items 未取得；不当作空列表');
 const positions=data.items.map((raw):PositionV2=>{const x=obj(raw),card=obj(x.note_card);const safe=xhsBusinessJson(raw);
  if(x.model_type!=='note'||!id(x.id)||!card.type)return {kind:'other',raw:safe};
  const ref={platform:'xiaohongshu',id:x.id},user=obj(card.user),stats=obj(card.interact_info),cover=obj(card.cover);const item:ContentV2={ref,type:card.type==='normal'?'image':card.type==='video'?'video':'unknown',url:'https://www.xiaohongshu.com/explore/'+ref.id,raw:safe};
  const title=str(card.display_title),author=str(user.nickname)??str(user.nick_name),coverUrl=str(cover.url_default)??str(cover.url_pre);if(title)item.title=title;if(author)item.author=author;if(coverUrl)item.coverUrl=coverUrl;
  const mapped=Object.fromEntries([['like',stats.liked_count],['favorite',stats.collected_count],['reply',stats.comment_count],['share',stats.shared_count]].map(([k,v])=>[k,number(v)]).filter(([,v])=>v!==undefined));if(Object.keys(mapped).length)item.stats=mapped;
  if(Array.isArray(card.image_list))item.attachments=card.image_list.map(image);
  return {kind:'content',item};
 });return {positions,hasMore:typeof data.has_more==='boolean'?data.has_more:null};
}
export function normalizeXhsParent(parent:CommentRef,content:ContentRef):CommentRef{
 const seen=new Set<object>(),ids=new Set<string>();let p:CommentRef|undefined=parent,depth=0;
 while(p){if(typeof p!=='object'||Array.isArray(p)||seen.has(p)||++depth>16||p.platform!=='xiaohongshu'||!id(p.id)||ids.has(p.id)||p.content?.platform!==content.platform||p.content?.id!==content.id)throw new AppError('invalid_argument','小红书父评论引用或所属笔记不一致');seen.add(p);ids.add(p.id);p=p.parent;}
 if(parent.parent)throw new AppError('unsupported','小红书仅验证已观察的顶层父评论线程，不将引用用户当父评论');
 return {platform:'xiaohongshu',id:parent.id,content};
}
export function parseXhsComment(raw:unknown,content:ContentRef,thread?:CommentRef):CommentV2{
 const c=obj(raw);if(!id(c.id)||c.note_id!==content.id)throw new AppError('parse_failed','小红书评论ID或所属笔记与本次来源不一致');
 const ref:CommentRef={platform:'xiaohongshu',id:c.id,content};const target=obj(c.target_comment);
 if(thread&&id(target.id)){ref.parent={platform:'xiaohongshu',id:target.id,content,...(target.id!==thread.id?{parent:thread}:{})};}
 const item:CommentV2={ref,raw:xhsBusinessJson(raw)};const text=str(c.content),author=str(obj(c.user_info).nickname);if(text)item.text=text;if(author)item.author=author;
 if(typeof c.create_time==='number'&&Number.isFinite(c.create_time)&&c.create_time>0){const time=new Date(c.create_time);if(Number.isFinite(time.getTime()))item.publishedAt=time.toISOString();}
 if(Array.isArray(c.pictures)&&c.pictures.length)item.attachments=c.pictures.map(image);
 return item;
}
export function parseXhsComments(value:unknown,content:ContentRef,parent?:CommentRef,previews:unknown[]=[]):{comments:CommentV2[];nativeHasMore:boolean|null;cursor?:string}{
 const data=xhsApiData(value);if(!Array.isArray(data.comments))throw new AppError('parse_failed','小红书评论 comments 未取得；不当作空列表');
 return {comments:[...previews,...data.comments].map(c=>parseXhsComment(c,content,parent)),nativeHasMore:typeof data.has_more==='boolean'?data.has_more:null,...(str(data.cursor)?{cursor:str(data.cursor)}:{})};
}
export function historicalXhsRootSeed(root:unknown):unknown{return {success:true,code:0,msg:'historical target-parent context only',data:{comments:[root],cursor:'',has_more:false}};}
