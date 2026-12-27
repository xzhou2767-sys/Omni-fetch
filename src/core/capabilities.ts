import { AppError } from './errors.js';
import type { ListKind } from './types.js';

export type Surface = 'popular/all' | 'home/feed' | 'channel/head-cards' | 'channel/feed';
export interface SurfaceScope { kind: ListKind; partitionId?: string }

/** Translate public surface names into the already verified Bilibili list scopes. */
export function resolveSurface(surface: string, partitionId?: string, kind?: ListKind): SurfaceScope {
  if (partitionId !== undefined && !partitionId.trim()) throw new AppError('invalid_argument', 'partitionId 不能为空');
  let scope: SurfaceScope;
  switch (surface) {
    case 'popular/all':
      if (partitionId !== undefined) throw new AppError('invalid_argument', 'popular/all 不接受 partitionId');
      scope = { kind: 'trending' }; break;
    case 'home/feed':
      if (partitionId !== undefined) throw new AppError('invalid_argument', 'home/feed 不接受 partitionId');
      scope = { kind: 'feed' }; break;
    case 'channel/head-cards':
      if (partitionId === undefined) throw new AppError('invalid_argument', 'channel/head-cards 必须指定 partitionId');
      scope = { kind: 'trending', partitionId }; break;
    case 'channel/feed':
      if (partitionId === undefined) throw new AppError('invalid_argument', 'channel/feed 必须指定 partitionId');
      scope = { kind: 'partition', partitionId }; break;
    default: throw new AppError('invalid_argument', `未知 surface: ${surface}`);
  }
  if (kind !== undefined && kind !== scope.kind) throw new AppError('invalid_argument', 'surface 与 kind 冲突');
  return scope;
}

/** Static capability facts, independent of login state and browser availability. */
export function capabilities(platform = 'bilibili') {
  if (platform !== 'bilibili') throw new AppError('unsupported', `不支持的平台: ${platform}`);
  return {
    platform,
    loginRequired: true,
    accountSlots: ['default'],
    accountSlotSupport: { default: true, named: true },
    operations: {
      search: { implemented: true, inputs: ['keyword', 'page', 'limit', 'paginationMode', 'cursor'], pagination: 'legacy: one page by default; explicit limit at most three pages; cursor mode: one native batch, snapshot remainder first', continuation: 'cursor mode uses local snapshot remainder; native page continuation when platform hasMore is known', contentTypes: ['video'] },
      detail: { implemented: true, inputs: ['bvid', 'url'], contentTypes: ['video'] },
      resolveMedia: { implemented: true, inputs: ['bvid', 'url', 'cid'], mediaTypes: ['video', 'audio'] },
      comments: { implemented: true, inputs: ['contentRef', 'parent', 'cursor', 'limit'], pagination: 'one native reply page; optional parent chain selects replies under a root comment', continuation: 'platform page pointer (pn) as an opaque f03 cursor', contentTypes: ['video', 'article'] },
      list: { implemented: true, pagination: 'one native batch per call; snapshot remainder first', surfaces: {
        'popular/all': { inputs: [], continuation: 'verified across batches' },
        'home/feed': { inputs: [], continuation: 'unknown beyond first batch' },
        'channel/head-cards': { inputs: ['partitionId'], continuation: 'unknown beyond first batch' },
        'channel/feed': { inputs: ['partitionId'], continuation: 'unknown beyond first batch' },
      }, contentTypes: ['video'] },
    },
  } as const;
}
