import {AppError} from '../../core/errors.js';
import {projectRedditClientEvidence} from './client-evidence.js';
/** Limited evidence mapper, not a browser reader or an implicit native next. */
export interface ObservedRedditNode { [key:string]:unknown; id?:string; nativePost?:string; nativeParent?:string; domAncestor?:string; targetMembership?:boolean; rendered?:boolean; textStatus?:'prefix'|'visible-complete'|'not-observed'; text?:string; textPrefix?:string }
export interface ObservedRedditRelation {position:number;id?:string;targetMembership:boolean;rendered:boolean;relation:'direct-reply'|'unknown';parentId?:string;textStatus:'prefix'|'visible-complete'|'not-observed';text?:string;raw:unknown}
const COMMENT=/^t1_[0-9a-z]{1,13}$/,POST=/^t3_[0-9a-z]{1,13}$/;
export function mapObservedRedditRelations(post:string,nodes:readonly ObservedRedditNode[]):ObservedRedditRelation[]{
 if(!POST.test(post)||!Array.isArray(nodes))throw new AppError('invalid_argument','Reddit DOM关系需要明确帖子与节点序列');
 const safe=projectRedditClientEvidence(nodes) as ObservedRedditNode[];
 const member=(n:ObservedRedditNode)=>n.targetMembership===true&&n.nativePost===post;
 const targetIds=new Set(safe.filter(n=>member(n)&&COMMENT.test(n.id??'')).map(n=>n.id));
  // Reconcile only known parent/ancestor claims for the same target native ID.
  // Absence is unknown, not a contradictory claim; keep every original slot.
  const claims=new Map<string,Set<string>>();
  for(const n of safe){
   if(!member(n)||!COMMENT.test(n.id??''))continue;
   const id=n.id!,parents=claims.get(id)??new Set<string>();claims.set(id,parents);
   for(const value of [n.nativeParent,n.domAncestor])if(typeof value==='string'&&(COMMENT.test(value)||POST.test(value)))parents.add(value);
  }
  const uncertain=new Set<string>(),parentById=new Map<string,string>();
  for(const[id,parents]of claims){
   if(parents.size>1){uncertain.add(id);continue;}
   const parent=parents.values().next().value;
   if(typeof parent==='string'&&COMMENT.test(parent))parentById.set(id,parent);
  }
  // A functional parent graph must not contain an ancestor cycle. Mark only
  // members of a proved cycle, never unrelated context or all descendants.
  const done=new Set<string>();
  for(const start of parentById.keys()){
   if(done.has(start))continue;
   const path:string[]=[],onPath=new Map<string,number>();let current:string|undefined=start;
   while(current!==undefined&&parentById.has(current)&&!done.has(current)){
    const repeated=onPath.get(current);
    if(repeated!==undefined){for(const id of path.slice(repeated))uncertain.add(id);break;}
    onPath.set(current,path.length);path.push(current);current=parentById.get(current);
   }
   for(const id of path)done.add(id);
  }

 return safe.map((n,position)=>{
  const id=typeof n.id==='string'&&COMMENT.test(n.id)?n.id:undefined;
  const targetMembership=member(n)&&id!==undefined;
  // Native reference AND actual composed ancestor must agree; display order,
  // missing parent, or membership alone never manufacture a root or a reply.
  const verified=targetMembership&&!uncertain.has(id!)&&typeof n.nativeParent==='string'&&COMMENT.test(n.nativeParent)&&n.nativeParent===n.domAncestor&&n.nativeParent!==id&&targetIds.has(n.nativeParent);
  const textStatus=n.rendered===true&&n.textStatus==='visible-complete'&&typeof n.text==='string'?'visible-complete':n.textStatus==='prefix'?'prefix':'not-observed';
  return {position,...(id?{id}:{}),targetMembership,rendered:n.rendered===true,relation:verified?'direct-reply':'unknown',...(verified?{parentId:n.nativeParent}:{}),textStatus,...(targetMembership&&textStatus==='visible-complete'?{text:n.text}:{}),raw:n};
 });
}
export function observedDirectReplies(rows:readonly ObservedRedditRelation[],parent:string):ObservedRedditRelation[]{
 if(!COMMENT.test(parent))throw new AppError('invalid_argument','Reddit指定父必须为t1');
 return rows.filter(row=>row.targetMembership&&row.rendered&&row.relation==='direct-reply'&&row.parentId===parent);
}
