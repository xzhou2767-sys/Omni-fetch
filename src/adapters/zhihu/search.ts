import { z } from 'zod';
import { AppError } from '../../core/errors.js';
import type { ContentV2, PositionV2, SearchV2 } from '../../core/contract-v2.js';
import type { AdapterPage } from '../contract.js';
import { classifyZhihuFailure } from './errors.js';
import { ZHIHU_RESPONSE_URL_MAX_CHARS } from './caller-input.js';

/** Real caller UI evidence: 2026-11-06 full request queries, offsets 0 -> 20. No I/O. */
const DEFAULTS = Object.freeze({ gk_version: 'gz-gaokao', t: 'general', correction: '1', limit: '20', filter_fields: '', show_all_topics: '0', search_source: 'Normal', zhida_source: 'ai_search_general' });
const BOOTSTRAP_KEYS = [...Object.keys(DEFAULTS), 'q', 'offset', 'lc_idx'];
const CONTINUATION_KEYS = [...BOOTSTRAP_KEYS, 'search_hash_id', 'vertical_info'];
const ID = /^[1-9][0-9]{0,19}$/;
const uint = /^(0|[1-9][0-9]*)$/;
const metaSchema = z.object({ keyword: z.string().min(1).max(1024), pageUrl: z.string().max(8192), responseUrl: z.string().max(ZHIHU_RESPONSE_URL_MAX_CHARS), collectedAt: z.string().datetime({ offset: true }), httpStatus: z.number().int().min(100).max(599) }).strict();
export type ZhihuSearchObservation = z.infer<typeof metaSchema>;
export interface ZhihuSearchContinuation { v: 1; kind: 'zhihu-caller-search'; keyword: string; previousResponseUrl: string; nativeNextUrl: string }
const invalid = (message: string): never => { throw new AppError('invalid_argument', message); };
const unsupported = (): never => { throw new AppError('unsupported', '知乎搜索请求参数超出已取证的普通 UI 综合入口', { hint: '保留实际来源重新取证；不忽略未知字段或自动改写查询' }); };
const parseFailed = (): never => { throw new AppError('parse_failed', '知乎搜索响应或原生定位不符合本次已取证结构'); };
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

function url(value: string): URL {
  let result: URL; try { result = new URL(value); } catch { return invalid('知乎搜索来源 URL 无效'); }
  if (result.href !== value || result.protocol !== 'https:' || result.username || result.password || result.port || result.hash) return invalid('知乎搜索 URL 不能含凭据、片段或非规范来源');
  const seen = new Set<string>();
  for (const key of result.searchParams.keys()) { if (seen.has(key)) return invalid('知乎搜索 URL 不接受重复 query 键'); seen.add(key); }
  return result;
}
function exactKeys(p: URLSearchParams, keys: readonly string[]): boolean { return [...p.keys()].length === keys.length && keys.every(k => p.has(k)); }
function offset(p: URLSearchParams, key: string): number { const v = p.get(key); if (!v || !uint.test(v) || !Number.isSafeInteger(Number(v))) return invalid('知乎搜索原生偏移必须是非负安全整数字符串'); return Number(v); }
function defaults(p: URLSearchParams, keyword: string): void {
  if (p.get('q') !== keyword) return invalid('知乎搜索响应与调用方 keyword 不一致');
  for (const [key, value] of Object.entries(DEFAULTS)) if (p.get(key) !== value) return unsupported();
}
/** Includes every observed parameter, not just q/t/offset/limit. */
function request(value: string, keyword: string): URL {
  if (value.length > ZHIHU_RESPONSE_URL_MAX_CHARS) throw new AppError('unsupported', '知乎搜索responseUrl超出8192字符消费边界，不能签发或续用该原生定位', {hint:'不截断query、不放宽接收上限；旧快照不变，请调用方正常重新取证受支持的首批/原生定位'});
  const u = url(value);
  if (u.origin !== 'https://www.zhihu.com' || u.pathname !== '/api/v4/search_v3') return invalid('知乎搜索响应不是已取证的页面自身请求');
  const p = u.searchParams, at = offset(p, 'offset'); defaults(p, keyword);
  if (!exactKeys(p, at === 0 ? BOOTSTRAP_KEYS : CONTINUATION_KEYS)) return unsupported();
  if (p.get('lc_idx') !== String(at)) return invalid('知乎搜索前端索引与原生偏移矛盾');
  if (at > 0 && (!/^[a-f0-9]{32}$/.test(p.get('search_hash_id') ?? '') || !/^[0-9]+(?:,[0-9]+){11}$/.test(p.get('vertical_info') ?? ''))) return unsupported();
  return u;
}
function queryKey(p: URLSearchParams): string { return JSON.stringify([...p].sort(([a], [b]) => a.localeCompare(b))); }

/** Closed observed frontend rewrite ONLY: API host/path, omit advert_count=0, lc_idx:=next.offset. */
export function zhihuSearchExpectedRequest(nativeNextUrl: string, previousResponseUrl: string, keyword: string): string {
  const previous = request(previousResponseUrl, keyword), next = url(nativeNextUrl), p = next.searchParams;
  if (next.origin !== 'https://api.zhihu.com' || next.pathname !== '/search_v3') return invalid('知乎搜索 next 不属于已取证的原生定位');
  if (!exactKeys(p, [...CONTINUATION_KEYS, 'advert_count'])) return unsupported();
  defaults(p, keyword);
  const before = offset(previous.searchParams, 'offset'), after = offset(p, 'offset');
  if (after !== before + 20 || p.get('lc_idx') !== String(before)) return parseFailed();
  if (p.get('advert_count') !== '0') return unsupported();
  if (!/^[a-f0-9]{32}$/.test(p.get('search_hash_id') ?? '') || !/^[0-9]+(?:,[0-9]+){11}$/.test(p.get('vertical_info') ?? '')) return unsupported();
  if (before > 0 && p.get('search_hash_id') !== previous.searchParams.get('search_hash_id')) return invalid('知乎搜索 next 属于另一原生查询上下文');
  const actual = new URL('https://www.zhihu.com/api/v4/search_v3');
  for (const [key, value] of p) if (key !== 'advert_count') actual.searchParams.set(key, key === 'lc_idx' ? String(after) : value);
  actual.searchParams.sort();
  request(actual.href, keyword); return actual.href;
}

/** Also validates legacy signed continuation before any caller-action prompt at a native boundary. */
export function zhihuSearchContinuationRequest(value: unknown, keyword: string): string {
  if (!record(value) || value.v !== 1 || value.kind !== 'zhihu-caller-search' || value.keyword !== keyword || typeof value.nativeNextUrl !== 'string' || typeof value.previousResponseUrl !== 'string' || Object.keys(value).some(k => !['v', 'kind', 'keyword', 'nativeNextUrl', 'previousResponseUrl'].includes(k))) return invalid('知乎搜索原生游标结构或查询范围无效');
  return zhihuSearchExpectedRequest(value.nativeNextUrl, value.previousResponseUrl, keyword);
}

export function assertZhihuSearchObservation(meta: ZhihuSearchObservation, expected?: ZhihuSearchContinuation): URL {
  const parsed = metaSchema.safeParse(meta); if (!parsed.success || !meta.keyword.trim() || !Number.isFinite(Date.parse(meta.collectedAt))) return invalid('知乎搜索观察 metadata 无效');
  const page = url(meta.pageUrl);
  if (page.origin !== 'https://www.zhihu.com' || page.pathname !== '/search' || !exactKeys(page.searchParams, ['q', 'type']) || page.searchParams.get('q') !== meta.keyword || page.searchParams.get('type') !== 'content') return invalid('知乎搜索最终页面与查询范围不一致');
  const actual = request(meta.responseUrl, meta.keyword);
  if (!expected) { if (offset(actual.searchParams, 'offset') !== 0) return invalid('知乎搜索首批必须是已取证的原生 offset 0'); }
  else {
    const wanted = new URL(zhihuSearchContinuationRequest(expected, meta.keyword));
    if (queryKey(wanted.searchParams) !== queryKey(actual.searchParams)) return invalid('知乎搜索新响应与签名状态中的完整 native next 查询不一致');
  }
  return actual;
}

/** Linear inert HTML text projection. No DOM, script evaluation, network or unbounded regex search. */
export function zhihuHtmlText(html: string, check: () => void = () => {}): string {
  const pieces: string[] = []; let i = 0, skip: string | undefined;
  while (i < html.length) {
    check(); const start = html.indexOf('<', i);
    if (start < 0) { if (!skip) pieces.push(html.slice(i)); break; }
    if (!skip) pieces.push(html.slice(i, start));
    if (html.startsWith('<!--', start)) { const end = html.indexOf('-->', start + 4); if (end < 0) break; i = end + 3; continue; }
    if (!/[A-Za-z/!]/.test(html[start + 1] ?? '')) { if (!skip) pieces.push('<'); i = start + 1; continue; }
    let end = start + 1, quote: string | undefined;
    for (; end < html.length; end++) { if ((end & 1023) === 0) check(); const c = html[end]!; if (quote) { if (c === quote) quote = undefined; } else if (c === '"' || c === "'") quote = c; else if (c === '>') break; }
    if (end === html.length) { if (!skip) pieces.push(html.slice(start)); break; }
    const tag = /^<\/?([A-Za-z][A-Za-z0-9:-]*)/.exec(html.slice(start, end + 1)); const name = tag?.[1]?.toLowerCase(); const closing = html[start + 1] === '/';
    if (skip) { if (closing && name === skip) skip = undefined; }
    else if (!closing && (name === 'script' || name === 'style')) skip = name;
    else if (name === 'br' || closing && ['p','div','li','tr','h1','h2','h3','blockquote','pre'].includes(name ?? '')) pieces.push('\n');
    i = end + 1;
  }
  check();
  return pieces.join('').replace(/&(#x[0-9a-f]{1,8}|#[0-9]{1,8}|amp|lt|gt|quot|apos|nbsp);/gi, (all, key: string) => {
    if (key.startsWith('#')) { const n = /^#x/i.test(key) ? Number.parseInt(key.slice(2), 16) : Number.parseInt(key.slice(1), 10); return n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : all; }
    return ({ amp:'&',lt:'<',gt:'>',quot:'"',apos:"'",nbsp:' ' } as Record<string,string>)[key.toLowerCase()] ?? all;
  }).replace(/[ \t\f\v]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}
function position(entry: unknown, check: () => void): PositionV2 {
  if (!record(entry) || entry.type !== 'search_result' || !record(entry.object)) return { kind: 'other', raw: entry };
  const o = entry.object, kind = o.type, id = o.id;
  if (typeof kind !== 'string' || !['question','answer','article'].includes(kind) || typeof id !== 'string' || !ID.test(id)) return { kind: 'other', raw: entry };
  const item: ContentV2 = { ref: { platform:'zhihu', id:kind + '/' + id }, type: kind === 'article' ? 'article' : 'text', raw: entry };
  if (typeof o.title === 'string' && o.title) item.title = zhihuHtmlText(o.title, check);
  if (typeof o.content === 'string') item.text = zhihuHtmlText(o.content, check);
  if (record(o.author) && typeof o.author.name === 'string' && o.author.name) item.author = o.author.name;
  if (kind === 'question') item.url = 'https://www.zhihu.com/question/' + id;
  else if (kind === 'article') item.url = 'https://zhuanlan.zhihu.com/p/' + id;
  else if (record(o.question) && typeof o.question.id === 'string' && ID.test(o.question.id)) item.url = 'https://www.zhihu.com/question/' + o.question.id + '/answer/' + id;
  const created = o.created_time ?? o.created;
  if (typeof created === 'number' && Number.isFinite(created) && created > 0) { const d = new Date(created * 1000); if (!Number.isNaN(d.getTime())) item.publishedAt = d.toISOString(); }
  const stats = Object.fromEntries([['like',o.voteup_count],['reply',o.comment_count],['favorite',o.favorites_count]].filter(([,v]) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0));
  if (Object.keys(stats).length) item.stats = stats;
  return { kind:'content', item };
}

/** Private pure semantic mapping; public caller import must bound and redact before persistence. */
export function zhihuSearchBatch(payload: unknown, meta: ZhihuSearchObservation, expected?: ZhihuSearchContinuation, check: () => void = () => {}): AdapterPage<SearchV2> {
  check(); assertZhihuSearchObservation(meta, expected);
  if (meta.httpStatus !== 200) {
    const code = record(payload) && record(payload.error) && typeof payload.error.code === 'number' ? payload.error.code : undefined;
    const error = classifyZhihuFailure({status:meta.httpStatus,contentType:'application/json',...(code === undefined ? {} : {body:JSON.stringify({error:{code}})})});
    if (error) throw error;
    throw new AppError('unsupported', '知乎搜索仅取证了HTTP200页面自身JSON业务响应');
  }
  if (record(payload) && record(payload.error) && typeof payload.error.code === 'number') { const error = classifyZhihuFailure({ status:200, body:JSON.stringify({error:{code:payload.error.code}}) }); if (error) throw error; }
  if (!record(payload) || !Array.isArray(payload.data) || !record(payload.paging) || typeof payload.paging.is_end !== 'boolean') return parseFailed();
  if (payload.data.length > 1000) return invalid('知乎搜索输入超过单批1000位置上限');
  const positions = payload.data.map(entry => { check(); return position(entry, check); });
  let nextCursor: ZhihuSearchContinuation | undefined;
  if (!payload.paging.is_end) {
    if (typeof payload.paging.next !== 'string') return parseFailed();
    zhihuSearchExpectedRequest(payload.paging.next, meta.responseUrl, meta.keyword);
    nextCursor = { v:1, kind:'zhihu-caller-search', keyword:meta.keyword, previousResponseUrl:meta.responseUrl, nativeNextUrl:payload.paging.next };
  }
  check();
  return { contractVersion:2, operation:'search', keyword:meta.keyword, positions, hasMore:!payload.paging.is_end, ...(nextCursor ? {nextCursor:nextCursor as unknown as import('../contract.js').NativeCursor} : {}),
    source:{method:'xhr',pageUrl:meta.pageUrl,collectedAt:meta.collectedAt,limitations:['调用方普通 UI 综合搜索的页面自身 JSON；保留全部原生位置/重复/未知节点，不提升模块内嵌套答案。','标题/正文从已取得 HTML 作文本派生，原始字段保留raw；搜索内容不等同已验证完整详情。','仅两批实证的闭合参数重写：API主机/路径、advert_count=0省略、lc_idx由前批offset推进为本批offset；其余完整query逐项一致，未知参数/差异拒绝。']}, raw:payload };
}
