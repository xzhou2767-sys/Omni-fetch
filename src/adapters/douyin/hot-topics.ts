import type {PositionV2} from '../../core/contract-v2.js';
import {AppError} from '../../core/errors.js';
/** Actual 2026-11-07 page-owned hot/search/list response. These are topics, NOT
 * video search results or native aweme IDs. No sorting, deduplication or paging. */
export function parseDouyinHotTopics(input:unknown):{positions:PositionV2[];limitations:string[]}{
  if(!input||typeof input!=='object'||Array.isArray(input))throw new AppError('parse_failed','抖音热词响应结构未知');
  const page=input as Record<string,unknown>;
  const data=page.data as Record<string,unknown>|null;
  if(page.status_code!==0||!data||typeof data!=='object'||!Array.isArray(data.word_list))throw new AppError('parse_failed','抖音热词响应未提供同次 word_list，不能当空列表');
  const limitations:string[]=[];
  const positions:PositionV2[]=data.word_list.map((native,index)=>{
    if(!native||typeof native!=='object'||Array.isArray(native))return {kind:'other',raw:{nodeType:'unknown_hot_slot',native}};
    const node=native as Record<string,unknown>;
    const id=typeof node.sentence_id==='string'&&node.sentence_id.length>0?node.sentence_id:undefined;
    if(!id)limitations.push('native_topic_identity_not_observed:word_list['+index+'].sentence_id');
    return {kind:'other',raw:{nodeType:'hot_search_topic',...(id?{topicRef:{platform:'douyin',type:'hot_search_topic',id}}:{}),native}};
  });
  return {positions,limitations};
}
