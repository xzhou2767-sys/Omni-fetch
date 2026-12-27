import {restoreStrategyWorkingSession,commitSamePrincipalRefresh} from '../../core/session.js';
import type { AdapterCommentOptions, AdapterPage, NativeCursor } from '../contract.js';
import type { CommentsV2, ContentRef } from '../../core/contract-v2.js';
import { AppError } from '../../core/errors.js';
import { Deadline } from '../../core/deadline.js';
import { presets } from '../../core/config.js';
import {
  assertSessionLease,
  leaseOperation,
  restoreStrategySessionWithProof,
  retainSessionLeaseRoot,
  revokeStrategyAccount,
  sessionLeaseDeadline,
  strategySessionBinding,
  type SessionLease,
} from '../../core/session.js';
import { authenticationMaterialProof, readAuthenticationMaterial, type AuthenticationStrategy } from '../../core/authentication.js';
import { assertIdentityProbeKeyword } from '../request-context.js';
import { InstagramAuthSession, type InstagramReadIntent } from './verified-auth.js';
import { withInstagramPage } from './browser.js';
import {
  extractManagedCommentsState,
  extractManagedPostComments,
  mapCommentsBatch,
  sanitizeNative,
} from './page-state.js';
import { canonicalCommentId, provenRootCommentIds, verifiedParentReplyConnection } from './comment-query.js';
import { normalizeInstagramRef, instagramPostUrl } from './refs.js';
import { validateKeywordInput } from './keyword.js';
import { managedCommentFailure, type InstagramCommentStage } from './comment-diagnostics.js';
import { loadInstagramCommentModules } from './comment-bootstrap.js';
import { loadInstagramParentEvidence, saveInstagramRootEvidence, type InstagramRootEvidence } from './comment-parent-evidence.js';
import { isObservedInstagramLoginRequired } from './login-observation.js';

export interface InstagramVerifiedCommentsDependencies {
  strategy: AuthenticationStrategy<InstagramAuthSession>;
  workingOpen?:(lease:SessionLease,deadline:Deadline,intent:InstagramReadIntent,onUncertain:()=>void)=>Promise<InstagramAuthSession>;
  /** Trusted F03 caller supplies a genuinely fresh empty owned SDK, never profile fallback. */
  open(lease: SessionLease, deadline: Deadline, intent: InstagramReadIntent, onUncertain: () => void): Promise<InstagramAuthSession>;
  restore?: typeof restoreStrategySessionWithProof;
  binding?: typeof strategySessionBinding;
  invalidate?: typeof revokeStrategyAccount;
  cleanupMs?: number;
}

/** A signed continuation for one new root-comment native batch. It is bound to the
 * post identity and the observed sort order. */
export interface InstagramManagedCommentLocator {
  v: 1;
  kind: 'instagram-managed-comments-root';
  code: string;
  mediaPk: string;
  after: string;
  sortOrder: 'popular';
}

/** One new direct-reply batch for a root comment already observed on the same post.
 * It never selects a different parent or a nested reply. */
export interface InstagramManagedParentLocator {
  v: 1;
  kind: 'instagram-managed-comments-parent';
  code: string;
  mediaPk: string;
  parentId: string;
  after: string;
}

export interface InstagramCommentInput {
  readonly root: ContentRef;
  readonly parentId?: string;
  readonly probeKeyword: string;
  readonly locator?: Readonly<InstagramManagedCommentLocator>;
  readonly parentLocator?: Readonly<InstagramManagedParentLocator>;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function canonicalRef(ref: unknown): ContentRef | undefined {
  const value = record(ref);
  if (!value || value.platform !== 'instagram' || typeof value.id !== 'string' || !value.id) return undefined;
  return { platform: 'instagram', id: value.id };
}

/** Strict request checks; no platform access and no credential read. */
export function validateInstagramCommentOptions(ref: ContentRef, options: AdapterCommentOptions = {}): InstagramCommentInput {
  const root = normalizeInstagramRef(ref);
  if (!options || typeof options !== 'object' || Array.isArray(options)) throw new AppError('invalid_argument', 'Instagram 评论参数无效');
  const choices = options as Record<string, unknown>;
  if (Object.hasOwn(choices, 'identity')) {
    const identity = record(choices.identity);
    if (!identity || Object.keys(identity).length !== 2 || identity.mode !== 'managed' || identity.account !== 'default') {
      throw new AppError('invalid_argument', 'identity 只接受 managed/default 严格 JSON 对象');
    }
  } else {
    if (choices.identityProbeKeyword !== undefined) throw new AppError('invalid_argument', 'identityProbeKeyword 需要同时显式选择受管评论身份');
    if (choices.cursor !== undefined) throw new AppError('unsupported', 'Instagram 匿名评论原生续批当前未开放');
    if (choices.parent !== undefined) throw new AppError('unsupported', 'Instagram 指定父评论回复需要显式 managed/default 身份');
    return { root, probeKeyword: '' };
  }
  assertIdentityProbeKeyword(choices.identityProbeKeyword);
  const probeKeyword = choices.identityProbeKeyword as string;
  validateKeywordInput(probeKeyword);
  let parentId: string | undefined;
  if (choices.parent !== undefined) {
    const parent = choices.parent as Record<string, unknown>;
    if (parent.platform !== 'instagram' || typeof parent.id !== 'string' || !parent.id.trim() || parent.id.length > 256) {
      throw new AppError('invalid_argument', '父评论需要 Instagram 原生评论身份');
    }
    const content = canonicalRef(parent.content);
    if (!content || content.id !== root.id) throw new AppError('invalid_argument', '父评论与所属内容不一致');
    if (parent.parent !== undefined) throw new AppError('unsupported', 'Instagram 只支持帖子根评论的一层直接回复');
    parentId = parent.id;
  }
  const parentLocator = parentId !== undefined ? validateParentLocator(choices.cursor, root, parentId) : undefined;
  const locator = parentLocator === undefined ? validateLocator(choices.cursor, root) : undefined;
  if (locator !== undefined && parentId !== undefined) throw new AppError('invalid_argument', 'Instagram 父回复续批不能使用根评论游标');
  return {
    root,
    ...(parentId !== undefined ? { parentId } : {}),
    probeKeyword,
    ...(locator !== undefined ? { locator } : {}),
    ...(parentLocator !== undefined ? { parentLocator } : {}),
  };
}

function validateLocator(value: unknown, root: ContentRef): Readonly<InstagramManagedCommentLocator> | undefined {
  if (value === undefined) return undefined;
  const locator = record(value);
  if (!locator) throw new AppError('invalid_argument', 'Instagram 评论游标格式无效');
  if (Object.keys(locator).some(key => !['v', 'kind', 'code', 'mediaPk', 'after', 'sortOrder'].includes(key)) ||
      locator.v !== 1 || locator.kind !== 'instagram-managed-comments-root' ||
      locator.code !== root.id || typeof locator.mediaPk !== 'string' || !locator.mediaPk || locator.mediaPk.length > 256 ||
      typeof locator.after !== 'string' || !locator.after || locator.after.length > 65536 || locator.sortOrder !== 'popular') {
    throw new AppError('invalid_argument', 'Instagram 评论游标与当前帖子范围不匹配');
  }
  if (sanitizeNative(locator.after) !== locator.after || sanitizeNative(locator.mediaPk) !== locator.mediaPk) {
    throw new AppError('invalid_argument', 'Instagram 评论游标含已知敏感字段，不接受或重放');
  }
  return Object.freeze({ v: 1 as const, kind: 'instagram-managed-comments-root' as const, code: root.id, mediaPk: locator.mediaPk, after: locator.after, sortOrder: 'popular' as const });
}

function validateParentLocator(value: unknown, root: ContentRef, parentId: string): Readonly<InstagramManagedParentLocator> | undefined {
  if (value === undefined) return undefined;
  const locator = record(value);
  if (!locator || locator.kind === 'instagram-managed-comments-root') throw new AppError('invalid_argument', 'Instagram 父回复续批不能使用根评论游标');
  if (Object.keys(locator).some(key => !['v', 'kind', 'code', 'mediaPk', 'parentId', 'after'].includes(key)) ||
      locator.v !== 1 || locator.kind !== 'instagram-managed-comments-parent' ||
      locator.code !== root.id || canonicalCommentId(locator.parentId) !== canonicalCommentId(parentId) ||
      typeof locator.mediaPk !== 'string' || !locator.mediaPk || locator.mediaPk.length > 256 ||
      typeof locator.after !== 'string' || !locator.after || locator.after.length > 65536) {
    throw new AppError('invalid_argument', 'Instagram 父回复游标与当前帖子或父评论范围不匹配');
  }
  if (sanitizeNative(locator.after) !== locator.after || sanitizeNative(locator.mediaPk) !== locator.mediaPk || sanitizeNative(locator.parentId) !== locator.parentId) {
    throw new AppError('invalid_argument', 'Instagram 评论游标含已知敏感字段，不接受或重放');
  }
  return Object.freeze({ v: 1 as const, kind: 'instagram-managed-comments-parent' as const, code: root.id, mediaPk: locator.mediaPk, parentId: locator.parentId as string, after: locator.after });
}

function safeCommentCursor(connection: Record<string, unknown>): string | undefined {
  const pageInfo = record(connection.page_info);
  const after = pageInfo?.end_cursor;
  if (pageInfo?.has_next_page !== true || typeof after !== 'string' || !after) return undefined;
  if (after.length > 65536 || sanitizeNative(after) !== after) throw new AppError('parse_failed', 'Instagram 评论续取材料需要移除已知敏感字段，拒绝保存不安全或已改变的原生游标');
  return after;
}

function nextLocator(connection: Record<string, unknown>, code: string, mediaPk: string): Readonly<InstagramManagedCommentLocator> | undefined {
  const after = safeCommentCursor(connection);
  return after === undefined ? undefined : Object.freeze({ v: 1 as const, kind: 'instagram-managed-comments-root' as const, code, mediaPk, after, sortOrder: 'popular' as const });
}

function nextParentLocator(connection: Record<string, unknown>, code: string, mediaPk: string, parentId: string): Readonly<InstagramManagedParentLocator> | undefined {
  const after = safeCommentCursor(connection);
  return after === undefined ? undefined : Object.freeze({ v: 1 as const, kind: 'instagram-managed-comments-parent' as const, code, mediaPk, parentId, after });
}

interface CommentReading {
  page: AdapterPage<CommentsV2>;
  rootEvidence?: InstagramRootEvidence;
}

/** The first root batch uses its one document SSR. Every subsequent root/reply
 * batch uses a keyword shell plus the observed SRI-pinned public client chunk,
 * never a second post document or an extra comment batch. */
async function readCommentBatch(
  session: InstagramAuthSession,
  deadline: Deadline,
  options: AdapterCommentOptions,
  input: InstagramCommentInput & { parentProof?: { mediaPk: string; parentId: string } },
  onUncertain: () => void,
): Promise<CommentReading> {
  const code = input.root.id;
  const firstRoot = input.parentId === undefined && input.locator === undefined;
  const document = firstRoot ? instagramPostUrl(input.root)
    : 'https://www.instagram.com/explore/search/keyword/?q=' + encodeURIComponent(input.probeKeyword);
  return withInstagramPage(deadline, async current => {
    await current.navigate(document);
    if (firstRoot) {
      const capture = await current.capture(document);
      if (capture.status !== 200) throw new AppError('parse_failed', 'Instagram 受管评论页面未返回可解析文档');
      const post = extractManagedPostComments(capture, code);
      const connection = post.comments;
      if (!connection || !Array.isArray(connection.edges)) throw new AppError('parse_failed', 'Instagram 受管评论页面未包含根评论连接');
      const roots = provenRootCommentIds(connection);
      const mapped = mapCommentsBatch(connection, input.root, post.mediaPk, capture, 'page_state');
      const next = mapped.hasMore === true ? nextLocator(connection, code, post.mediaPk) : undefined;
      return {
        rootEvidence: { code, mediaPk: post.mediaPk, rootIds: roots, collectedAt: mapped.collectedAt },
        page: {
          contractVersion: 2, operation: 'comments', content: input.root, comments: mapped.comments,
          source: { method: 'page_state', pageUrl: sanitizeNative(capture.finalUrl) as string, tab: 'post comments',
            collectedAt: mapped.collectedAt, limitations: [
              '根评论首批来自导航 HTML 的 comments_connection；未重排、未去重。',
              '平台 comment_count 与已读取条数是不同事实；未取得的评论不声称不存在。',
              '另有一次 identity-only 关键词读取用于主体核验；单独计入 raw.platformContextReads。',
            ] },
          hasMore: mapped.hasMore === false ? false : mapped.hasMore === true ? true : null,
          ...(next !== undefined ? { nextCursor: next as unknown as NativeCursor } : {}),
          raw: { stateKind: 'page_state', connection: mapped.raw,
            platformContextReads: { ssrRootBatches: 1, nativeBatches: 0, identityProbeReads: 1, keywordShellNavigations: 0 },
            ...(capture.observation ? { observation: capture.observation } : {}) },
        },
      };
    }
    const mediaPk = input.locator?.mediaPk ?? input.parentLocator?.mediaPk ?? input.parentProof?.mediaPk;
    const parentId = input.parentLocator?.parentId ?? input.parentProof?.parentId;
    if (!mediaPk || input.parentId !== undefined && !parentId) throw new AppError('invalid_argument', 'Instagram 评论缺少同代次同帖归属证据');
    current.policy.bindSnapshotCommentTarget(code, mediaPk, parentId ? [parentId] : []);
    if (input.locator) current.policy.bindSnapshotRootContinuation(input.locator.after);
    if (input.parentLocator) current.policy.bindSnapshotParentContinuation(parentId!, input.parentLocator.after);
    const transport = await current.waitForGraphql('PolarisKeywordSearchExplorePageRelayQuery');
    // This native request is intercepted before dispatch. Its presence proves
    // the keyword client/module system is initialized before a public chunk is
    // injected; a script load event alone does not prove its modules executed.
    await loadInstagramCommentModules(current.page, deadline);
    const payload = parentId !== undefined
      ? await current.replayClientDefinedComments(transport, 'PolarisPostChildCommentsQuery', {
          parent_comment_id: parentId, after: input.parentLocator?.after ?? null, before: null, first: 15, last: null,
        })
      : await current.replayClientDefinedComments(transport, 'PolarisPostCommentsPaginationQuery', {
          media_id: mediaPk, after: input.locator!.after, first: 15, is_mobile_web: false, sort_order: 'popular',
        });
    const capture = await current.capture(document);
    const state = parentId !== undefined
      ? verifiedParentReplyConnection(payload, parentId)
      : extractManagedCommentsState(payload, { code, mediaPk });
    const nativeConnection = state.connection;
    const mapped = mapCommentsBatch(nativeConnection, input.root, mediaPk, capture, 'xhr');
    const next = parentId !== undefined
      ? (mapped.hasMore === true ? nextParentLocator(nativeConnection, code, mediaPk, parentId) : undefined)
      : (mapped.hasMore === true ? nextLocator(nativeConnection, code, mediaPk) : undefined);
    const contextOnly = state.identityBasis === 'request-context-only' || state.identityBasis === 'request-context';
    return {
      ...(parentId === undefined ? { rootEvidence: { code, mediaPk, rootIds: provenRootCommentIds(nativeConnection), collectedAt: mapped.collectedAt } } : {}),
      page: {
        contractVersion: 2, operation: 'comments', content: input.root, comments: mapped.comments,
        source: { method: 'xhr', pageUrl: 'https://www.instagram.com/explore/search/keyword/', tab: 'keyword shell / post comments',
          collectedAt: mapped.collectedAt, limitations: [
            parentId !== undefined
              ? '指定父回复来自一次原生查询；每条直接父关系均核对，父与帖子归属来自同身份有效根快照。'
              : '根评论续批来自一次同帖原生查询；使用前批已签发定位，排序参数为已证 desktop popular。',
            '本次未导航帖子或重读 SSR 评论批次；实际传输页为关键词壳，来源 URL 移除了身份探测关键词参数。',
            '公有静态客户端脚本通过 SRI；完整查询定义再次核对，不保存或复用认证头和传输模板。',
            '另有一次 identity-only 关键词读取用于主体核验；关键词壳导航与新评论原生批分别记录。',
            ...(contextOnly ? ['响应身份仅能由请求上下文关联，不声称响应自身独立证明帖子/父归属。'] : []),
            '平台 comment_count 与已读取条数是不同事实；未取得的评论不声称不存在。',
          ] },
        hasMore: mapped.hasMore === false ? false : mapped.hasMore === true ? true : null,
        ...(next !== undefined ? { nextCursor: next as unknown as NativeCursor } : {}),
        raw: { stateKind: 'xhr', connection: mapped.raw, identityBasis: state.identityBasis,
          platformContextReads: { ssrRootBatches: 0, nativeBatches: 1, identityProbeReads: 1, keywordShellNavigations: 1 },
          ...(capture.observation ? { observation: capture.observation } : {}) },
      },
    };
  }, {
    task: { documentUrl: document, readFamily: firstRoot ? 'post-state' : 'keyword-serp' },
    ...(options.signal ? { signal: options.signal } : {}),
    borrowedContext: { context: session.context, abortOwner: () => session.abortSdk(), ownRouteDrain: drain => session.ownRouteDrain(drain) },
    onUncertain: () => { session.uncertainTask = true; onUncertain(); },
  });
}

/** Explicit managed comments over an EXISTING F03 default generation. Each call
 * opens one fresh owned SDK, proves the restored material and viewer, reads at most
 * one new comment batch, then closes the SDK before returning. */
export function createInstagramVerifiedComments(deps: InstagramVerifiedCommentsDependencies) {
  if (!deps || typeof deps !== 'object' || Array.isArray(deps) || Object.keys(deps).some(key => !['strategy', 'open', 'workingOpen', 'restore', 'binding', 'invalidate', 'cleanupMs'].includes(key))) {
    throw new AppError('invalid_argument', 'Instagram 受管评论依赖无效');
  }
  if (!deps.strategy || typeof deps.open !== 'function') throw new AppError('invalid_argument', 'Instagram 受管评论依赖无效');
  const cleanupMs = deps.cleanupMs ?? 5000;
  if (!Number.isFinite(cleanupMs) || cleanupMs < 1 || cleanupMs > 10000) throw new AppError('invalid_argument', 'Instagram 受管评论清理预算无效');
  const restore = deps.restore ?? restoreStrategySessionWithProof;
  const binding = deps.binding ?? strategySessionBinding;
  const invalidate = deps.invalidate ?? revokeStrategyAccount;

  return async function readManagedComments(ref: ContentRef, options: AdapterCommentOptions, lease: SessionLease, provided?: Deadline): Promise<AdapterPage<CommentsV2>> {
    const input = validateInstagramCommentOptions(ref, options);
    assertSessionLease(lease, 'instagram');
    const deadline = sessionLeaseDeadline(lease, 'instagram') ?? provided ?? new Deadline(options.timeoutMs ?? presets.timeoutMs[options.preset ?? 'balanced']);
    deadline.remaining();
    if (options.signal?.aborted) throw new AppError('timeout', 'Instagram 当前评论读取已取消');
    return leaseOperation(lease, 'instagram', async () => {
      let phase: InstagramCommentStage = 'binding';
      let session: InstagramAuthSession | undefined;
      let operation: Promise<AdapterPage<CommentsV2>> | undefined;
      let closing: Promise<void> | undefined;
      let completed: AdapterPage<CommentsV2> | undefined;
      let rootEvidence: InstagramRootEvidence | undefined;
      let proofBinding: string | undefined;
      let observedRateLimit: AppError | undefined;
      let timer: NodeJS.Timeout | undefined, cleanupTimer: NodeJS.Timeout | undefined;
      let interrupted = false;
      const check = () => { if (interrupted || options.signal?.aborted) throw new AppError('timeout', 'Instagram 当前评论读取已取消或超时'); return deadline.remaining(); };
      const uncertain = () => retainSessionLeaseRoot(lease, 'instagram');
      const close = () => session ? (closing ??= session.close()) : Promise.resolve();
      let cancel!: (error: AppError) => void;
      const cancelled = new Promise<never>((_, reject) => { cancel = error => { interrupted = true; void close().catch(() => {}); reject(error); }; });
      const abort = () => cancel(new AppError('timeout', 'Instagram 当前评论读取已取消'));
      try {
        timer = setTimeout(() => cancel(new AppError('timeout', 'Instagram 受管评论预算已耗尽')), check());
        options.signal?.addEventListener('abort', abort, { once: true });
        operation = (async () => {
          const before = await binding(lease, 'instagram', deps.strategy); check();
          proofBinding = before;
          const parentProof = input.parentId !== undefined && input.parentLocator === undefined
            ? await loadInstagramParentEvidence(input.root.id, input.parentId, before) : undefined;
          check();
          // The identity-only read is an explicit, request-local product choice. It
          // never enters the content cursor scope and is a separate platform read.
          const intent: InstagramReadIntent = { purpose: 'identity-only', keyword: input.probeKeyword };
          phase = 'fresh-open'; session = await (deps.workingOpen??deps.open)(lease, deadline, intent, uncertain); check();
          phase = 'restore'; if(deps.workingOpen)await restoreStrategyWorkingSession(lease,'instagram',{...deps.strategy,openVerification:()=>deps.open(lease,deadline,intent,uncertain)},session,m=>{session!.expectedSubject=m.state.subject as string;});
          const expected = deps.workingOpen?authenticationMaterialProof(await readAuthenticationMaterial(()=>deps.strategy.capture(session!))):await restore(lease, 'instagram', deps.strategy, session); check();
          let invalidated = false;
          const distrust = async () => { if (invalidated) return; invalidated = true; try { await invalidate(lease, 'instagram', deps.strategy); } catch { uncertain(); throw new AppError('internal', 'Instagram 本地绑定失效持久化未确认'); } };
          const subjectChanged = () => Boolean(session!.expectedSubject && session!.observedSubject && session!.expectedSubject !== session!.observedSubject);
          try {
            phase = 'pre-capture';
            if (authenticationMaterialProof(await readAuthenticationMaterial(() => deps.strategy.capture(session!))) !== expected) { await distrust(); throw new AppError('login_required', 'Instagram 恢复材料与已验证代次不一致'); }
            check();
            phase = 'native-read';
            const valid = await deps.strategy.probe(session);
            if (subjectChanged()) { if(!deps.workingOpen)await distrust(); throw new AppError('login_required', 'Instagram 可信当前主体与受管绑定不一致'); }
            check();
            if (valid !== true || !session.observedSubject) throw new AppError('parse_failed', 'Instagram 当前批次身份未能证明，状态未知');
            phase = 'comment-read';
            const reading = await readCommentBatch(session, deadline, options, { ...input, ...(parentProof ? { parentProof } : {}) }, uncertain);
            rootEvidence = reading.rootEvidence;
            check();
            phase = 'post-capture';
            if(deps.workingOpen){await commitSamePrincipalRefresh(lease,'instagram',{...deps.strategy,openVerification:()=>deps.open(lease,deadline,intent,uncertain)},session);proofBinding=await binding(lease,'instagram',deps.strategy,session);}
            if (!deps.workingOpen&&(authenticationMaterialProof(await readAuthenticationMaterial(() => deps.strategy.capture(session!))) !== expected || await binding(lease, 'instagram', deps.strategy, session) !== before)) {
              await distrust(); throw new AppError('login_required', 'Instagram 当前取批期间材料或主体改变');
            }
            return reading.page;
          } catch (error) {
            if (!deps.workingOpen && !invalidated && isObservedInstagramLoginRequired(error)) await distrust();
            if (!deps.workingOpen && !invalidated && subjectChanged()) await distrust();
            if (!deps.workingOpen && !invalidated && !interrupted) { let proof: string | undefined; try { proof = authenticationMaterialProof(await readAuthenticationMaterial(() => deps.strategy.capture(session!))); } catch { /* unknown stays unknown */ } if (proof !== undefined && proof !== expected) await distrust(); }
            throw error;
          }
        })();
        completed = await Promise.race([operation, cancelled]);
      } catch (error) { throw managedCommentFailure(error, phase); }
      finally {
        if (timer) clearTimeout(timer);
        options.signal?.removeEventListener('abort', abort);
        const wasInterrupted = interrupted || options.signal?.aborted;
        interrupted = true;
        const settled = operation ? operation.then(() => {}, error => { if (error instanceof AppError && error.code === 'rate_limited') observedRateLimit = error; }) : Promise.resolve();
        try {
          const drain = (async () => {
            let failed = false;
            const observeClose = async () => { try { await close(); } catch { failed = true; } };
            await Promise.all([observeClose(), settled]); await observeClose();
            if (failed) throw Error('sdk-close-unconfirmed');
          })();
          await Promise.race([drain, new Promise<never>((_, reject) => { cleanupTimer = setTimeout(() => reject(Error('comments-owner-unconfirmed')), cleanupMs); })]);
        } catch {
          uncertain(); throw managedCommentFailure(new AppError('internal', 'Instagram 评论原SDK/任务未确认结束，保留根锁'), 'cleanup');
        } finally { if (cleanupTimer) clearTimeout(cleanupTimer); }
        if (wasInterrupted && observedRateLimit) throw managedCommentFailure(observedRateLimit, phase);
      }
      try { if (options.signal?.aborted) throw new AppError('timeout', 'Instagram 当前评论读取已取消'); deadline.remaining(); }
      catch (error) { throw managedCommentFailure(error, 'cleanup'); }
      if (rootEvidence && proofBinding) {
        await saveInstagramRootEvidence(rootEvidence, proofBinding);
        if (options.signal?.aborted) throw managedCommentFailure(new AppError('timeout', 'Instagram 当前评论读取已取消'), 'cleanup');
        deadline.remaining();
      }
      return completed!;
    });
  };
}
