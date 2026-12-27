import { AppError } from '../../core/errors.js';
import { resolveSurface } from '../../core/capabilities.js';
import { searchV2, listV2, detailV2, mediaV2 } from '../../core/bilibili-v2.js';
import type { ContentRef } from '../../core/contract-v2.js';
import type { AdapterListOptions, AdapterPage, AdapterSearchOptions, ContentAdapter, NativeCursor } from '../contract.js';
import type { ListV2, SearchV2 } from '../../core/contract-v2.js';
import type { SessionLease } from '../../core/session.js';
import { guardedBilibiliBatch } from './lists.js';
import type { Deadline } from '../../core/deadline.js';
export { resolveTimeoutMs as resolveBilibiliTimeoutMs } from './index.js';
import * as legacy from './index.js';

function checkRef(ref: ContentRef): void {
  if (ref.platform !== 'bilibili' || !ref.id) throw new AppError('invalid_argument', '内容引用不属于 bilibili 或缺少 ID');
}
/** Native cursors here are not public tokens; the caller must bind them to account and scope. */
export function createBilibiliContentAdapter(search: typeof legacy.search = legacy.search): ContentAdapter {
  return {
  platform: 'bilibili',
  async search({ keyword, cursor, limit, filters, paginationMode, page, ...timing }) {
    if (filters && Object.keys(filters).length) throw new AppError('unsupported', 'B站搜索暂不支持这些筛选条件');
    if (paginationMode !== undefined && paginationMode !== 'cursor') throw new AppError('invalid_argument', '无效的分页模式');
    if (paginationMode !== 'cursor') {
      if (cursor !== undefined) throw new AppError('invalid_argument', '非 cursor 模式不能传 cursor');
      return { ...searchV2(await search(keyword, { ...timing, page, limit })), nextCursor: null };
    }
    if (page !== undefined) throw new AppError('invalid_argument', 'cursor 模式不能传 page');
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) throw new AppError('invalid_argument', 'limit 必须是正整数');
    const nativePage = cursor === undefined ? 1 : cursor;
    if (typeof nativePage !== 'number' || !Number.isSafeInteger(nativePage) || nativePage < 1) throw new AppError('cursor_expired', '无效的 B站搜索续取位置');
    // Fetch one complete native batch. The caller must snapshot and deliver limit slices;
    // passing limit to legacy.search would truncate a page and skip its tail.
    const result = await search(keyword, { ...timing, page: nativePage });
    const converted = searchV2(result);
    return { ...converted, nextCursor: converted.hasMore === true && nativePage < Number.MAX_SAFE_INTEGER ? nativePage + 1 : null };
  },
  async list({ surface, parameters, cursor, limit, ...timing }) {
    if (cursor !== undefined && typeof cursor !== 'string') throw new AppError('cursor_expired', '无效的 B站列表续取位置');
    const keys = Object.keys(parameters ?? {});
    if (keys.some(key => key !== 'partitionId') || (parameters?.partitionId !== undefined && typeof parameters.partitionId !== 'string')) throw new AppError('invalid_argument', '无效的 B站列表参数');
    const scope = resolveSurface(surface, parameters?.partitionId as string | undefined);
    return listV2(await legacy.list({ ...timing, ...scope, cursor, limit }));
  },
  async comments(ref, options) { checkRef(ref); return legacy.comments(ref.id, options); },
  async detail(ref, options) { checkRef(ref); return detailV2(await legacy.detail(ref.id, options)); },
  async resolveMedia(ref, options) { checkRef(ref); return mediaV2(await legacy.resolveMedia(ref.id, options)); },
  };
}
/** One full native search batch; pagination storage and slicing belong to the caller. */
export function searchBilibiliBatchWithLease(options: AdapterSearchOptions, lease: SessionLease, deadline?: Deadline): Promise<AdapterPage<SearchV2>> {
  return guardedBilibiliBatch(lease, async owner => {
  const { keyword, cursor, limit, filters, paginationMode, page, ...timing } = options;
  if (filters && Object.keys(filters).length) throw new AppError('unsupported', 'B站搜索暂不支持这些筛选条件');
  if (paginationMode !== undefined && paginationMode !== 'cursor' || page !== undefined) throw new AppError('invalid_argument', '单批入口只接受 cursor 分页');
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000)) throw new AppError('invalid_argument', 'limit 必须为 1 至 1000 的整数');
  const nativePage = cursor === undefined ? 1 : cursor;
  if (typeof nativePage !== 'number' || !Number.isSafeInteger(nativePage) || nativePage < 1) throw new AppError('cursor_expired', '无效的 B站搜索续取位置');
  const result = searchV2(await legacy.searchBatchInner(keyword, nativePage, timing, lease, owner, deadline));
  return { ...result, nextCursor: result.hasMore === true && nativePage < Number.MAX_SAFE_INTEGER ? nativePage + 1 : null };
  });
}

/** One native list batch, without F02 snapshots or re-acquiring the platform lock. */
export function listBilibiliBatchWithLease(options: AdapterListOptions, lease: SessionLease, deadline?: Deadline): Promise<AdapterPage<ListV2>> {
  return guardedBilibiliBatch(lease, async owner => {
  const { surface, parameters, cursor, limit, ...timing } = options;
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000)) throw new AppError('invalid_argument', 'limit 必须为 1 至 1000 的整数');
  if (Object.keys(parameters ?? {}).some(key => key !== 'partitionId') || (parameters?.partitionId !== undefined && typeof parameters.partitionId !== 'string')) throw new AppError('invalid_argument', '无效的 B站列表参数');
  const scope = resolveSurface(surface, parameters?.partitionId as string | undefined);
  const native = await legacy.listBatchInner({ platform:'bilibili', ...scope }, cursor, timing, lease, owner, deadline);
  const result = listV2({ platform:'bilibili', ...scope, items:native.items, batch:native.batch, orderSource:native.orderSource, source:native.batch.source, nextCursor:null, hasMore:native.hasMore, ...(native.total !== undefined ? {total:native.total} : {}), fetchedAt:native.batch.collectedAt, fromSnapshot:false, cached:false, delivery:{offset:0,remaining:0,nativeBatchesRead:1,boundary:native.hasMore === false ? 'platform_end' : native.hasMore === true ? 'batch_end' : 'unknown'}, raw:native.raw });
  return { ...result, nextCursor: (native.continuation ?? null) as NativeCursor };
  });
}

export const bilibiliContentAdapter = createBilibiliContentAdapter();
