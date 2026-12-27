/** Runs in the selected page. Bind the native tail row before choosing its
 * nearest scroll owner; navigation text is never evidence of a comment list. */
export function scrollDouyinCommentTail(input:{id:string;tailId:string;act:boolean}){
 const no=(reason:string)=>({ready:false,scrolled:false,reason});
 try{
  const u=new URL(location.href);
  if(u.origin!=='https://www.douyin.com'||!['/video/'+input.id,'/video/'+input.id+'/'].includes(u.pathname)||u.search||u.hash)return no('document-not-target');
  if(document.title.trim()==='验证码中间页')return no('observed-challenge');
  const own=(o:unknown,k:string):unknown=>{if(!o||typeof o!=='object')return;const d=Object.getOwnPropertyDescriptor(o,k);if(d&&!Object.hasOwn(d,'value'))throw Error('accessor');return d?.value;};
  const rows=Array.from(document.querySelectorAll<HTMLElement>('[data-e2e="comment-item"]'));
  if(rows.length>120)return no('row-budget');
  const matches=rows.filter(row=>{
   const keys=Object.getOwnPropertyNames(row);if(keys.length>256)throw Error('keys');
   const fibers=keys.filter(k=>k.startsWith('__reactFiber$'));if(fibers.length!==1)return false;
   const fiber=own(row,fibers[0]!);if(own(fiber,'stateNode')!==row)return false;
   const owner=own(fiber,'return'),info=own(own(owner,'memoizedProps'),'commentInfo');
   if(own(info,'cid')!==input.tailId)return false;
   for(const k of ['aweme_id','awemeId']){const value=own(info,k);if(value!==undefined&&value!==input.id)throw Error('video-conflict');}
   const reply=own(info,'reply_id');if(reply!==undefined&&reply!=='0')throw Error('not-root');
   return true;
  });
  if(matches.length!==1)return no(matches.length?'row-ambiguous':'tail-not-rendered');
  const row=matches[0]!,r=row.getBoundingClientRect();if(!row.isConnected||r.width<=0||r.height<=0)return no('tail-not-rendered');
  let container=row.parentElement;
  while(container&&!(container.clientHeight>100&&container.scrollHeight>container.clientHeight+30&&['auto','scroll'].includes(getComputedStyle(container).overflowY)))container=container.parentElement;
  if(!container)return no('scroll-owner-not-ready');
  if(input.act)container.scrollTop=container.scrollHeight;
  return {ready:true,scrolled:input.act,reason:'native-tail-scroll-owner'};
 }catch{return no('row-binding-unverified');}
}
