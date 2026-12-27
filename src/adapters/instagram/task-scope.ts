import { AppError } from '../../core/errors.js';
export interface InstagramTaskDescriptor { documentUrl: string; readFamily: 'post-state' | 'topic-list' | 'keyword-serp' }
export interface InstagramReadScope extends InstagramTaskDescriptor { code?: string; topic?: string; keyword?: string; mediaPk?: string }
export function instagramTaskScope(input: InstagramTaskDescriptor): InstagramReadScope {
  if (!input || typeof input !== 'object' || Object.keys(input).some(k => !['documentUrl','readFamily'].includes(k))) throw new AppError('invalid_argument','Instagram 需要明确的code-only任务范围');
  let u: URL; try { u = new URL(input.documentUrl); } catch { throw new AppError('invalid_argument','Instagram 任务document无效'); }
  if (u.origin !== 'https://www.instagram.com' || u.username || u.password || u.hash) throw new AppError('invalid_argument','Instagram 任务document不在已证origin范围');
  const post = /^\/(?:p|reel)\/([A-Za-z0-9_-]{5,64})\/$/.exec(u.pathname);
  const topic = /^\/popular\/([A-Za-z0-9._-]{1,128})\/$/.exec(u.pathname);
  if (input.readFamily === 'post-state' && post && !u.search) return {...input,documentUrl:u.href,code:post[1]};
  if (input.readFamily === 'topic-list' && topic && !u.search) return {...input,documentUrl:u.href,topic:topic[1]};
  const query = u.searchParams.get('q');
  if (input.readFamily === 'keyword-serp' && u.pathname === '/explore/search/keyword/' && query?.trim() && query.length <= 256 && [...u.searchParams.keys()].every(k=>k==='q') && u.searchParams.getAll('q').length===1) return {...input,documentUrl:u.href,keyword:query};
  throw new AppError('unsupported','Instagram 未声明该document/read族为任务范围；不以任意GET当只读');
}
export function inferInstagramTask(url: string): InstagramReadScope {
  let u: URL; try {u=new URL(url);}catch{throw new AppError('invalid_argument','Instagram 任务URL无效');}
  const readFamily = u.pathname.startsWith('/popular/') ? 'topic-list' : u.pathname === '/explore/search/keyword/' ? 'keyword-serp' : 'post-state';
  return instagramTaskScope({documentUrl:url,readFamily});
}
export class InstagramTaskPolicy {
  scope?: InstagramReadScope;
  private readonly provenCommentParents = new Set<string>();
  private observedRootContinuation?: string;
  private readonly signedRootContinuations = new Set<string>();
  private readonly signedParentContinuations = new Map<string, Set<string>>();
  private documentRequest?: object;
  private documentFrame?: object;
  private loaders = 0;
  private readonly loaderRequests = new WeakSet<object>();
  constructor(input?: InstagramTaskDescriptor) { if(input)this.scope=instagramTaskScope(input); }
  /** The owning page binds its main frame before any task navigation. */
  bindDocumentFrame(frame: object): void {
    if (!frame || typeof frame !== 'object' || this.documentFrame && this.documentFrame !== frame) throw new AppError('invalid_argument', 'Instagram 任务页面主 frame 不一致');
    this.documentFrame = frame;
  }
  bind(url: string): void { const next=inferInstagramTask(url);if(this.scope&&this.scope.documentUrl!==next.documentUrl)throw new AppError('invalid_argument','Instagram 不允许在同任务切换document/scope');this.scope??=next; }
  ownsDocumentRequest(request: unknown): boolean { return request !== undefined && request === this.documentRequest; }
  /** Trusted adapter code only, after loading the same identity/post proof from
   * an authenticated F03 snapshot. This permits one comment query on the keyword
   * shell; it never grants a post navigation or arbitrary GraphQL operation. */
  bindSnapshotCommentTarget(code: string, mediaPk: string, parentIds: readonly string[]): void {
    if (!this.scope || this.scope.readFamily !== 'keyword-serp' || !/^[A-Za-z0-9_-]{5,64}$/.test(code) ||
        typeof mediaPk !== 'string' || !mediaPk || mediaPk.length > 256 ||
        (this.scope.code !== undefined && this.scope.code !== code) || (this.scope.mediaPk !== undefined && this.scope.mediaPk !== mediaPk) ||
        !Array.isArray(parentIds) || parentIds.length > 1000 || parentIds.some(id => typeof id !== 'string' || !id || id.length > 256)) throw new AppError('invalid_argument', 'Instagram 评论目标缺少同代次快照证据');
    this.scope.code = code; this.scope.mediaPk = mediaPk;
    for (const id of parentIds) this.provenCommentParents.add(id);
  }
  /** Internal callers must derive these roots from the same verified post response.
   * A caller-provided parent identifier alone never grants a reply request. */
  bindPostCommentRoots(code: string, mediaPk: string, parentIds: readonly string[], rootContinuation?: string): void {
    if (!this.scope || this.scope.readFamily !== 'post-state' || this.scope.code !== code ||
        typeof mediaPk !== 'string' || !mediaPk || mediaPk.length > 256 ||
        (this.scope.mediaPk !== undefined && this.scope.mediaPk !== mediaPk) ||
        !Array.isArray(parentIds) || parentIds.some(id => typeof id !== 'string' || !id || id.length > 256) ||
        (rootContinuation !== undefined && (typeof rootContinuation !== 'string' || !rootContinuation || rootContinuation.length > 65536 ||
          (this.observedRootContinuation !== undefined && this.observedRootContinuation !== rootContinuation)))) {
      throw new AppError('invalid_argument', 'Instagram 评论父节点证据与当前帖子不一致');
    }
    this.scope.mediaPk = mediaPk;
    for (const id of parentIds) this.provenCommentParents.add(id);
    if (rootContinuation !== undefined) this.observedRootContinuation = rootContinuation;
  }
  /** Trusted adapter code binds a continuation already loaded from the F03
   * snapshot for this exact post scope; later native batches cannot equal the
   * fresh SSR head. Direct adapter callers are trusted code, not public input. */
  bindSnapshotRootContinuation(after: unknown): void {
    if (typeof after !== 'string' || !after || after.length > 65536 || this.signedRootContinuations.size >= 8) throw new AppError('invalid_argument', 'Instagram 续取定位不属于当前帖子范围');
    this.signedRootContinuations.add(after);
  }
  /** A continuation already issued for this exact parent on this post. The first
   * reply batch does not use it; a foreign parent or cursor stays unbound. */
  bindSnapshotParentContinuation(parentId: unknown, after: unknown): void {
    if (typeof parentId !== 'string' || !this.provenCommentParents.has(parentId) || typeof after !== 'string' || !after || after.length > 65536) {
      throw new AppError('invalid_argument', 'Instagram 父回复续取定位不属于当前父评论');
    }
    const existing = this.signedParentContinuations.get(parentId) ?? new Set<string>();
    if (!existing.has(after) && existing.size >= 8) throw new AppError('invalid_argument', 'Instagram 父回复续取定位不属于当前父评论');
    existing.add(after);
    this.signedParentContinuations.set(parentId, existing);
  }
  hasObservedRootContinuation(value: unknown): boolean { return typeof value === 'string' && (value === this.observedRootContinuation || this.signedRootContinuations.has(value)); }
  hasObservedParentContinuation(parentId: unknown, after: unknown): boolean {
    return typeof parentId === 'string' && typeof after === 'string' && (this.signedParentContinuations.get(parentId)?.has(after) ?? false);
  }
  general(url: string, method: string, type: string, request?: object): boolean {
    if(!this.scope||method!=='GET')return false;let u:URL;try{u=new URL(url);}catch{return false;}
    if(u.protocol!=='https:'||u.port||u.username||u.password)return false;
    if(type==='document'){
      if(u.href!==this.scope.documentUrl||!request)return false;
      if(this.documentFrame){
        try { const scoped=request as {frame?:()=>unknown;isNavigationRequest?:()=>boolean};if(typeof scoped.frame!=='function'||scoped.frame()!==this.documentFrame||typeof scoped.isNavigationRequest==='function'&&!scoped.isNavigationRequest())return false; }
        catch{return false;}
      }
      if(this.documentRequest&&this.documentRequest!==request)return false;
      this.documentRequest=request;return true;
    }
    const cdn=u.hostname==='static.cdninstagram.com'||u.hostname.endsWith('.cdninstagram.com')||u.hostname.endsWith('.fbcdn.net');
    const path=/^\/(?:rsrc[.]php|rsrc-translations[.]php)(?:\/|$)/.test(u.pathname);
    if(['script','stylesheet'].includes(type)&&(cdn||u.origin==='https://www.instagram.com')&&(path||u.pathname.startsWith('/static/')))return true;
    if(cdn&&['xhr','fetch'].includes(type)&&path)return true;
    if(u.origin==='https://www.instagram.com'&&['/ajax/bootloader-endpoint','/ajax/bootloader-endpoint/'].includes(u.pathname)&&['xhr','fetch'].includes(type)){
      const modules=u.searchParams.get('nb_modules');const keys=[...u.searchParams.keys()];
      if(modules&&modules.length<=16384&&keys.every(k=>k.startsWith('__')||['nb_modules','dpr','fb_dtsg_ag','jazoest','lsd'].includes(k))){if(request&&this.loaderRequests.has(request))return true;if(this.loaders<2){this.loaders++;if(request)this.loaderRequests.add(request);return true;}}
    }
    return false;
  }
  graphql(name: string | null | undefined, variables: unknown): boolean {
    if(!this.scope||!variables||typeof variables!=='object'||Array.isArray(variables))return false;const v=variables as Record<string,unknown>;
    if(this.scope.readFamily==='keyword-serp' && name==='PolarisKeywordSearchExplorePageRelayQuery')return v.query===this.scope.keyword;
    if(this.scope.readFamily==='topic-list')return name==='PolarisLoggedOutPopularSearchPagePaginationQuery'&&v.keyword===this.scope.topic;
    if(typeof this.scope.mediaPk!=='string')return false;
    // Anonymous root pagination keeps its proven logged-out template. The logged-in
    // root pagination and child-reply queries were verified as read-only query modules
    // on the current page (operationKind==='query'); root binds media_id, while child
    // requests require a parent already observed in the same post's root connection.
    if(name==='PolarisLoggedOutDesktopWWWPostCommentsPaginationQuery'||name==='PolarisPostCommentsPaginationQuery')return v.media_id===this.scope.mediaPk;
    if(name==='PolarisPostChildCommentsQuery')return typeof v.parent_comment_id==='string'&&this.provenCommentParents.has(v.parent_comment_id);
    return false;
  }
}
