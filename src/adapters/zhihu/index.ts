import type { AdapterCommentOptions, AdapterListOptions, AdapterSearchOptions, AdapterPage, ContentAdapter } from '../contract.js';
import type { CommentsV2, ContentRef, DetailV2, ListV2, MediaV2, SearchV2 } from '../../core/contract-v2.js';
import type { Deadline } from '../../core/deadline.js';
import type { SessionLease } from '../../core/session.js';
import { browserProfileDir } from '../../core/config.js';
import { localAccountStatus } from '../../core/accounts.js';
import { AppError } from '../../core/errors.js';
import type { GuardedOperation, PlatformRuntime } from '../runtime.js';
import { zhihuCapabilities } from './capabilities.js';
import { scopedZhihuCallerListBatch } from './caller-page.js';
import { scopedZhihuCallerSearchBatch } from './caller-search.js';
import { readZhihuCallerDetail, readZhihuCallerMedia } from './caller-entity.js';
import { scopedZhihuCallerCommentsBatch } from './caller-comments.js';
export { readZhihuCallerComments } from './caller-comments.js';
export { readZhihuCallerDetail, readZhihuCallerMedia } from './caller-entity.js';
export { readZhihuCallerSearch, zhihuCallerSearchBatch } from './caller-search.js';
export { readZhihuCallerList, parseZhihuCallerExplore, zhihuCallerListBatch } from './caller-page.js';
export { zhihuCallerPageSchema, ZHIHU_INPUT_LIMITS } from './caller-input.js';

export { parseZhihuInput, zhihuUrl, normalizeZhihuParent, type ZhihuKind, type ZhihuRef } from './refs.js';
export { classifyZhihuFailure, isZhihuChallengePage, zhihuErrorEnvelope, type ZhihuErrorEnvelope, type ZhihuObservedFailure } from './errors.js';
export { zhihuCapabilities } from './capabilities.js';
export { parseZhihuPageState, zhihuExploreSections, zhihuExploreList, zhihuExploreFromHtml, type ZhihuExploreOptions, type ZhihuExploreSection } from './explore.js';

/** The single actionable hint for every unimplemented Zhihu operation. */
export const ZHIHU_PENDING_HINT = '知乎已开放调用方 /explore 列表和综合搜索输入。搜索原生边界由调用方提交新响应。详情支持 Q/article DOM 与 answer/article page_state。媒体支持文章原生封面与DOM正文图片、视频。评论支持三类根首批、Q/answer/article 根线程与 Q 非根指定父的已证快照范围，以及 Q 根评论三批已证原生边界。文章指定根线程、文章DOM正文与图片/视频已验证，账号采用调用方专用原生profile。见 docs/zhihu-comments-method.md 与 specs/F07C-zhihu-adapter/validation.md';

export function zhihuPending(operation: string): AppError {
  return new AppError('unsupported', `知乎${operation}尚未交付（当前公开能力不支持）`, { hint: ZHIHU_PENDING_HINT });
}

/**
 * Only evidenced explore/search, representation-specific entities and narrow comment imports are enabled. Every unverified operation
 * rejects rather than fabricating data or falling back to a profile/platform.
 * Public caller-input pagination is profileless, not a managed-account runtime.
 */
export const zhihuContentAdapter: ContentAdapter = {
  platform: 'zhihu',
  search: async (options: AdapterSearchOptions): Promise<AdapterPage<SearchV2>> => scopedZhihuCallerSearchBatch(options),
  list: async (options: AdapterListOptions): Promise<AdapterPage<ListV2>> => scopedZhihuCallerListBatch(options),
  detail: async (ref, options, lease) => { if (lease !== undefined) throw zhihuPending('受管身份实体'); return readZhihuCallerDetail(ref, options); },
  resolveMedia: async (ref, options, lease) => { if (lease !== undefined) throw zhihuPending('受管身份媒体'); return readZhihuCallerMedia(ref, options); },
  comments: async (ref: ContentRef, options?: AdapterCommentOptions): Promise<AdapterPage<CommentsV2>> => scopedZhihuCallerCommentsBatch(ref, options),
};

/**
 * Managed identity remains deliberately unavailable. Public caller-input list
 * delivery is profileless and separate from this managed-account runtime.
 * Never synthesize a SessionLease or claim the caller declaration is login proof.
 */
export const zhihuRuntime: PlatformRuntime = Object.freeze({
  adapter: zhihuContentAdapter,
  capabilities: () => JSON.parse(JSON.stringify(zhihuCapabilities)) as unknown,
  accountStatus: () => localAccountStatus('zhihu', { zhihu: browserProfileDir('zhihu') }),
  bindingStatus: async () => ({ status: 'missing' as const }),
  transaction: async <T>(_task: (lease: SessionLease) => Promise<T>, _deadline?: Deadline): Promise<T> => { throw zhihuPending('账户会话'); },
  read: async <T>(_kind: GuardedOperation, _operation: (adapter: ContentAdapter, lease: SessionLease) => Promise<T>, _deadline?: Deadline): Promise<T> => { throw zhihuPending('读取'); },
  binding: async (_lease: SessionLease): Promise<string> => { throw zhihuPending('会话绑定'); },
  revoke: async (): Promise<void> => { throw zhihuPending('账户撤销'); },
  loginStatus: async (): Promise<{ platform: string; loggedIn: boolean; checkedAt: string; accountHint?: string; hint?: string }> => { throw zhihuPending('登录探测'); },
  login: async (): Promise<void> => { throw zhihuPending('人工登录'); },
  searchBatch: async (): Promise<AdapterPage<SearchV2>> => { throw zhihuPending('搜索'); },
  listBatch: async (): Promise<AdapterPage<ListV2>> => { throw zhihuPending('列表'); },
  commentsBatch: async (): Promise<AdapterPage<CommentsV2>> => { throw zhihuPending('评论'); },
});
