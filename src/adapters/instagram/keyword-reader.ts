import type { Deadline } from '../../core/deadline.js';
import { AppError } from '../../core/errors.js';
import { markKeywordMappingFailure } from './search-diagnostics.js';
import { extractKeywordConnection, mapKeywordBatch, validateKeywordInput, type KeywordBatch } from './keyword.js';
import { sanitizeNative } from './page-state.js';
import type { InstagramPageSession } from './browser.js';
import { assertKeywordQueryDefinition, type KeywordQueryVerifier } from './keyword-query.js';
import { createHash } from 'node:crypto';

const QUERY = 'PolarisKeywordSearchExplorePageRelayQuery';
export interface KeywordLocator { v: 1; kind: 'keyword-serp'; keyword: string; after: string; searchSession: string; serpSession: string }
export interface KeywordRead { batch: KeywordBatch; next?: KeywordLocator; facts: { nativeBatchesRead: 1; clientDefinition: true } }
const subjects = new WeakMap<KeywordRead, string>();
/** Backend-only proof. Never copy this value to source/raw/public responses. */
export function keywordSubject(read: KeywordRead): string | undefined { return subjects.get(read); }
function object(value: unknown): Record<string, any> | undefined { return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, any> : undefined; }
export function validateKeywordLocator(value: unknown, keyword: string): asserts value is KeywordLocator {
  const c = object(value);
  if (!c || Object.keys(c).some(k => !['v','kind','keyword','after','searchSession','serpSession'].includes(k)) || c.v !== 1 || c.kind !== 'keyword-serp' || c.keyword !== keyword || ![c.after,c.searchSession,c.serpSession].every(x => typeof x === 'string' && x.length > 0 && x.length <= 65536 && sanitizeNative(x) === x)) throw new AppError('invalid_argument', 'Instagram keyword 原生游标与完整查询/业务会话不一致');
}
/** Uses the stable task policy and route owner. It never removes/replaces their
 * routing rules, adds a body listener, or performs an identity side-request.
 * `verifier` is a trusted code-only local-fixture seam; production callers use
 * the pinned complete-definition check. */
export async function readKeywordPage(session: InstagramPageSession, deadline: Deadline, keyword: string, continuation?: unknown, verifier: KeywordQueryVerifier = assertKeywordQueryDefinition): Promise<KeywordRead> {
  validateKeywordInput(keyword); if (continuation !== undefined) validateKeywordLocator(continuation, keyword);
  const cursor = continuation as KeywordLocator | undefined;
  const target = 'https://www.instagram.com/explore/search/keyword/?q=' + encodeURIComponent(keyword);
  await session.navigate(target, deadline);
  const template = await session.waitForGraphql(QUERY, deadline);
  const first = object(template.variables);
  if (!first || first.query !== keyword || Object.keys(first).some(k => !['query','search_session_id','serp_session_id'].includes(k)) || ![first.search_session_id,first.serp_session_id].every(x => typeof x === 'string' && x && x.length <= 65536 && sanitizeNative(x) === x)) throw new AppError('unsupported','Instagram 当前完整keyword变量形状未匹配，未忽略未知参数');
  const doc = new URLSearchParams(template.postData).get('doc_id');
  if (!doc?.trim() || doc.length > 256) throw new AppError('unsupported','Instagram 当前任务模板缺少可核对的客户端doc身份');
  // The old check only proved that *a* SERP field was present. The complete
  // operation (two root fields, argument binding and every nested path) is now
  // pinned; a platform change fails before any replay.
  await verifier(session.page, QUERY, template.postData);
  const variables = cursor ? { ...first, query: keyword, search_session_id: cursor.searchSession, serp_session_id: cursor.serpSession, after: cursor.after } : first;
  const payload = await session.replayGraphql(template, variables, deadline);
  let batch: KeywordBatch;
  try { batch = mapKeywordBatch(extractKeywordConnection(payload), {keyword,requestKeyword:keyword,pageUrl:target,collectedAt:new Date().toISOString(),requestName:QUERY}); }
  catch (error) { throw markKeywordMappingFailure(error); }
  const read: KeywordRead = {batch,facts:{nativeBatchesRead:1,clientDefinition:true},...(batch.native.hasNextPage !== false && batch.native.endCursor ? {next:{v:1,kind:'keyword-serp',keyword,after:batch.native.endCursor,searchSession:variables.search_session_id,serpSession:variables.serp_session_id} as KeywordLocator}: {})};
  const subject = object(object(object(payload)?.data)?.xdt_viewer)?.user?.id;
  if (typeof subject === 'string' && subject && !['0','-1'].includes(subject)) subjects.set(read, createHash('sha256').update(subject).digest('hex'));
  return read;
}
