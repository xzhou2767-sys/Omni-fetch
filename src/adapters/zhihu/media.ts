import {AppError} from '../../core/errors.js';
import type {Attachment,ContentRef,MediaV2} from '../../core/contract-v2.js';
import {zhihuDetailFromState,type ZhihuDetailObservation} from './detail.js';
import {parseZhihuInput} from './refs.js';
import {zhihuPublicOutput} from './redaction.js';
import { zhihuDetailFromDom } from './dom.js';
import type { ZhihuDomValue } from './caller-input.js';

/** The caller samples body media in DOM order after binding the normal visible article. */
export function zhihuMediaFromDom(value: unknown, ref: ContentRef, meta: { pageUrl: string; collectedAt: string }, check: () => void = () => {}): MediaV2 {
 const detail = zhihuDetailFromDom(value, ref, meta, check);
 const target = parseZhihuInput(detail.item.ref);
 if (target.kind !== 'article') throw new AppError('unsupported', '正文媒体DOM只验证文章');
 const projection = (detail.raw as { value: ZhihuDomValue }).value;
 if (!projection.media) throw new AppError('invalid_argument', '媒体DOM必须明确提供有序media数组');
 const videoKeys = new Set(['auth_key', 'bu', 'c', 'disable_local_cache', 'expiration', 'f', 'pu', 'v', 'pp', 'pf', 'pt']);
 const imageHosts = new Set(['pica.zhimg.com', 'picx.zhimg.com', 'pic1.zhimg.com', 'pic2.zhimg.com', 'pic3.zhimg.com', 'pic4.zhimg.com']);
 const attachments: Attachment[] = [];
 for (const [position, media] of projection.media.entries()) {
  check();
  const url = new URL(media.url);
  if (media.role !== 'body' || !['image', 'video'].includes(media.type)) throw new AppError('unsupported', '文章媒体DOM只接已验证的正文图片或视频');
  if (url.href !== media.url || url.protocol !== 'https:' || url.username || url.password || url.port || media.url.includes('#')) throw new AppError('unsupported', '正文媒体需要规范HTTPS候选');
  const keys = [...url.searchParams.keys()];
  const image = media.type === 'image' && imageHosts.has(url.hostname) && /^\/v2-[a-f0-9]{16,64}_(?:1440w|b)\.jpg$/.test(url.pathname) && keys.length === 0;
  const video = media.type === 'video' && url.hostname === 'vdn3.vzuu.com' && /^\/HD\/[A-Za-z0-9_-]+\.mp4$/.test(url.pathname)
   && keys.every(key => videoKeys.has(key)) && new Set(keys).size === keys.length
   && Boolean(url.searchParams.get('auth_key')) && Boolean(url.searchParams.get('expiration'));
  if (!image && !video) throw new AppError('unsupported', '正文媒体的主机、路径或查询超出已验证候选范围');
  attachments.push({
   type: media.type,
   url: media.url,
   raw: { role: 'article-body-dom', position, observation: media, validation: 'representative 2048-byte JPEG/MP4 prefixes verified separately; this import performs no media request' },
  });
 }
 check();
 return zhihuPublicOutput({
  contractVersion: 2, operation: 'resolve_media', ref: target.ref, attachments,
  source: { method: 'dom', pageUrl: meta.pageUrl, collectedAt: meta.collectedAt, limitations: [
   '候选来自调用方明确绑定的正常文章正文DOM，保留输入顺序与重复。所给观察和同次性由调用方声明。',
   '正文图像与视频元素独立于文章封面、播放器封面及商品卡片图片。DOM属性中的原生标记保留在raw，未证明附件身份时省略ref。',
   '视频auth_key等为同页播放定位参数，原样保留。有效期按实际服务行为决定。该调用不请求、择优或下载媒体。',
   '动图播放器当前显示的静态预览以其实际URL交付，原GIF文件的读取另行验证。',
   '代表图片与视频各核验2048字节，分别HTTP206、image/jpeg与video/mp4。正文视频的整段播放与完整传输未验证。',
  ] },
  raw: { kind: 'caller-dom-body-media', value: projection },
 }) as MediaV2;
}

/** Private candidate mapping after explicit real owner-field and 2048-byte image-prefix evidence. */
export function zhihuMediaFromState(state:unknown,ref:ContentRef,meta:ZhihuDetailObservation,check:()=>void=()=>{}):MediaV2{
 const detail=zhihuDetailFromState(state,ref,meta,check),target=parseZhihuInput(ref);
 if(target.kind!=='article')throw new AppError('unsupported','当前私有媒体方法只取证文章原生封面，正文图片/视频尚未验证，不使用推荐或头像补齐');
 const raw=detail.item.raw as Record<string,unknown>,attachments:Attachment[]=[];
 for(const [field,value]of Object.entries(raw)){check();if(!['imageUrl','titleImage'].includes(field)||typeof value!=='string'||!value)continue;
  let url:URL;try{url=new URL(value);}catch{throw new AppError('parse_failed','文章封面原生URL无效');}
  if(url.href!==value||url.protocol!=='https:'||url.username||url.password||url.port||url.hash||!['pica.zhimg.com','picx.zhimg.com'].includes(url.hostname)||!/^\/v2-[a-f0-9]{32}_720w\.jpg$/.test(url.pathname)||[...url.searchParams.keys()].some(k=>k!=='source')||[...url.searchParams.keys()].length>1)throw new AppError('unsupported','该媒体URL来源/定位参数超出已取证静态封面样本，不访问、不换源');
  attachments.push({type:'image',url:value,raw:{role:'native-article-cover-candidate',nativeField:field,...(typeof raw.imageWidth==='number'&&Number.isSafeInteger(raw.imageWidth)&&raw.imageWidth>=0?{nativeImageWidth:raw.imageWidth}:{}),...(typeof raw.imageHeight==='number'&&Number.isSafeInteger(raw.imageHeight)&&raw.imageHeight>=0?{nativeImageHeight:raw.imageHeight}:{}),validation:'this call makes no media request; real sample prefix separately verified',nativeAttachmentId:'not provided; no ref fabricated'}});
 }
 check();return zhihuPublicOutput({contractVersion:2,operation:'resolve_media',ref:target.ref,attachments,source:{...detail.source,limitations:[...(detail.source.limitations??[]),'这里只是该文章原生封面元数据，非头像/普通外链、非正文图集顺序，也不声称整篇所有媒体已取得。','保留输入字段次序和重复候选，不择优、不下载；没有原生附件ID所以不生成附件ref。','同一真实样本两CDN均匿名Range0-2047返回206、2048字节PNG；URI虽.jpg，不按后缀或历史观察给本次mime填值。','验证时使用过原文章Referer但未证明必要；不跨域传Cookie/Authorization，不承诺新候选有效性/完整播放。','该page_state入口只交付原生封面，正文媒体使用已验证的DOM输入。无封面字段时不能推定正文无媒体。']},raw:{kind:'task-article-native-cover-projection',entity:raw,observation:{httpStatus:meta.httpStatus},candidateFields:attachments.map((a,i)=>({position:i,field:(a.raw as Record<string,unknown>).nativeField})),selection:'none',scope:'native article cover only; no body/avatar link promotion'}}) as MediaV2;
}
