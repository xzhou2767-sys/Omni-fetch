import type { PositionV2, SourceV2 } from '../../core/contract-v2.js';
import { AppError } from '../../core/errors.js';
import { keywordParseFailed } from './search-diagnostics.js';
import { mapMediaNode, sanitizeNative } from './page-state.js';
import { normalizeInstagramRef } from './refs.js';

type ObjectValue = Record<string, unknown>;
const object = (value: unknown): ObjectValue | undefined => value && typeof value === 'object' && !Array.isArray(value) ? value as ObjectValue : undefined;
export interface KeywordEvidence {
  keyword: string;
  requestKeyword: string;
  pageUrl: string;
  collectedAt: string;
  requestName: string;
}
export interface KeywordBatch {
  positions: PositionV2[];
  source: SourceV2;
  orderSource: string;
  /** Platform facts/material only. Not a claim that product continuation is implemented. */
  native: { hasNextPage: boolean | null; endCursor?: string };
  raw: unknown;
}
export function validateKeywordInput(keyword: unknown, filters?: unknown): asserts keyword is string {
  if (typeof keyword !== 'string' || !keyword.trim() || keyword.length > 256) throw new AppError('invalid_argument', 'Instagram keyword 需要非空字符串（最多256字符）');
  if (filters !== undefined) {
    const value = object(filters);
    if (!value) throw new AppError('invalid_argument', 'Instagram filters 必须为对象');
    if (Object.keys(value).some(key => key !== 'surface')) throw new AppError('unsupported', 'Instagram keyword 不接受尚未取证的筛选或身份字段');
    if (value.surface !== undefined && value.surface !== 'keyword') throw new AppError('unsupported', '此方法只对应正常 keyword 入口，不替代账号或标签媒体');
  }
}
export function extractKeywordConnection(payload: unknown): ObjectValue {
  const envelope = object(payload), data = object(envelope?.data);
  if (Array.isArray(envelope?.errors) && envelope.errors.length) throw keywordParseFailed('response-graphql', 'Instagram keyword 响应包含平台错误，未伪装为空列表');
  const connection = object(data?.xdt_fbsearch__top_serp_graphql);
  if (!connection) throw keywordParseFailed('response-connection', 'Instagram 当前响应未包含已取证的 keyword SERP连接');
  return connection;
}
export function mapKeywordBatch(connection: ObjectValue, evidence: KeywordEvidence): KeywordBatch {
  validateKeywordInput(evidence.keyword);
  let page: URL;
  try { page = new URL(evidence.pageUrl); } catch { throw new AppError('parse_failed', 'Instagram keyword 来源URL无效'); }
  if (page.origin !== 'https://www.instagram.com' || page.pathname !== '/explore/search/keyword/' || page.searchParams.get('q') !== evidence.keyword || evidence.requestKeyword !== evidence.keyword || !evidence.requestName) {
    throw new AppError('parse_failed', 'Instagram keyword 页面/请求与目标完整查询不一致；不采用标签或账号页数据补齐');
  }
  if (typeof connection.query === 'string' && connection.query !== evidence.keyword) throw new AppError('parse_failed', 'Instagram keyword 响应明确回显了不同查询');
  if (!Array.isArray(connection.edges)) throw new AppError('parse_failed', 'Instagram keyword 缺少edges，不能当空结果');
  if (!connection.edges.length && !object(connection.page_info)) throw new AppError('parse_failed', 'Instagram keyword 空连接缺少同批分页事实');
  // Validate the ORIGINAL locator before projecting the enclosing business data.
  // An already-redacted cursor can be idempotent, but is no longer native material.
  const nativeInfo = object(connection.page_info);
  const endCursor = typeof nativeInfo?.end_cursor === 'string' && nativeInfo.end_cursor.length ? nativeInfo.end_cursor : undefined;
  if (endCursor !== undefined && sanitizeNative(endCursor) !== endCursor) throw new AppError('parse_failed', 'Instagram keyword 原生定位含需投影材料，拒绝保存已改变游标');
  const safe = sanitizeNative(connection) as ObjectValue;
  const edges = safe.edges as unknown[];
  const positions: PositionV2[] = [], projection: { edge: number; item?: number; kind: string }[] = [];
  const publicEdges: unknown[] = [];
  let privateOmitted = 0;
  for (const [edgeIndex, edge] of edges.entries()) {
    const node = object(object(edge)?.node);
    if (node?.__typename !== 'XDTTopSerpMediaGridUnit' || !Array.isArray(node.items) || !node.items.length) {
      positions.push({ kind: 'other', raw: edge }); projection.push({ edge: edgeIndex, kind: 'other' }); publicEdges.push(edge); continue;
    }
    const publicItems: unknown[] = [];
    for (const [itemIndex, item] of node.items.entries()) {
      const media = object(item);
      const privacy = [object(media?.user)?.is_private, object(media?.owner)?.is_private];
      // Supported aliases are independent evidence: an empty/public user object
      // cannot hide an explicit private owner (or the reverse). Unknown is not private.
      if (privacy.some(value => value === true)) {
        const conflict = privacy.includes(true) && privacy.includes(false);
        const unavailable = { scopeProjection: 'unavailable-private-media', nativeIdentity: { ...(typeof media?.pk === 'string' ? { pk: media.pk } : {}), ...(typeof media?.code === 'string' ? { code: media.code } : {}) }, reason: conflict ? '隐私别名明确冲突，保守不可交付，未保留正文/媒体候选' : '任一所有者别名明确私密，不在任务范围，未保留正文/媒体候选', privacyConflict: conflict };
        positions.push({ kind: 'other', raw: unavailable }); projection.push({ edge: edgeIndex, item: itemIndex, kind: 'unavailable' }); publicItems.push(unavailable); privateOmitted++; continue;
      }
      let ref;
      try { if (typeof media?.code === 'string') ref = normalizeInstagramRef({ platform: 'instagram', id: media.code }); } catch { /* unknown item remains other */ }
      if (!media || !ref) { positions.push({ kind: 'other', raw: item }); projection.push({ edge: edgeIndex, item: itemIndex, kind: 'other' }); publicItems.push(item); continue; }
      positions.push({ kind: 'content', item: mapMediaNode(media, ref) }); projection.push({ edge: edgeIndex, item: itemIndex, kind: 'content' }); publicItems.push(item);
    }
    publicEdges.push({ ...(object(edge) ?? {}), node: { ...node, items: publicItems } });
  }
  const info = object(safe.page_info);
  const hasNextPage = typeof info?.has_next_page === 'boolean' ? info.has_next_page : null;

  return {
    positions,
    orderSource: '当前关键词SERP的原生edge顺序，再按MediaGrid.items原序展开；不排序/去重',
    source: { method: 'xhr', pageUrl: sanitizeNative(evidence.pageUrl) as string, tab: 'keyword', collectedAt: evidence.collectedAt,
      limitations: ['关键词归属依据同次正常keyword URL与请求变量；不以标签/指定账号媒体代替。', 'Header/AccountsHCM空壳和未知单元保留other；没有账号或标签条目时不虚构其对象覆盖。', 'native页事实与end_cursor是已观察材料，不等于产品原生续批已通过。', ...(privateOmitted ? ['明确私密媒体已作不可用占位投影，正文/附件不保留。'] : [])] },
    native: { hasNextPage, ...(endCursor === undefined ? {} : { endCursor }) },
    raw: { connection: { ...safe, edges: publicEdges }, projection, requestContext: { keyword: evidence.keyword, requestName: evidence.requestName, authority: 'same-page-request-context' }, privateMediaOmitted: privateOmitted },
  };
}
