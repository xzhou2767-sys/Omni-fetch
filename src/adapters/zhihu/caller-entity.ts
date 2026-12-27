import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { AdapterEntityOptions } from '../contract.js';
import type { CallerPageEvidenceV2, ContentRef, DetailV2, MediaV2 } from '../../core/contract-v2.js';
import { AppError } from '../../core/errors.js';
import { Deadline } from '../../core/deadline.js';
import type { CursorStore } from '../../core/cursor.js';
import { withZhihuCallerScope } from './caller-scope.js';
import { boundedZhihuJson, parseZhihuCallerPage, zhihuCallerSessionSchema } from './caller-input.js';
import { zhihuBudgetCheck, zhihuTimeoutMs } from './caller-page.js';
import { zhihuDetailFromState } from './detail.js';
import { zhihuDetailFromDom } from './dom.js';
import { zhihuMediaFromDom, zhihuMediaFromState } from './media.js';
import { parseZhihuInput } from './refs.js';
import { zhihuPublicOutput } from './redaction.js';
import { classifyZhihuFailure } from './errors.js';

const refSchema = z.object({ platform: z.literal('zhihu'), id: z.string().min(1).max(8192) }).strict();
type Dependencies = { deadline?: Deadline; store?: CursorStore };
function prepare(ref: ContentRef, options: AdapterEntityOptions, deps: Dependencies) {
  const timeout = zhihuTimeoutMs(options), deadline = deps.deadline ?? new Deadline(timeout);
  const check = zhihuBudgetCheck(deadline, options.signal); check();
  const input = boundedZhihuJson({ ref, ...(options.callerSession === undefined ? {} : { callerSession: options.callerSession }), ...(options.callerPage === undefined ? {} : { callerPage: options.callerPage }) }, check) as Record<string, unknown>;
  const identity = zhihuCallerSessionSchema.safeParse(input.callerSession), reference = refSchema.safeParse(input.ref);
  if (!identity.success || !reference.success) throw new AppError('invalid_argument', '知乎实体需要明确目标引用及callerSession kind/id/generation非凭据声明');
  if (input.callerPage === undefined) throw new AppError('invalid_argument', '知乎实体必须显式提交callerPage；不抓取页面、读取路径或复用profile');
  const target = parseZhihuInput(reference.data), page = parseZhihuCallerPage(input.callerPage, check);
  let actual: URL; try { actual = new URL(page.pageUrl); } catch { throw new AppError('invalid_argument', '实体pageUrl无效'); }
  if (actual.origin === 'https://www.zhihu.com' && ['/signin', '/account/unhuman'].includes(actual.pathname)) {
    if (page.httpStatus === undefined) throw new AppError(actual.pathname === '/signin' ? 'login_required' : 'risk_control', '调用方提交了明确登录/验证页面，不输出其它正文，也不补HTTP状态');
    const failure = classifyZhihuFailure({ status: page.httpStatus, location: actual.pathname });
    if (failure) throw failure;
  }
  const evidence: CallerPageEvidenceV2 = { execution: 'caller-local-browser', routeSelection: 'caller', identityAuthority: 'caller-declared-not-attested', identity: identity.data, actions: page.actions, representation: page.representation.kind, pageUrl: page.pageUrl, collectedAt: page.collectedAt, receivedAt: new Date().toISOString(), inputDigest: createHash('sha256').update(JSON.stringify(page)).digest('hex'), ...(page.httpStatus === undefined ? {} : { httpStatus: page.httpStatus }) };
  check(); return { ref: reference.data, target, page, evidence, check, session: identity.data, deadline };
}
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const parentRestrictionKeys = ['visibleOnlyToAuthor', 'isPrivate', 'isPaid', 'is_paid', 'is_zhi_plus_content', 'drmProtected'] as const;
/** Parent context is NOT target raw: allow only native identity and boolean status facts. */
function parentQuestionContext(question: Record<string, unknown>, candidate: unknown): Record<string, unknown> {
  if (Object.hasOwn(question, 'type') && question.type !== 'question') throw new AppError('invalid_argument', '回答原生所属关系显式type不是question');
  if (record(candidate) && (Object.hasOwn(candidate, 'id') && candidate.id !== question.id || Object.hasOwn(candidate, 'type') && candidate.type !== 'question')) throw new AppError('invalid_argument', '父问题实体字典身份/type与回答原生关系矛盾');
  const parent = record(candidate) && candidate.id === question.id && candidate.type === 'question' ? candidate : undefined;
  const sources = parent ? [question, parent] : [question];
  const context: Record<string, unknown> = { id: question.id };
  if (question.type === 'question' || parent) context.type = 'question';
  for (const key of ['isVisible', ...parentRestrictionKeys]) {
    const values = sources.map(source => source[key]).filter((value): value is boolean => typeof value === 'boolean');
    if (values.length) context[key] = key === 'isVisible' ? !values.includes(false) : values.includes(true);
  }
  const restricted = sources.some(source => Object.hasOwn(source, 'isVisible') && source.isVisible !== true || parentRestrictionKeys.some(key => Object.hasOwn(source, key) && source[key] !== false));
  // A partial relation alone does not prove a visible title. Contradictory/unknown facts lose it.
  if (!restricted && parent?.isVisible === true && typeof parent.title === 'string' &&
      (!Object.hasOwn(question, 'type') || question.type === 'question') &&
      (!Object.hasOwn(question, 'title') || question.title === parent.title)) context.title = parent.title;
  return context;
}
/** A rich state is not proof that other entities or editing material were normally visible. */
function scopedNativeState(state: unknown, target: ReturnType<typeof parseZhihuInput>) {
  if (!record(state) || !record(state.initialState) || !record(state.initialState.entities)) return state;
  const all = state.initialState.entities, group = target.kind === 'answer' ? 'answers' : 'articles';
  const collection = all[group], native = record(collection) ? collection[target.nativeId] : undefined;
  if (!record(native)) return state;
  if (native.contentNeedTruncated === true) throw new AppError('unsupported', '原生正文声明截断，不能用富state补未证明可见范围');
  const task = Object.fromEntries(Object.entries(native).filter(([key]) => !['editableContent', 'editableDetail'].includes(key)));
  const entities: Record<string, unknown> = { [group]: { [target.nativeId]: task } };
  if (target.kind === 'answer' && record(native.question) && typeof native.question.id === 'string') {
    const q = native.question, parent = record(all.questions) ? all.questions[q.id as string] : undefined;
    const context = parentQuestionContext(q, parent);
    task.question = context;
    if (record(parent)) entities.questions = { [q.id as string]: context };
  }
  return { ...(record(state.error) ? { error: state.error } : {}), initialState: { entities } };
}
function finish<T extends DetailV2 | MediaV2>(result: T, evidence: CallerPageEvidenceV2, check: () => void): T {
  check(); const output = zhihuPublicOutput({ ...result, acquisition: 'caller-supplied', source: { ...result.source, callerEvidence: evidence, limitations: [ ...(result.source.limitations ?? []), '到达路径、主体绑定、可见性、身份与动作均为调用方声明，本服务接收不独立认证；采集时间不等于接收时间。', '只解析所给task业务投影，零浏览器/平台请求/身份托管/文件抓取；已知凭据含authentication_token在公开前投影，未知秘密不能保证识别。', '目标自身非编辑未知业务字段保留；父问题只投影原生身份/已观察boolean状态，标题仅在匹配父实体正常可见且无矛盾/受限事实时保留。父excerpt、嵌套其它实体/未知正文、编辑材料与整state不输出，富state不证明正常可见。', '本原语不观察未报告身份改变；caller真实已知重登/撤销后应明确通知revoke_caller_scope撤旧数据域并选择新epoch，单纯更换字符串不证明真实身份。' ] }, execution: { browserActions: 0, platformRequests: 0, importedEntities: 1, cancellation: 'cooperative-local-checkpoints' } });
  check(); return output as T;
}

/** Only the evidenced representation/type pairs are public; no implicit transport or fallback. */
export async function readZhihuCallerDetail(ref: ContentRef, options: AdapterEntityOptions = {}, deps: Dependencies = {}): Promise<DetailV2> {
  const { ref: safeRef, target, page, evidence, check, session, deadline } = prepare(ref, options, deps);
  return withZhihuCallerScope({ session, deadline, store: deps.store, signal: options.signal }, async () => {
  let result: DetailV2;
  if (page.representation.kind === 'dom') {
    result = zhihuDetailFromDom(page.representation.value, safeRef, { pageUrl: page.pageUrl, collectedAt: page.collectedAt }, check);
  } else {
    if (page.representation.kind !== 'page_state' || target.kind === 'question') throw new AppError('unsupported', '仅answer/article page_state与question DOM有可见正文方法依据；不借其它表示补全文');
    if (page.httpStatus === undefined) throw new AppError('invalid_argument', '原生状态必须有真实document HTTP观察');
    const context = parseZhihuInput({ platform: 'zhihu', id: page.pageUrl });
    if (context.kind !== target.kind || context.nativeId !== target.nativeId) throw new AppError('invalid_argument', '原生详情仅消费已证同目标规范页，不用关联或推荐页补正文');
    result = zhihuDetailFromState(scopedNativeState(page.representation.value, target), safeRef, { pageUrl: page.pageUrl, collectedAt: page.collectedAt, httpStatus: page.httpStatus }, check);
  }
  return finish(result, evidence, check);
  });
}

/** Representative native article cover prefixes were observed separately; no media access occurs here. */
export async function readZhihuCallerMedia(ref: ContentRef, options: AdapterEntityOptions = {}, deps: Dependencies = {}): Promise<MediaV2> {
  const { ref: safeRef, target, page, evidence, check, session, deadline } = prepare(ref, options, deps);
  return withZhihuCallerScope({ session, deadline, store: deps.store, signal: options.signal }, async () => {
  if (target.kind !== 'article') throw new AppError('unsupported', '当前媒体仅支持文章原生封面及已验证的正文DOM');
  if (page.representation.kind === 'dom') return finish(zhihuMediaFromDom(page.representation.value, safeRef, { pageUrl: page.pageUrl, collectedAt: page.collectedAt }, check), evidence, check);
  if (page.representation.kind !== 'page_state') throw new AppError('unsupported', '文章媒体需要page_state封面或正文DOM表示');
  if (page.httpStatus === undefined) throw new AppError('invalid_argument', '原生cover状态必须有真实HTTP观察');
  return finish(zhihuMediaFromState(scopedNativeState(page.representation.value, target), safeRef, { pageUrl: page.pageUrl, collectedAt: page.collectedAt, httpStatus: page.httpStatus }, check), evidence, check);
  });
}
