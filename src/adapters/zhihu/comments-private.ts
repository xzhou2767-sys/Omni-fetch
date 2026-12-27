import { z } from 'zod';
import { AppError } from '../../core/errors.js';
import type { CommentRef, CommentV2, CommentsV2, ContentRef } from '../../core/contract-v2.js';
import { boundedZhihuJson, ZHIHU_RESPONSE_URL_MAX_CHARS, ZHIHU_INPUT_LIMITS } from './caller-input.js';
import { classifyZhihuFailure } from './errors.js';
import { normalizeZhihuParent, parseZhihuInput } from './refs.js';
import { zhihuHtmlText } from './search.js';
import { zhihuPublicOutput } from './redaction.js';

const metadata = z.object({ pageUrl: z.string().min(1).max(8192), responseUrl: z.string().min(1).max(ZHIHU_RESPONSE_URL_MAX_CHARS), collectedAt: z.string().datetime({ offset: true }), httpStatus: z.number().int().min(100).max(599) }).strict();
export type ZhihuCommentSource = z.infer<typeof metadata>;
export interface ZhihuParentRootEvidence { value: unknown; source: ZhihuCommentSource }
export interface ZhihuParentThreadEvidence { value: unknown; source: ZhihuCommentSource }
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const id = (v: unknown): v is string => typeof v === 'string' && /^[1-9][0-9]{0,19}$/.test(v);
const invalid = (message: string): never => { throw new AppError('invalid_argument', message); };
const malformed = (): never => { throw new AppError('parse_failed', '评论响应没有已取证的单批结构，不猜空结果、删除或权限'); };
function observed(source: unknown): ZhihuCommentSource {
  const parsed = metadata.safeParse(source); if (!parsed.success) return invalid('知乎评论metadata无效');
  if (Date.parse(parsed.data.collectedAt) > Date.now() + 60000) return invalid('知乎评论采集时间在未来');
  return parsed.data;
}
function scopedUrl(value: string): URL {
  let u: URL; try { u = new URL(value); } catch { return invalid('知乎评论来源URL无效'); }
  if (u.href !== value || u.protocol !== 'https:' || u.username || u.password || u.port || value.includes('#')) return invalid('知乎评论URL必须为规范HTTPS来源，不接受凭据或片段');
  return u;
}
function pageContext(source: ZhihuCommentSource, target: ReturnType<typeof parseZhihuInput>): void {
  const u = scopedUrl(source.pageUrl);
  if (u.search) return invalid('评论页面查询组合未取证');
  const failure = classifyZhihuFailure({ status: source.httpStatus, location: u.pathname });
  if (['/signin', '/account/unhuman'].includes(u.pathname) && failure) throw failure;
  const page = parseZhihuInput({ platform: 'zhihu', id: source.pageUrl });
  const same = target.kind === 'article'
    ? page.kind === 'article' && page.nativeId === target.nativeId && u.pathname === '/p/' + target.nativeId
    : target.kind === 'question' ? page.kind === 'question' && page.nativeId === target.nativeId || page.kind === 'answer' && page.questionId === target.nativeId : page.kind === 'answer' && page.nativeId === target.nativeId && (!target.questionId || target.questionId === page.questionId);
  if (!same) return invalid('评论页面与目标类型/原生ID/回答父问题上下文不一致');
}
function requestContext(source: ZhihuCommentSource, target: ReturnType<typeof parseZhihuInput>, root?: string, nativeNext = false, nativeNextLimit?: string): void {
  const u = scopedUrl(source.responseUrl);
  if (u.origin !== 'https://www.zhihu.com') return invalid('评论响应必须是同次已证知乎页面自身来源');
  const expected = root ? '/api/v4/comment_v5/comment/' + root + '/child_comment' : '/api/v4/comment_v5/' + target.kind + 's/' + target.nativeId + '/root_comment';
  if (u.pathname !== expected) return invalid('原生评论响应归属不匹配目标/指定线程根');
  const keys = [...u.searchParams.keys()];
  if (new Set(keys).size !== keys.length) return invalid('评论query重复键不接受');
  if (root ? keys.length !== 0 : keys.length !== 3 || !keys.every(k => ['offset', 'limit', 'order_by'].includes(k)) || (nativeNext ? (!u.searchParams.get('offset') || u.searchParams.get('offset') === '') : u.searchParams.get('offset') !== '') || !(nativeNext ? (u.searchParams.get('limit') === '20' || u.searchParams.get('limit') === nativeNextLimit) : u.searchParams.get('limit') === '20') || u.searchParams.get('order_by') !== 'score') throw new AppError('unsupported', '当前私有评论方法只验证原始首批query；原生跨批/其它排序必须另有真实证据');
}
function batch(value: unknown, source: ZhihuCommentSource): Record<string, unknown> & { data: unknown[]; paging: Record<string, unknown> } {
  if (source.httpStatus !== 200) { const failure = classifyZhihuFailure({ status: source.httpStatus, ...(object(value) && object(value.error) ? { body: JSON.stringify({ error: value.error }) } : {}) }); if (failure) throw failure; throw new AppError('unsupported', '评论响应状态组合未取证'); }
  if (!object(value) || !Array.isArray(value.data) || !object(value.paging) || typeof value.paging.is_end !== 'boolean') return malformed();
  if (value.data.length > 1000) return invalid('评论单批超过1000节点');
  return value as Record<string, unknown> & { data: unknown[]; paging: Record<string, unknown> };
}
const restrictionFlags = ['is_delete', 'is_visible_only_to_myself', 'reviewing'] as const;
function privateBody(node: Record<string, unknown>): boolean { return restrictionFlags.some(key => Object.hasOwn(node, key) && node[key] !== false); }
/** Only explicit native-root carriers join admission; arbitrary id-bearing business stays opaque. */
function admitSelectedRoot(root: string, kind: string, membership: unknown[], ...rootSlots: unknown[]): void {
  const facts = [...membership];
  for (const node of rootSlots) {
    if (!object(node)) continue;
    const nativeShape = node.type === 'comment' || node.id === root && ['resource_type', 'reply_comment_id', 'reply_root_comment_id'].some(key => Object.hasOwn(node, key));
    if (nativeShape) facts.push(node);
  }
  if (!facts.every(node => object(node) && node.id === root && node.type === 'comment' && node.resource_type === kind && node.reply_comment_id === '0' && node.reply_root_comment_id === root)) return invalid('已证root位置的原生身份/type/归属/线程关系与指定根冲突或未明确');
  if (facts.some(node => object(node) && privateBody(node))) throw new AppError('unsupported', '指定线程根在已证root位置有受限或未明确可见事实，不由旧normal membership覆盖');
}
function restrictedCommentProjection(node: unknown): unknown {
  if (!object(node) || !privateBody(node)) return node;
  const status: Record<string, unknown> = {};
  if (id(node.id)) status.id = node.id;
  if (node.type === 'comment') status.type = node.type;
  if (typeof node.resource_type === 'string' && ['question', 'answer', 'article'].includes(node.resource_type)) status.resource_type = node.resource_type;
  for (const key of ['reply_comment_id', 'reply_root_comment_id']) if (node[key] === '0' || id(node[key])) status[key] = node[key];
  for (const key of [...restrictionFlags, 'collapsed', 'top', 'hot', 'is_author']) if (typeof node[key] === 'boolean') status[key] = node[key];
  if (typeof node.child_comment_count === 'number' && Number.isSafeInteger(node.child_comment_count) && node.child_comment_count >= 0) status.child_comment_count = node.child_comment_count;
  const unknown = restrictionFlags.filter(key => Object.hasOwn(node, key) && typeof node[key] !== 'boolean');
  if (unknown.length) status.visibilityFlagsUnresolved = unknown;
  status.bodyOmitted = 'known deleted/private/reviewing or unresolved native flag; only identity/relation/status projection retained';
  return status;
}
/** Only inventoried native comment slots recurse; unknown business objects and strings remain opaque. */
function commentProjection(check: () => void) {
  let visited = 0;
  function comment(node: unknown, depth = 0): unknown {
    check();
    if (++visited > ZHIHU_INPUT_LIMITS.nodes || depth > ZHIHU_INPUT_LIMITS.depth) return invalid('结构化评论后代投影超出原有节点/深度界限');
    if (!object(node) || node.type !== 'comment' || !id(node.id)) return node;
    if (privateBody(node)) return restrictedCommentProjection(node);
    if (!Array.isArray(node.child_comments)) return node;
    return { ...node, child_comments: node.child_comments.map(child => comment(child, depth + 1)) };
  }
  function batchProjection(value: Record<string, unknown> & { data: unknown[] }) {
    check();
    return { ...value, data: value.data.map(node => comment(node)), ...(Object.hasOwn(value, 'root') ? { root: comment(value.root) } : {}) };
  }
  return { batch: batchProjection };
}
/** Private pure mapper, NOT registered in the runtime. Root/child first batches only, no signed cursor or HTTP. */
export function zhihuCommentsFromResponse(value: unknown, ref: ContentRef, source: ZhihuCommentSource, options: { parent?: CommentRef; parentRootEvidence?: ZhihuParentRootEvidence; parentThreadEvidence?: ZhihuParentThreadEvidence } = {}, check: () => void = () => {}, nativeNext = false, nativeNextLimit?: string): CommentsV2 {
  check();
  if (!object(options)) return invalid('评论证据options必须为普通或null-prototype数据对象');
  const prototype = Object.getPrototypeOf(options);
  if (prototype !== Object.prototype && prototype !== null) return invalid('评论证据options必须为普通或null-prototype数据对象');
  const keys = Reflect.ownKeys(options);
  if (keys.length > 3) return invalid('未知评论证据参数');
  const evidence: Record<string, unknown> = {};
  for (const key of keys) {
    check();
    if (typeof key !== 'string' || !['parent', 'parentRootEvidence', 'parentThreadEvidence'].includes(key)) return invalid('未知评论证据参数');
    const descriptor = Object.getOwnPropertyDescriptor(options, key);
    if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) return invalid('评论证据options仅接受自有可枚举数据字段');
    if (descriptor.value !== undefined) evidence[key] = descriptor.value;
  }
  const input = boundedZhihuJson({ value, ref, source, ...evidence }, check) as { value: unknown; ref: ContentRef; source: unknown; parent?: CommentRef; parentRootEvidence?: ZhihuParentRootEvidence; parentThreadEvidence?: ZhihuParentThreadEvidence };
  const target = parseZhihuInput(input.ref), meta = observed(input.source);
  pageContext(meta, target);
  const parent = input.parent && normalizeZhihuParent(input.parent, target);
  if (parent?.parent && target.kind !== 'question') throw new AppError('unsupported', '非root父目前只验证question线程；answer/article非root未取证');
  if (!parent && (input.parentRootEvidence !== undefined || input.parentThreadEvidence !== undefined)) return invalid('根评论不接额外parent证明');
  requestContext(meta, target, parent?.id, nativeNext, nativeNextLimit);
  const native = batch(input.value, meta), root = parent?.id, thread = parent?.parent?.id ?? parent?.id, projection = commentProjection(check);
  let proof: { source: ZhihuCommentSource; value: unknown; rootMembership: true } | undefined;
  let threadProof: { source: ZhihuCommentSource; value: unknown; threadMembership: true } | undefined;
  if (parent) {
    if (!input.parentRootEvidence) return invalid('指定root回复必须附同content的原生root批次membership证明，不能仅信parent.content');
    const rootMeta = observed(input.parentRootEvidence.source); pageContext(rootMeta, target); requestContext(rootMeta, target);
    if (Date.parse(rootMeta.collectedAt) > Date.parse(meta.collectedAt)) return invalid('root证据不能晚于该child观察');
    const rootBatch = batch(input.parentRootEvidence.value, rootMeta);
    const matches = rootBatch.data.filter(v => object(v) && v.id === thread);
    if (!matches.length || !matches.every(v => object(v) && v.type === 'comment' && v.resource_type === target.kind && v.reply_comment_id === '0' && v.reply_root_comment_id === thread)) return invalid('原生root批次不证明该线程根属于目标或它不是线程根');
    admitSelectedRoot(thread!, target.kind, matches, rootBatch.root, parent.parent ? undefined : native.root);
    proof = { source: rootMeta, value: projection.batch(rootBatch), rootMembership: true };
    if (parent.parent) {
      if (!input.parentThreadEvidence) return invalid('非root父必须附同content的thread-root child批次证明');
      const threadMeta = observed(input.parentThreadEvidence.source); pageContext(threadMeta, target); requestContext(threadMeta, target, thread);
      if (Date.parse(rootMeta.collectedAt) > Date.parse(threadMeta.collectedAt)) return invalid('root证据不能晚于thread证据');
      if (Date.parse(threadMeta.collectedAt) > Date.parse(meta.collectedAt)) return invalid('thread证据不能晚于该child观察');
      const threadBatch = batch(input.parentThreadEvidence.value, threadMeta);
      const threadRootNode = threadBatch.root;
      if (!object(threadRootNode) || threadRootNode.id !== thread || threadRootNode.type !== 'comment' || threadRootNode.resource_type !== target.kind || threadRootNode.reply_comment_id !== '0' || threadRootNode.reply_root_comment_id !== thread) return invalid('thread证据root对象不是已证线程根');
      const threadMatches = threadBatch.data.filter(v => object(v) && v.id === parent.id);
      if (threadMatches.length !== 1) return invalid('thread证据不唯一证明指定非root父属于线程根');
      const parentNode = threadMatches[0];
      if (!object(parentNode) || parentNode.type !== 'comment' || parentNode.resource_type !== target.kind || parentNode.reply_comment_id !== thread || parentNode.reply_root_comment_id !== thread) return invalid('非root父在thread证据中的即时父/线程根关系不符');
      if (privateBody(parentNode)) throw new AppError('unsupported', '非root父在thread证据中有受限或未明确可见事实');
      threadProof = { source: threadMeta, value: projection.batch(threadBatch), threadMembership: true };
      const childRoot = native.root;
      if (!object(childRoot) || childRoot.id !== parent.id || childRoot.type !== 'comment' || childRoot.resource_type !== target.kind || childRoot.reply_comment_id !== thread || childRoot.reply_root_comment_id !== thread) return invalid('child批次root对象不代表指定非root父或线程关系不符');
      if (privateBody(childRoot)) throw new AppError('unsupported', '指定非root父在child批次root有受限或未明确可见事实');
    }
  }
  const comments: CommentV2[] = [], positions: unknown[] = [], relations = new Map<string, Record<string, unknown>>();
  for (const v of native.data) {
    check(); if (!object(v) || v.type !== 'comment') continue;
    if (!id(v.id) || v.resource_type !== target.kind || typeof v.reply_comment_id !== 'string' || typeof v.reply_root_comment_id !== 'string') return invalid('原生评论ID/type/所属内容或关系字段无效');
    if (root ? v.reply_root_comment_id !== thread || !id(v.reply_comment_id) : v.reply_comment_id !== '0' || v.reply_root_comment_id !== v.id) return invalid('评论原生parent/root关系不符当前根批/指定线程');
    const old = relations.get(v.id); if (old && (old.reply_comment_id !== v.reply_comment_id || old.reply_root_comment_id !== v.reply_root_comment_id)) return invalid('重复原生ID含矛盾关系，不猜父链');
    relations.set(v.id, v);
  }
  function parentRef(parentId: string, visited = new Set<string>()): CommentRef {
    if (visited.size >= 16 || visited.has(parentId)) return invalid('原生评论父链循环或超过16层');
    visited.add(parentId); const result: CommentRef = { platform: 'zhihu', id: parentId, content: target.ref };
    if (parentId === root) return result;
    const known = relations.get(parentId);
    if (known && id(known.reply_comment_id) && known.reply_comment_id !== '0') result.parent = parentRef(known.reply_comment_id, visited);
    return result; // Missing intermediate body/parent stays unknown; never use reply_to_author as a comment ref.
  }
  const projectedNative = projection.batch(native);
  for (const [position, v] of native.data.entries()) {
    check(); if (!object(v) || v.type !== 'comment') { positions.push({ position, kind: 'other' }); continue; }
    const comment: CommentV2 = { ref: { platform: 'zhihu', id: v.id as string, content: target.ref, ...(root ? { parent: parentRef(v.reply_comment_id as string) } : {}) }, raw: projectedNative.data[position] };
    if (!privateBody(v) && typeof v.content === 'string') comment.text = zhihuHtmlText(v.content, check);
    if (!privateBody(v) && object(v.author) && typeof v.author.name === 'string' && v.author.name) comment.author = v.author.name;
    if (!privateBody(v) && typeof v.created_time === 'number' && Number.isSafeInteger(v.created_time) && v.created_time > 0) { const d = new Date(v.created_time * 1000); if (Number.isFinite(d.getTime())) comment.publishedAt = d.toISOString(); }
    comments.push(comment); positions.push({ position, kind: 'comment', id: v.id });
  }
  check(); return zhihuPublicOutput({ contractVersion: 2, operation: 'comments', content: target.ref, comments, source: { method: 'unknown', pageUrl: meta.pageUrl, collectedAt: meta.collectedAt, tab: root ? 'comments/root-thread' : 'comments/root', limitations: ['仅已证question/answer首批及val39单article根首批业务响应的私有纯映射，不执行URL/动作/HTTP；单article样本不证明其它article/全文、完整DOM可见性或独立身份认证。', '原生reply_comment_id为即时父，reply_root_comment_id为线程根，reply_to_author仅用户对象；已证question/answer指定root原生child批可包含线程内嵌套回复；answer指定root父已由2026-11-13真实root/child caller证据接入；question非root父已由2026-11-13线程根+thread证据接入（样本直系子批为空，嵌套回复在线程根批）；article根线程已由2026-11-14普通UI根批与四条子回复接入。', 'root membership需同content原生root响应；同时合并该membership.data及已证proof.root/current child batch.root的明确原生根事实，受限/未明任一拒、type/归属/根关系冲突拒，旧normal不覆盖当前受限；不扫任意id未知对象、不凭input.parent.content自证，不把其它根或用户ID改成父。', '原顺序/重复/未知节点与字段保留于raw；正常节点未知业务字段保留；deleted/private/reviewing或已知可见标记类型未明确时仅保原生identity/relation/boolean状态及已证计数，作者/正文/未知嵌套业务全省并说明；只沿已证data、batch.root与原生child_comments结构递归同投影，未知业务/含id对象/字符串不深解析；正常未知业务保持，不用黑名单猜body键；不从头像/链接造附件，缺字段不补。', '原生paging原样保留；本纯映射不签cursor。公共caller包装仅在已证Q-root同一运行三批范围校验saved-next/limit并签发，不签第四cursor、不声明完整28；article根线程支持首批与快照余项；其它原生续批未证；answer指定root首批与question非root直系子批已证（后者样本为空，嵌套回复只在线程根批）。source.method未由callerPage声明，标unknown不硬编码xhr。'] }, hasMore: native.paging.is_end === true ? false : null, raw: { kind: 'task-comment-business-projection', value: projectedNative, positions, ...(proof ? { parentRootEvidence: proof, requestedThreadRoot: thread, ...(threadProof ? { parentThreadEvidence: threadProof } : {}) } : {}) } }) as CommentsV2;
}
