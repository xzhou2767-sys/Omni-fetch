import {opsIdentity} from '../../core/ops-audit.js';
import {dispatchOperation} from '../../core/admission.js';
import {loginSignal} from '../../core/login-control.js';
import {createInstagramWorkingOpener} from './leased-opener.js';
import type { ContentAdapter, AdapterSearchOptions, AdapterListOptions, AdapterCommentOptions, AdapterPage, NativeCursor } from '../contract.js';
import type { ContentRef, CommentsV2, ListV2, DetailV2, MediaV2, SearchV2, SourceV2 } from '../../core/contract-v2.js';
import type { CallOptions } from '../../core/types.js';
import type { Deadline } from '../../core/deadline.js';
import { Deadline as DeadlineClass } from '../../core/deadline.js';
import { AppError } from '../../core/errors.js';
import { presets } from '../../core/config.js';
import { browserProfileDir } from '../../core/config.js';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { lstat, readFile } from 'node:fs/promises';
import { assertOperationSupported, createPlatformRuntime, type AccountProbeOptions, type GuardedOperation, type PlatformRuntime } from '../runtime.js';
import { assertSessionLease, leaseOperation, withSessionLease, sessionLeaseDeadline, retainSessionLeaseRoot, strategySessionBinding, strategyPrincipalSession, strategyAccountBindingStatus, strategyAccountBindingDetail, type SessionLease } from '../../core/session.js';
import { assertManagedIdentity, assertRequestBindingContext, type RequestBindingContext } from '../request-context.js';
import { createInstagramVerifiedSearch, validateInstagramSearchOptions, type InstagramVerifiedSearchDependencies } from './verified-search.js';
import { createInstagramVerifiedComments, validateInstagramCommentOptions } from './managed-comments.js';
import { createInstagramManagedComposer } from './managed-composer.js';
import { createInstagramActiveProbe } from './active-probe.js';
import { instagramAccountProbeOptions } from './account-options.js';
import { loginInstagramDefault } from './account-login.js';
import { createInstagramLeasedOpener } from './leased-opener.js';
import type { InstagramReadIntent } from './verified-auth.js';
import { recordAccountObservation } from '../../core/accounts.js';
import { createInstagramAuthenticationStrategy, INSTAGRAM_UNBLOCKED_BY } from './authentication.js';
import { instagramCapabilities } from './capabilities.js';
import { instagramPostUrl, instagramTopicUrl, normalizeInstagramRef } from './refs.js';
import {
  extractPostState,
  extractTopicState,
  mapTopicBatch,
  mapCommentsBatch,
  postStateDetail,
  postStateMedia,
  parseJsonScripts,
  findFirstByKey,
  sanitizeNative,
  type InstagramCapture,
} from './page-state.js';
import { withInstagramPage } from './browser.js';

const TOPIC = /^[a-z0-9][a-z0-9-]{0,79}$/;

const LABELS: Record<GuardedOperation, string> = {
  search: '关键词搜索',
  list: '原生列表',
  detail: '帖子详情',
  resolveMedia: '媒体候选',
  comments: '评论',
};

export function instagramMethodBlocked(operation: GuardedOperation, detail = ''): AppError {
  return new AppError(
    'unsupported',
    'Instagram ' + LABELS[operation] + '尚未取得真实方法证据，本次交付未固化该入口' + (detail ? '：' + detail : ''),
    { hint: INSTAGRAM_UNBLOCKED_BY },
  );
}

function timeout(options: CallOptions = {}): number {
  if (options.timeoutMs !== undefined) {
    if (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0) throw new AppError('invalid_argument', 'timeoutMs 必须为有限正数');
    return options.timeoutMs;
  }
  if (options.preset !== undefined && !Object.hasOwn(presets.timeoutMs, options.preset)) throw new AppError('invalid_argument', '未知时间预算 preset');
  return presets.timeoutMs[options.preset ?? 'balanced'];
}

function budget(lease: SessionLease, options: CallOptions, provided?: Deadline): Deadline {
  return sessionLeaseDeadline(lease, 'instagram') ?? provided ?? new DeadlineClass(timeout(options));
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/** List scope is explicit: surface topic + parameters.topic (a native /popular/<slug>/ entry). */
export function validateInstagramList(options: AdapterListOptions): string {
  if (!options || options.surface !== 'topic') throw new AppError('unsupported', 'Instagram 列表当前仅支持 surface: topic（/popular/<slug>/ 原生话题网格）');
  const parameters = options.parameters ?? {};
  for (const key of Object.keys(parameters)) if (key !== 'topic') throw new AppError('unsupported', 'Instagram 话题列表不接受额外参数：' + key);
  const topic = parameters.topic;
  if (typeof topic !== 'string' || !TOPIC.test(topic)) throw new AppError('invalid_argument', 'Instagram 话题需要小写 slug（parameters.topic）');
  timeout(options);
  return topic;
}

function topicCursor(cursor: NativeCursor | undefined, topic: string): string | undefined {
  if (cursor === undefined) return undefined;
  const record = asRecord(cursor);
  if (!record || record.v !== 1 || record.kind !== 'topic' || record.topic !== topic || typeof record.after !== 'string' || !record.after) {
    throw new AppError('invalid_argument', 'Instagram 话题游标与当前范围不匹配');
  }
  if (sanitizeNative(record.after) !== record.after) throw new AppError('invalid_argument', 'Instagram 原生游标含已知敏感字段，不接受或重放');
  return record.after;
}

function commentsCursor(cursor: NativeCursor | undefined, code: string, mediaPk: string): string | undefined {
  if (cursor === undefined) return undefined;
  const record = asRecord(cursor);
  if (!record || record.v !== 1 || record.kind !== 'comments' || record.code !== code || record.mediaPk !== mediaPk || typeof record.after !== 'string' || !record.after) {
    throw new AppError('invalid_argument', 'Instagram 评论游标与当前帖子范围不匹配');
  }
  if (sanitizeNative(record.after) !== record.after) throw new AppError('invalid_argument', 'Instagram 原生游标含已知敏感字段，不接受或重放');
  return record.after;
}

function postSource(capture: InstagramCapture, tab: string, limitations: string[] = []): SourceV2 {
  return {
    method: 'page_state',
    pageUrl: sanitizeNative(capture.finalUrl) as string,
    tab,
    collectedAt: capture.collectedAt,
    limitations: [
      '内容取自导航 HTML 内嵌的 Relay 预取数据（page_state）；不是平台公开 API 契约。',
      '匿名页面可能对部分帖子显示注册弹窗；本读取只使用同一导航响应中已取得的数据。',
      '媒体签名 URL 保留原始过期时间；能否访问需调用方自行验证。',
      ...limitations,
    ],
  };
}

function browserOptions(options: CallOptions, lease: SessionLease) {
  return { ...(options.signal ? { signal: options.signal } : {}), onUncertain: () => retainSessionLeaseRoot(lease, 'instagram') };
}

async function capturePost(ref: ContentRef, options: CallOptions, deadline: Deadline, withPage: typeof withInstagramPage, lease: SessionLease): Promise<InstagramCapture> {
  return withPage(deadline, async page => {
    await page.navigate(instagramPostUrl(ref), deadline);
    await page.dismissDialogs();
    return page.capture(page.url);
  }, browserOptions(options, lease));
}

async function captureTopic(topic: string, options: CallOptions, deadline: Deadline, withPage: typeof withInstagramPage, lease: SessionLease): Promise<{ capture: InstagramCapture }> {
  return withPage(deadline, async page => {
    await page.navigate(instagramTopicUrl(topic), deadline);
    await page.dismissDialogs();
    return { capture: await page.capture(page.url) };
  }, browserOptions(options, lease));
}

function commentsSource(capture: InstagramCapture, method: 'page_state' | 'xhr', limitations: string[] = []): SourceV2 {
  return {
    method,
    pageUrl: sanitizeNative(capture.finalUrl) as string,
    tab: 'post comments',
    collectedAt: capture.collectedAt,
    limitations: [
      '根评论首批来自导航 HTML 的 comments_connection；当前公开路径未开放新的原生续批。',
      '平台 comment_count 与已读取条数是不同事实；未取得的评论不声称不存在。',
      '指定父评论回复尚未接入，传入 parent 会显式 unsupported。',
      ...limitations,
    ],
  };
}

export interface InstagramRuntimeDependencies {
  withPage?: typeof withInstagramPage;
  /** Trusted code-only registration for controlled integration. Never populated by
   * user JSON/env. Production assembles the active-generation reader below.
   * Core restore/binding/revoke are not replaceable. */
  managedSearch?: Pick<InstagramVerifiedSearchDependencies, 'strategy' | 'open' | 'cleanupMs' | 'workingOpen'>;
  /** Production uses true and requires a request-local explicit keyword. A fixed
   * intent is only for trusted assemblies/tests; no implicit production keyword. */
  activeProbe?: true | Readonly<{ intent: InstagramReadIntent }>;
  /** Code-only public human-login handler, never invoked by ordinary reads. */
  login?: typeof loginInstagramDefault;
  /** Test-only offline seam; production singleton never sets or exposes this. */
  exposeManagedSearch?: boolean;
}

/** Anonymous cursor identity never reads credentials. A local explicit revocation
 * rotates F03's epoch under the same root lock and invalidates old snapshots. */
export async function instagramAnonymousBinding(root = browserProfileDir('instagram')): Promise<string> {
  let epoch = 'unobserved';
  const file = path.join(root, 'list-session-epoch');
  try {
    const info = await lstat(file);
    if (!info.isFile() || info.isSymbolicLink() || info.size > 128) throw new Error('invalid epoch');
    epoch = (await readFile(file, 'utf8')).trim();
    if (!/^[a-f0-9]{32}$/.test(epoch)) throw new Error('invalid epoch');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new AppError('internal', 'Instagram 匿名游标代次无法安全读取');
  }
  return createHash('sha256').update('instagram-anonymous-v2:' + path.resolve(root) + ':' + epoch).digest('hex');
}

/** Code-only production registration; the account root is a lock/scope, never browser state. */
export function createInstagramRuntime(dependencies: InstagramRuntimeDependencies = {}) {
  const withPage = dependencies.withPage ?? withInstagramPage;
  const selected = dependencies.managedSearch;
  const managed = selected ? Object.freeze({ strategy: selected.strategy, open: selected.open, ...(selected.workingOpen?{workingOpen:selected.workingOpen}:{}), ...(selected.cleanupMs !== undefined ? { cleanupMs: selected.cleanupMs } : {}) }) : undefined;
  const managedSearch = managed ? createInstagramVerifiedSearch(managed) : undefined;
  const managedComments = managed ? createInstagramVerifiedComments(managed) : undefined;
  if (dependencies.activeProbe !== undefined && dependencies.activeProbe !== true) {
    const declared = dependencies.activeProbe as unknown;
    if (!declared || typeof declared !== 'object' || Array.isArray(declared) || Object.keys(declared).some(key => key !== 'intent')) throw new AppError('invalid_argument', 'Instagram 主动探测装配参数无效');
    if (!managed) throw new AppError('invalid_argument', 'Instagram 主动探测装配需要受管搜索依赖');
  }
  if (dependencies.activeProbe && !managed) throw new AppError('invalid_argument', 'Instagram 主动探测装配需要受管依赖');
  const fixedProbe = dependencies.activeProbe && dependencies.activeProbe !== true ? dependencies.activeProbe.intent : undefined;
  // Only an explicitly injected runtime gets this declaration; the production
  // singleton below uses the identity-qualified production declaration.
  // Production uses the static identity-qualified declaration. The offline seam
  // is only for synthetic integration and never selects production credentials;
  // an instance without a managed dependency cannot declare managed search.
  const commentsCapability = managed
    ? instagramCapabilities.operations.comments
    : { ...instagramCapabilities.operations.comments, nativeContinuationAvailable: false, identitySupport: { version: 1, anonymous: true, managedDefault: false } };
  const declarationBase = { ...instagramCapabilities, accountLifecycle: { ...instagramCapabilities.accountLifecycle,
    activeProbe: { ...instagramCapabilities.accountLifecycle.activeProbe, implemented: Boolean(dependencies.activeProbe && managed) },
    login: { ...instagramCapabilities.accountLifecycle.login, implemented: Boolean(dependencies.login) },
  } };
  const declaredCapabilities = dependencies.exposeManagedSearch === true && managed
    ? { ...declarationBase, operations: { ...instagramCapabilities.operations, comments: commentsCapability, search: { implemented: true, nativeContinuationAvailable: true, inputs: ['keyword', 'identity:managed/default', 'paginationMode:cursor'], evidence: 'offline test seam only; production is not exposed' } } }
    : managed
      ? { ...declarationBase, operations: { ...instagramCapabilities.operations, comments: commentsCapability } }
      : { ...declarationBase, operations: { ...instagramCapabilities.operations, comments: commentsCapability, search: { ...instagramCapabilities.operations.search, implemented: false, nativeContinuationAvailable: false, identitySupport: { version: 1, anonymous: false, managedDefault: false } } } };
  let runtime: PlatformRuntime;

  async function searchBatch(options: AdapterSearchOptions, lease: SessionLease, deadline?: Deadline): Promise<AdapterPage<SearchV2>> {
    if (Object.hasOwn(options, 'identity')) {
      assertManagedIdentity(options.identity);
      if (!managedSearch) throw new AppError('unsupported', 'Instagram 尚未注册受管搜索');
      validateInstagramSearchOptions(options);
      // The reader pins the complete keyword operation before any replay; a
      // platform change fails closed instead of dispatching an unreviewed query.
      return managedSearch(options, lease, deadline);
    }
    throw instagramMethodBlocked('search', '匿名搜索入口被重定向到登录页，且未取得登录后搜索的真实批次');
  }

  async function detailWithLease(ref: ContentRef, options: CallOptions = {}, lease: SessionLease): Promise<DetailV2> {
    const target = normalizeInstagramRef(ref);
    const deadline = budget(lease, options);
    const capture = await capturePost(target, options, deadline, withPage, lease);
    return postStateDetail(capture, target);
  }

  async function mediaWithLease(ref: ContentRef, options: CallOptions = {}, lease: SessionLease): Promise<MediaV2> {
    const target = normalizeInstagramRef(ref);
    const deadline = budget(lease, options);
    const capture = await capturePost(target, options, deadline, withPage, lease);
    return postStateMedia(capture, target);
  }

  async function listBatch(options: AdapterListOptions, lease: SessionLease, provided?: Deadline): Promise<AdapterPage<ListV2>> {
    const topic = validateInstagramList(options);
    const after = topicCursor(options.cursor, topic);
    if (after !== undefined) throw new AppError('unsupported', 'Instagram 话题原生续批的单批方法尚未验证');
    const deadline = budget(lease, options, provided);
    const { capture } = await captureTopic(topic, options, deadline, withPage, lease);
    const scripts = parseJsonScripts(capture.documentHtml);
    const connection = scripts.map(script => findFirstByKey(script, 'xig_logged_out_popular_search_media_info')).find(value => asRecord(value));
    if (!asRecord(connection)) throw new AppError('parse_failed', 'Instagram 话题页未包含可识别的媒体列表');
    const state = extractTopicState({ xig_logged_out_popular_search_media_info: connection }, 'page_state');
    const mapped = mapTopicBatch(state.connection, topic, capture, state.stateKind);
    const method = state.stateKind === 'xhr' ? 'xhr' as const : 'page_state' as const;
    return {
      contractVersion: 2,
      operation: 'list',
      surface: 'topic',
      positions: mapped.positions,
      source: {
        method,
        pageUrl: sanitizeNative(capture.finalUrl) as string,
        tab: 'popular/' + topic,
        collectedAt: mapped.collectedAt,
        limitations: [
          '话题网格顺序为页面原生顺序；未重排、未去重。',
          '首批来自页面状态；当前公开路径未开放新的原生续批。',
          '列表项不内联媒体候选；需要候选时对单项调用 detail / resolve_media。',
        ],
      },
      hasMore: mapped.hasMore === false ? false : null,
      raw: { stateKind: state.stateKind, connection: mapped.raw, requestName: mapped.requestName ?? null, ...(capture.observation ? { observation: capture.observation } : {}) },
    };
  }

  async function commentsBatch(ref: ContentRef, options: AdapterCommentOptions = {}, lease: SessionLease, provided?: Deadline): Promise<AdapterPage<CommentsV2>> {
    const root = normalizeInstagramRef(ref);
    timeout(options);
    if (Object.hasOwn(options, 'identity')) {
      // Strict shape first; the reader then pins material/viewer and one native batch.
      validateInstagramCommentOptions(root, options);
      if (!managedComments) throw new AppError('unsupported', 'Instagram 尚未注册受管评论');
      return managedComments(root, options, lease, provided);
    }
    if (options.identityProbeKeyword !== undefined) throw new AppError('invalid_argument', 'identityProbeKeyword 需要同时显式选择受管评论身份');
    if (options.parent) throw new AppError('unsupported', 'Instagram 指定父评论回复尚未取得真实证据；根评论可独立读取');
    const deadline = budget(lease, options, provided);
    if (options.cursor !== undefined) {
      const native = asRecord(options.cursor);
      const mediaPk = typeof native?.mediaPk === 'string' ? native.mediaPk : '';
      const after = commentsCursor(options.cursor, root.id, mediaPk);
      if (!mediaPk || !after) throw new AppError('invalid_argument', 'Instagram 评论游标缺少原生帖子身份');
      // The old method navigated to an SSR root batch and then fetched another
      // root batch. Keep cached remainders, but do not violate the one-new-batch
      // contract while a single-batch native method remains unverified.
      throw new AppError('unsupported', 'Instagram 根评论原生续批的单批方法尚未验证');
    }
    const capture = await capturePost(root, options, deadline, withPage, lease);
    const post = extractPostState(capture);
    const inner = asRecord(post.media.if_not_gated_logged_out) ?? post.media;
    if (inner.code !== root.id) throw new AppError('parse_failed', 'Instagram 页面帖子短码与评论请求不一致');
    const mediaPk = typeof inner.pk === 'string' ? inner.pk : undefined;
    if (!mediaPk) throw new AppError('parse_failed', 'Instagram 帖子对象缺少媒体 pk，无法续取评论');
    if (!post.comments) throw new AppError('parse_failed', 'Instagram 帖子未包含 comments_connection');
    const mapped = mapCommentsBatch(post.comments, root, mediaPk, capture, 'page_state');
    return {
      contractVersion: 2,
      operation: 'comments',
      content: root,
      comments: mapped.comments,
      source: commentsSource(capture, 'page_state'),
      hasMore: mapped.hasMore === false ? false : null,
      raw: { stateKind: 'page_state', connection: mapped.raw, ...(capture.observation ? { observation: capture.observation } : {}) },
    };
  }

  const adapter: ContentAdapter = {
    platform: 'instagram',
    async search(options: AdapterSearchOptions): Promise<AdapterPage<SearchV2>> {
      if (!Object.hasOwn(options, 'identity')) throw instagramMethodBlocked('search', '匿名搜索入口被重定向到登录页，且未取得登录后搜索的真实批次');
      assertManagedIdentity(options.identity);
      if (!managedSearch) throw new AppError('unsupported', 'Instagram 尚未注册受管搜索');
      validateInstagramSearchOptions(options);
      const deadline = new DeadlineClass(timeout(options));
      return runtime.transaction(lease => searchBatch(options, lease, deadline), deadline);
    },
    async list(options: AdapterListOptions): Promise<AdapterPage<ListV2>> {
      const deadline = new DeadlineClass(timeout(options));
      return runtime.transaction(lease => listBatch(options, lease, deadline), deadline);
    },
    async detail(ref: ContentRef, options: CallOptions = {}, lease?: SessionLease): Promise<DetailV2> {
      const target = normalizeInstagramRef(ref);
      return lease ? leaseOperation(lease, 'instagram', () => detailWithLease(target, options, lease)) : runtime.read('detail', (_adapter, owned) => detailWithLease(target, options, owned), new DeadlineClass(timeout(options)));
    },
    async resolveMedia(ref: ContentRef, options: CallOptions = {}, lease?: SessionLease): Promise<MediaV2> {
      const target = normalizeInstagramRef(ref);
      return lease ? leaseOperation(lease, 'instagram', () => mediaWithLease(target, options, lease)) : runtime.read('resolveMedia', (_adapter, owned) => mediaWithLease(target, options, owned), new DeadlineClass(timeout(options)));
    },
    async comments(ref: ContentRef, options: AdapterCommentOptions = {}, lease?: SessionLease): Promise<AdapterPage<CommentsV2>> {
      const target = normalizeInstagramRef(ref);
      if (lease) return leaseOperation(lease, 'instagram', () => commentsBatch(target, options, lease));
      const deadline = new DeadlineClass(timeout(options));
      return runtime.transaction(owned => commentsBatch(target, options, owned, deadline), deadline);
    },
  };

  const base = createPlatformRuntime<never>({
    adapter,
    authentication: createInstagramAuthenticationStrategy(),
    capabilities: declaredCapabilities,
    anonymousBatchOperations: ['search', 'list', 'comments'],
    searchBatch,
    listBatch,
    commentsBatch,
  });

  // Anonymous scope v2 intentionally rejects old v1 cursors: the old persistent
  // driver could not prove it had never adopted account state. No login claim.

  const read = <T>(kind: GuardedOperation, operation: (adapter: ContentAdapter, lease: SessionLease) => Promise<T>, deadline?: Deadline): Promise<T> => {
    assertOperationSupported(declaredCapabilities, kind);opsIdentity('anonymous');
    return withSessionLease('instagram', lease => leaseOperation(lease, 'instagram', () => dispatchOperation('instagram',kind,deadline,loginSignal(),()=>operation(base.adapter, lease))), deadline, { instagram: browserProfileDir('instagram', 'default') });
  };

  runtime = Object.freeze({
    ...base,
    login: dependencies.login ?? base.login,
    // These are separate facilities: local persisted material can be inspected
    // without pretending the unsupported generic login/probe path is implemented.
    bindingStatus: managed ? () => base.transaction(lease => strategyAccountBindingStatus(lease, 'instagram', managed.strategy)) : base.bindingStatus,
    bindingDetail: managed ? () => base.transaction(lease => strategyAccountBindingDetail(lease, 'instagram', managed.strategy)) : base.bindingDetail,
    principalBinding: async (lease: SessionLease, context?: RequestBindingContext) => {
      assertSessionLease(lease, 'instagram');
      if (context !== undefined) {
        assertRequestBindingContext(context);
        if (!managed) throw new AppError('unsupported', context.operation === 'search' ? 'Instagram 尚未注册受管搜索' : 'Instagram 尚未注册受管评论');
        return strategyPrincipalSession(lease, 'instagram', managed.strategy);
      }
      return undefined;
    },
    loginStatus: dependencies.activeProbe && managed ? async (options?: AccountProbeOptions) => {
      // Read-only: one existing generation, one identity-only observation, no new
      // publication/login. A missing viewer is unknown, never a proven logout.
      const input = instagramAccountProbeOptions(options, fixedProbe?.keyword);
      const deadline = new DeadlineClass(input.timeoutMs);
      const activeProbe = createInstagramActiveProbe({
        strategy: managed.strategy,
        open: managed.open,
        ...(managed.cleanupMs !== undefined ? { cleanupMs: managed.cleanupMs } : {}),
        intent: { purpose: 'identity-only', keyword: input.keyword },
      });
      const check = () => { if (input.signal?.aborted) throw new AppError('timeout', 'Instagram 主动探测已取消'); deadline.remaining(); };
      check();
      const observation = await base.transaction(async lease => {
        check();
        const value = await dispatchOperation('instagram','login_status',deadline,input.signal,()=>activeProbe(lease,input.signal));
        // Do not start publishing a historical success after the call expired.
        check();
        await recordAccountObservation(browserProfileDir('instagram'), value);
        check();
        return value;
      }, deadline);
      check();
      return { platform: 'instagram', ...observation };
    } : async () => { throw new AppError('unsupported', 'Instagram 主动登录探测尚未接入；本地绑定快照不是实时登录状态'); },
    binding: async (lease: SessionLease, context?: RequestBindingContext) => {
      assertSessionLease(lease, 'instagram');
      if (context !== undefined) {
        assertRequestBindingContext(context);
        if (!managed) throw new AppError('unsupported', context.operation === 'search' ? 'Instagram 尚未注册受管搜索' : 'Instagram 尚未注册受管评论');
        // No memo: every readPage scope check uses the current real F03 generation
        // under this same lease, including offline remainders and fetch failures.
        return strategySessionBinding(lease, 'instagram', managed.strategy);
      }
      return instagramAnonymousBinding();
    },
    read,
  });
  return runtime;
}

const instagramProductionManaged = createInstagramManagedComposer({ open: createInstagramLeasedOpener({ cleanupMs: 2000 }), cleanupMs: 2000 });
export const instagramRuntime = createInstagramRuntime({ managedSearch: {...instagramProductionManaged.managedSearch,workingOpen:createInstagramWorkingOpener({cleanupMs:5000})}, activeProbe: true, login: loginInstagramDefault });
export const instagramContentAdapter = instagramRuntime.adapter;
export { instagramCapabilities } from './capabilities.js';
export { normalizeInstagramRef, instagramPostUrl, instagramTopicUrl, parseInstagramUrl, INSTAGRAM_ORIGIN } from './refs.js';
export type { InstagramTarget } from './refs.js';
export { mapMediaNode, postStateDetail, postStateMedia, mapTopicBatch, mapCommentsBatch, extractPostState, extractTopicState, extractCommentsState, parseJsonScripts, findFirstByKey } from './page-state.js';
