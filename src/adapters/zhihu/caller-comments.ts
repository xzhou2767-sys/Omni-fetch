import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { AdapterCommentOptions, AdapterPage } from '../contract.js';
import type { CallerPageEvidenceV2, CommentRef, CommentV2, CommentsV2, ContentRef } from '../../core/contract-v2.js';
import { AppError } from '../../core/errors.js';
import { Deadline } from '../../core/deadline.js';
import { defaultCursorStore, loadPageCursor, type CursorStore, type CursorValue, type PageScope } from '../../core/cursor.js';
import { readPage } from '../../core/list.js';
import { boundedZhihuJson, parseZhihuCallerPage, zhihuCallerBinding, zhihuCallerSessionSchema, ZHIHU_INPUT_LIMITS, type ZhihuCallerPage, type ZhihuCallerSession } from './caller-input.js';
import { zhihuBudgetCheck, zhihuTimeoutMs } from './caller-page.js';
import { withZhihuCallerScope } from './caller-scope.js';
import { zhihuCommentsFromResponse } from './comments-private.js';
import { normalizeZhihuParent, parseZhihuInput } from './refs.js';
import { zhihuPublicOutput } from './redaction.js';

const invalid = (message: string): never => { throw new AppError('invalid_argument', message); };
const refSchema = z.object({ platform: z.literal('zhihu'), id: z.string().min(1).max(8192) }).strict();
const parentFields = { platform: z.literal('zhihu'), id: z.string().regex(/^[1-9][0-9]{0,19}$/), content: refSchema };
let parentSchema: z.ZodType<CommentRef> = z.object(parentFields).strict();
for (let depth = 1; depth < 16; depth++) parentSchema = z.object({ ...parentFields, parent: parentSchema.optional() }).strict();
const inputSchema = z.object({ ref: refSchema, parent: parentSchema.optional(), callerSession: zhihuCallerSessionSchema, callerPage: z.unknown().optional(), cursor: z.string().min(1).max(512).optional(), limit: z.number().int().min(1).max(1000).optional(), preset: z.enum(['fast', 'balanced', 'patient']).optional(), timeoutMs: z.number().positive().max(90000).optional() }).strict();
type Dependencies = { store?: CursorStore; deadline?: Deadline };

/** Inspect descriptors before any option read; AbortSignal is control, never serialized as caller JSON. */
function dataOptions(options: AdapterCommentOptions) {
  if (!options || typeof options !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(options))) return invalid('评论options必须是普通数据对象');
  const entries: [string, unknown][] = []; let signal: AbortSignal | undefined;
  for (const key of Reflect.ownKeys(options)) {
    const d = Object.getOwnPropertyDescriptor(options, key);
    if (typeof key !== 'string' || !['parent', 'callerSession', 'callerPage', 'cursor', 'limit', 'preset', 'timeoutMs', 'signal'].includes(key) || !d || !d.enumerable || !('value' in d)) return invalid('评论options仅接受已声明的自有可枚举数据字段');
    if (key === 'signal') { if (d.value !== undefined && !(d.value instanceof AbortSignal)) return invalid('评论signal必须为AbortSignal'); signal = d.value; }
    else if (d.value !== undefined) entries.push([key, d.value]);
  }
  return { data: Object.fromEntries(entries), signal };
}
function prepare(ref: ContentRef, options: AdapterCommentOptions, deps: Dependencies) {
  const safe = dataOptions(options);
  // Validate scalar timing before the preset lookup can perform a property-key coercion.
  if (safe.data.preset !== undefined && !['fast', 'balanced', 'patient'].includes(safe.data.preset as string)) return invalid('评论preset必须是已声明的标量');
  const deadline = deps.deadline ?? new Deadline(zhihuTimeoutMs(safe.data));
  const check = zhihuBudgetCheck(deadline, safe.signal); check();
  // One aggregate gate counts BOTH full envelopes, refs and metadata. Sub-parsers cannot renew this budget.
  const result = inputSchema.safeParse(boundedZhihuJson({ ref, ...safe.data }, check));
  if (!result.success) return invalid('知乎评论需要严格内容/parent引用、callerSession及有界页面/游标/预算，不接受未知参数');
  const input = result.data, target = parseZhihuInput(input.ref);
  const parent = input.parent && normalizeZhihuParent(input.parent, target);
  if (parent && parent.parent && target.kind !== 'question') throw new AppError('unsupported', '非root父目前只验证question线程；answer/article非root未取证');
  if (input.cursor !== undefined && !input.cursor.trim()) return invalid('评论cursor必须为非空字符串');
  const nativeEligible = !parent && target.kind === 'question';
  if (input.cursor !== undefined && input.callerPage !== undefined && !nativeEligible) throw new AppError('unsupported', '评论原生跨批仅已证question根同一运行三批；answer指定root首批/快照余项及article/非root不接原生跨批');
  if (input.cursor === undefined && input.callerPage === undefined) return invalid('评论首批必须显式callerPage，不读取路径/profile或代访问平台');
  const nativePath = parent ? '/api/v4/comment_v5/comment/' + parent.id + '/child_comment' : '/api/v4/comment_v5/' + target.kind + 's/' + target.nativeId + '/root_comment';
  const scope: PageScope = { platform: 'zhihu', account: 'default', session: zhihuCallerBinding(input.callerSession), operation: 'comments', surface: parent ? 'caller-ui/comments/root-thread' : 'caller-ui/comments/root', query: { content: { platform: target.ref.platform, id: target.ref.id }, questionId: target.questionId ?? null, parent: parent ? parent as unknown as CursorValue : null, threadRoot: parent?.parent?.id ?? parent?.id ?? null, nativeEntryVersion: 1, nativeEntry: { origin: 'https://www.zhihu.com', path: nativePath, query: parent ? {} : { offset: '', limit: '20', order_by: 'score' } } } };
  const nativeScope = nativeEligible ? { continuation: 'saved-next-v1', callerDomain: scope.session } : { continuation: 'snapshot-only' };
  scope.query = { ...(scope.query as Record<string, unknown>), nativeContinuation: nativeScope } as unknown as CursorValue;
  return { input, target, parent, scope, nativeEligible, deadline, check, signal: safe.signal };
}
type Prepared = ReturnType<typeof prepare>;
type ResponsePage = ZhihuCallerPage & { httpStatus: number; representation: { kind: 'page_response'; responseUrl: string; value: unknown } };
function responsePage(input: unknown, check: () => void): ResponsePage {
  const page = parseZhihuCallerPage(input, check);
  if (page.representation.kind !== 'page_response') throw new AppError('unsupported', '评论仅消费已取证的page_response，不执行页面/脚本/URL');
  if (page.httpStatus === undefined) return invalid('评论响应必须包含HTTP观察');
  return page as ResponsePage;
}
function evidence(page: ResponsePage, identity: ZhihuCallerSession, receivedAt: string): CallerPageEvidenceV2 {
  return { execution: 'caller-local-browser', routeSelection: 'caller', identityAuthority: 'caller-declared-not-attested', identity, actions: page.actions, representation: 'page_response', responseUrl: page.representation.responseUrl, httpStatus: page.httpStatus, pageUrl: page.pageUrl, collectedAt: page.collectedAt, receivedAt, inputDigest: createHash('sha256').update(JSON.stringify(page)).digest('hex') };
}
function source(page: ResponsePage) { return { pageUrl: page.pageUrl, responseUrl: page.representation.responseUrl, httpStatus: page.httpStatus, collectedAt: page.collectedAt }; }
function batch(p: Prepared, nativeNext = false, nativeNextLimit?: string): AdapterPage<CommentsV2> {
  const { input, parent, check } = p;
  const envelope = input.callerPage;
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) return invalid('评论callerPage必须为严格证据包');
  const { parentRootEvidence, parentThreadEvidence, ...main } = envelope as Record<string, unknown>;
  if (!parent && (Object.hasOwn(envelope, 'parentRootEvidence') || Object.hasOwn(envelope, 'parentThreadEvidence'))) return invalid('根评论不接受父证据');
  if (parent && parentRootEvidence === undefined) return invalid('指定root线程必须提交一层parentRootEvidence');
  if (parent?.parent && parentThreadEvidence === undefined) return invalid('非root父必须提交thread-root child证据');
  if (!parent?.parent && parentThreadEvidence !== undefined) return invalid('线程根父不接受parentThreadEvidence');
  const page = responsePage(main, check), proof = parentRootEvidence === undefined ? undefined : responsePage(parentRootEvidence, check), threadProof = parentThreadEvidence === undefined ? undefined : responsePage(parentThreadEvidence, check);
  if (page.actions.length + (proof?.actions.length ?? 0) + (threadProof?.actions.length ?? 0) > ZHIHU_INPUT_LIMITS.actions) return invalid('主/父证据合计动作超过32');
  const receivedAt = new Date().toISOString();
  const parsed = zhihuCommentsFromResponse(page.representation.value, input.ref, source(page), { ...(parent ? { parent } : {}), ...(proof ? { parentRootEvidence: { value: proof.representation.value, source: source(proof) } } : {}), ...(threadProof ? { parentThreadEvidence: { value: threadProof.representation.value, source: source(threadProof) } } : {}) }, check, nativeNext, nativeNextLimit);
  const raw = parsed.raw as Record<string, unknown>;
  const rootProof = raw.parentRootEvidence as Record<string, unknown> | undefined;
  const threadProofRaw = raw.parentThreadEvidence as Record<string, unknown> | undefined;
  check();
  return zhihuPublicOutput({ ...parsed, acquisition: 'caller-supplied', source: { ...parsed.source, callerEvidence: evidence(page, input.callerSession, receivedAt), limitations: [...(parsed.source.limitations ?? []).map(text => text.replace('私有纯映射', '纯语义映射').replace('与公共评论握手仍未完成', '仍未完成')), '公开R1.5仅解析显式caller JSON：Q/A/article根首批、Q/A/article指定root线程、question非root父及签名快照余项；已证仅Q-root同一运行三批原生caller seam（后续包须新page_response+saved-next闭合），第四批/其它类型/父范围未证；到达路径/身份/可见性/动作/同次性均未独立认证。', '主证据、父root证据及可选thread证据独立保存来源、动作和原采集时间；source.method未由callerPage声明，主/父/thread均标unknown，不硬编码xhr；只复用已校membership及投影，不保存整页/凭据，不代持身份或F03认证代次。', '本服务零浏览器/CDP/HTTP/profile；接收仅证明输入解析，离线fixture/合成输入回放不构成新live、完整R5/R0/V7或任意层直接回复。'] }, raw: { ...raw, ...(proof && rootProof ? { parentRootEvidence: { ...rootProof, source: { ...source(proof), method: 'unknown', callerEvidence: evidence(proof, input.callerSession, receivedAt) } } } : {}), ...(threadProof && threadProofRaw ? { parentThreadEvidence: { ...threadProofRaw, source: { ...source(threadProof), method: 'unknown', callerEvidence: evidence(threadProof, input.callerSession, receivedAt) } } } : {}) } }) as AdapterPage<CommentsV2>;
}


const MAX_NEXT_LOCATOR_CHARS = 8192;
type NativeNext = { kind: 'zhihu-comments-native-next'; version: 1; nextUrl: string; nextQuery: { order_by: string; limit: string; offset: string }; path: string; total: number; seenIds: string[]; callerDomain: string; contentId: string; parentId: string | null; threadRoot: string | null; firstQuery: { order_by: string; limit: string; offset: string }; batch: 1 | 2 };
function pagingOf(result: AdapterPage<CommentsV2>): Record<string, unknown> | undefined {
  const raw = result.raw as Record<string, unknown> | undefined, value = raw && (raw.value as Record<string, unknown> | undefined);
  const paging = value && (value.paging as Record<string, unknown> | undefined);
  return paging ?? (raw && (raw.paging as Record<string, unknown> | undefined));
}
function queryOf(url: string): { path: string; query: { order_by: string; limit: string; offset: string } } {
  if (typeof url !== 'string' || url.length > MAX_NEXT_LOCATOR_CHARS) return invalid('评论next定位必须是8192字符内的URL');
  let u: URL;
  try { u = new URL(url); } catch { throw new AppError('invalid_argument', '评论next定位不是绝对URL'); }
  if (u.href !== url || url.includes('#') || u.protocol !== 'https:' || u.origin !== 'https://www.zhihu.com' || u.username || u.password || u.port) throw new AppError('invalid_argument', '评论next定位必须为规范zhihu HTTPS默认端口且无凭据/片段');
  const keys = [...u.searchParams.keys()];
  const allowedKeys = ['order_by', 'limit', 'offset'];
  if (keys.length !== 3 || keys.some(k => !allowedKeys.includes(k)) || new Set(keys).size !== keys.length) throw new AppError('invalid_argument', '评论next定位query必须恰好order_by/limit/offset且无重复');
  const order_by = u.searchParams.get('order_by') ?? '', limit = u.searchParams.get('limit') ?? '', offset = u.searchParams.get('offset') ?? '';
  if (order_by !== 'score' || !/^[1-9][0-9]{0,3}$/.test(limit) || !offset) throw new AppError('invalid_argument', '评论next定位必须是score/正整数limit/非空offset');
  return { path: u.pathname, query: { order_by, limit, offset } };
}
function continuationOf(result: AdapterPage<CommentsV2>, p: Prepared, seenIds: string[], currentOffset?: string): NativeNext | undefined {
  const paging = pagingOf(result); if (!paging || paging.is_end !== false || typeof paging.next !== 'string') return undefined;
  if (paging.next.length > MAX_NEXT_LOCATOR_CHARS) return undefined;
  const loc = queryOf(paging.next);
  if (loc.query.offset === currentOffset) return invalid('评论next offset未前进，不签发循环原生游标');
  const initial = (p.scope.query as Record<string, any>).nativeEntry?.query as Record<string, string> | undefined;
  if (!initial || loc.query.order_by !== 'score' || loc.path !== (p.scope.query as Record<string, any>).nativeEntry.path) throw new AppError('invalid_argument', '评论next定位与首批入口不闭合');
  return { kind: 'zhihu-comments-native-next', version: 1, nextUrl: paging.next, nextQuery: loc.query, path: loc.path, total: Number(paging.totals), seenIds, callerDomain: p.scope.session, contentId: p.target.ref.id, parentId: p.parent?.id ?? null, threadRoot: p.parent?.id ?? null, firstQuery: { order_by: String(initial.order_by), limit: String(initial.limit), offset: String(initial.offset ?? '') }, batch: 1 };
}
function validateNextQuery(cont: NativeNext, actualUrl: string): { limitRewritten: boolean } {
  const loc = queryOf(actualUrl);
  if (loc.path !== cont.path) throw new AppError('invalid_argument', '评论第二包query与签名next路径不闭合');
  if (loc.query.order_by !== cont.nextQuery.order_by || loc.query.offset !== cont.nextQuery.offset) throw new AppError('invalid_argument', '评论第二包query与签名next order_by/offset不闭合');
  const limitRewritten = loc.query.limit !== cont.nextQuery.limit;
  if (limitRewritten && loc.query.limit !== '20') throw new AppError('invalid_argument', '评论第二包limit仅允许签名next或已证页面改写20');
  return { limitRewritten };
}
function savedNext(cont: NativeNext) {
  const saved = queryOf(cont.nextUrl);
  if (!cont.nextQuery || saved.path !== cont.path || saved.query.order_by !== cont.nextQuery.order_by || saved.query.limit !== cont.nextQuery.limit || saved.query.offset !== cont.nextQuery.offset) return invalid('评论签名next的完整定位不一致');
  return saved;
}
function nextPage(p: Prepared, cont: NativeNext): any {
  const proven = cont.batch === 1 || cont.batch === 2;
  if (!p.nativeEligible || p.parent || p.target.kind !== 'question' || !proven) throw new AppError('unsupported', '评论原生跨批仅已证question根同一运行三批');
  savedNext(cont);
  if (!p.input.callerPage) throw new AppError('unsupported', '评论签名next只能以同cursor+新callerPage消费', { hint: '传回同一cursor并附本批page_response；第三批之后未验证，不会自动翻批' });
  const page = responsePage(p.input.callerPage, p.check), { limitRewritten } = validateNextQuery(cont, page.representation.responseUrl);
  const b = batch(p, true, cont.nextQuery.limit), paging = pagingOf(b);
  if (!paging) return invalid('评论后续包缺少原生paging');
  if (paging.is_start !== false) return invalid('评论原生后续包is_start必须为false');
  if (Number(paging.totals) !== cont.total) return invalid('评论原生后续包totals与签名快照不一致');
  const ids = b.comments.map(c => String((c as any).ref?.id ?? (c as any).id));
  if (new Set(ids).size !== ids.length) return invalid('评论原生后续包内部重复');
  if (ids.some(id => cont.seenIds.includes(id))) return invalid('评论原生后续包与已交付评论重叠');
  const ended = paging.is_end === true;
  const seen = [...cont.seenIds, ...ids];
  const next = !ended && cont.batch === 1 ? continuationOf(b, p, seen, cont.nextQuery.offset) : undefined;
  const continuation = next ? { ...next, batch: 2 as const } : undefined;
  const { comments: positions, hasMore: _hasMore, nextCursor: _nextCursor, ...meta } = b as any;
  // F03 R12: without a verified continuation, an unfinished batch is unknown, not "more".
  return { positions, hasMore: ended ? false : (continuation ? true : null), ...(continuation ? { continuation: continuation as unknown as CursorValue } : {}), metadata: { ...meta, nativeContinuation: { version: 1, limitRewritten, nextQuery: cont.nextQuery, batch: cont.batch + 1, fourthBatchValidated: false } } };
}

/** Adapter boundary supports the same first/remainder/native-next contract as the caller read. */
export async function scopedZhihuCallerCommentsBatch(ref: ContentRef, options: AdapterCommentOptions = {}): Promise<AdapterPage<CommentsV2>> {
  const p = prepare(ref, options, {});
  return readZhihuCallerComments(ref, options) as Promise<AdapterPage<CommentsV2>>;
}
/** Signed immutable remainder delivery under the existing 53a caller-domain lease, not SessionLease. */
export async function readZhihuCallerComments(ref: ContentRef, options: AdapterCommentOptions = {}, deps: Dependencies = {}) {
  const p = prepare(ref, options, deps), { input, check } = p, store = deps.store ?? defaultCursorStore;
  return withZhihuCallerScope({ session: input.callerSession, store, deadline: p.deadline, signal: p.signal, cursor: input.cursor !== undefined }, async () => {
    if (input.cursor !== undefined) {
      const h = await loadPageCursor<CommentV2>(input.cursor, p.scope, store); check();
      const remainder = h.offset < h.snapshot.page.positions.length;
      if (input.callerPage !== undefined && remainder) return invalid('评论快照余项不接受新callerPage；请先消费余项');
      if (input.callerPage !== undefined && !h.snapshot.page.continuation) throw new AppError('unsupported', '评论签名快照没有已证原生next');
      // Previous producers could sign a looping next. Preserve observed remainders,
      // but validate the native boundary against its original signed source BEFORE hints/new input.
      if (!remainder && h.snapshot.page.hasMore !== false && h.snapshot.page.continuation) {
        const cont = h.snapshot.page.continuation as unknown as NativeNext;
        if (cont.kind !== 'zhihu-comments-native-next' || cont.version !== 1) return invalid('评论签名next类型无效');
        const saved = savedNext(cont);
        if (cont.batch === 2) {
          const metadata = h.snapshot.page.metadata as CommentsV2;
          const current = queryOf(metadata?.source?.callerEvidence?.responseUrl as string);
          if (current.path !== saved.path || current.query.offset === saved.query.offset) return invalid('评论签名next相对原采集响应未前进或路径不符');
        }
      }
      check();
    }
    const result = await readPage<CommentV2>({ cursor: input.cursor, limit: input.limit }, { store, scope: async () => { check(); return p.scope; }, fetchPage: async native => {
      check();
      if (native !== undefined) {
        const cont = native as unknown as NativeNext;
        if (!cont || cont.kind !== 'zhihu-comments-native-next' || cont.version !== 1 || cont.callerDomain !== p.scope.session || cont.contentId !== p.target.ref.id || (cont.parentId ?? null) !== (p.parent?.id ?? null)) throw new AppError('invalid_argument', '评论原生next与当前内容/parent/caller域不闭合');
        return nextPage(p, cont) as any;
      }
      const b = batch(p), paging = pagingOf(b);
      const { comments, hasMore, ...metadata } = b;
      if (p.nativeEligible && paging?.is_end === false) {
        const cont = continuationOf(b, p, comments.map(c => String((c as any).ref?.id ?? (c as any).id)));
        if (cont) return { positions: comments, hasMore: true, metadata, continuation: cont as unknown as CursorValue };
      }
      return { positions: comments, hasMore, metadata };
    } });
    check(); return { ...(result.metadata as Omit<CommentsV2, 'comments' | 'hasMore' | 'nextCursor'>), comments: result.positions, hasMore: result.hasMore, nextCursor: result.nextCursor, cached: result.cached, delivery: result.delivery, execution: { browserActions: 0, platformRequests: 0, importedBatches: result.cached ? 0 : 1, cancellation: 'cooperative-local-checkpoints' } };
  });
}
