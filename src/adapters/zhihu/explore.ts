import type { ContentV2, ListV2, PositionV2, SourceV2 } from '../../core/contract-v2.js';
import { AppError } from '../../core/errors.js';

/**
 * Parser for the one Zhihu entry actually observed serving content to an
 * anonymous browser on 2026-11-06: https://www.zhihu.com/explore (发现页).
 *
 * That page server-renders its data into
 *   <script id="js-initialData" type="text/json">{ "initialState": ... }</script>
 * and the two square modules (近期热点 / 潜力好问题) were present with four
 * questions each under initialState.explore.square. The capture is kept in
 * tests/fixtures/zhihu/explore-square-real.json.
 *
 * Scope: turning an already-obtained page state into the F03 v2 list shape. It
 * performs no request and starts no browser, so it neither proves reachability
 * nor implements a production transport; login-gated entries (hot list, question,
 * search, article, comments) have no observed anonymous representation and are
 * not modelled here.
 *
 * Observed limitations (kept in source.limitations): four items per module, no
 * continuation parameter, and the 查看全部热点问题 link points to /hot, which
 * returned the /signin login wall for the anonymous identity.
 */

const INITIAL_DATA = /<script id="js-initialData" type="text\/json">([\s\S]*?)<\/script>/;
const NUMERIC_ID = /^[1-9][0-9]{0,19}$/;
const QUESTION_URL = /^https:\/\/www\.zhihu\.com\/question\/([1-9][0-9]{0,19})$/;

/** Module keys and their observed display titles, in the order the page renders them. */
const SECTIONS = [
  { key: 'hotQuestionList', title: '近期热点' },
  { key: 'potentialList', title: '潜力好问题' },
] as const;

export interface ZhihuExploreOptions {
  pageUrl?: string;
  collectedAt?: string;
}

export interface ZhihuExploreSection {
  key: string;
  title: string;
  items: unknown[];
}

const parseFailed = (message: string, hint?: string): never => {
  throw new AppError('parse_failed', message, hint ? { hint } : {});
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** Extracts the server-rendered page state; a challenge or login page has none. */
export function parseZhihuPageState(html: string): unknown {
  if (typeof html !== 'string' || !html) return parseFailed('知乎页面内容为空');
  const match = INITIAL_DATA.exec(html);
  if (!match) return parseFailed('知乎页面没有服务端渲染的 initialState（可能是验证页、登录页或已改版）');
  let state: unknown;
  try { state = JSON.parse(match[1]!); } catch { return parseFailed('知乎页面状态不是合法 JSON'); }
  if (!isRecord(state) || !isRecord(state.initialState)) return parseFailed('知乎页面状态缺少 initialState');
  return state;
}

/** Reads the two observed square modules, preserving their order and unknown entries. */
export function zhihuExploreSections(state: unknown): ZhihuExploreSection[] {
  if (!isRecord(state) || !isRecord(state.initialState)) return parseFailed('知乎页面状态缺少 initialState');
  const explore = state.initialState.explore;
  const square = isRecord(explore) ? explore.square : undefined;
  if (!isRecord(square)) return parseFailed('知乎页面状态中没有发现页模块（可能不是 /explore 页面或已改版）');
  const sections: ZhihuExploreSection[] = [];
  for (const { key, title } of SECTIONS) {
    const value = square[key];
    if (value === undefined) continue;
    if (!Array.isArray(value)) return parseFailed('知乎发现页模块构造异常: ' + key);
    sections.push({ key, title, items: value });
  }
  if (!sections.length) return parseFailed('知乎发现页缺少已取证模块，不能判为空列表');
  return sections;
}

function publishedAt(value: unknown): string | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return undefined;
  const date = new Date(value * 1000);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

/**
 * Maps one observed square entry to a content position. An entry that is not a
 * question keeps its raw material in an other position: dropping it silently
 * would misreport what the page delivered.
 */
function toPosition(entry: unknown): PositionV2 {
  const question = isRecord(entry) ? entry.question : undefined;
  if (!isRecord(question)) return { kind: 'other', raw: entry };
  const id = question.id;
  if (typeof id !== 'string' || !NUMERIC_ID.test(id)) return { kind: 'other', raw: entry };
  if (question.type !== 'question') return { kind: 'other', raw: entry };
  const item: ContentV2 = {
    ref: { platform: 'zhihu', id: 'question/' + id },
    type: 'text',
  };
  if (typeof question.title === 'string' && question.title) item.title = question.title;
  if (typeof question.url === 'string') {
    const url = QUESTION_URL.exec(question.url);
    if (url && url[1] === id) item.url = question.url;
  }
  const created = publishedAt(question.created);
  if (created) item.publishedAt = created;
  item.raw = entry;
  return { kind: 'content', item };
}

/**
 * Builds the v2 list for the anonymous 发现页 modules. hasMore stays null: the
 * observed modules carry a fixed four items and no continuation parameter, so the
 * page gives no evidence for known-more or known-end.
 */
export function zhihuExploreList(state: unknown, options: ZhihuExploreOptions = {}): ListV2 {
  const sections = zhihuExploreSections(state);
  const positions: PositionV2[] = [];
  for (const section of sections) for (const item of section.items) positions.push(toPosition(item));
  const source: SourceV2 = {
    method: 'page_state',
    pageUrl: options.pageUrl ?? 'https://www.zhihu.com/explore',
    collectedAt: options.collectedAt ?? new Date().toISOString(),
    limitations: [
      '仅解析两个已取证发现模块（近期热点、潜力好问题）；2026-11-06 样本各 4 条，本次模块位置数：' + sections.map(section => section.key + '=' + section.items.length).join('、') + '；没有已验证的续取参数。',
      '查看全部热点问题指向 /hot，匿名身份下该地址返回登录页（2026-11-06 观察）。',
      '条目由页面服务端状态派生；未取得的字段不出现，未按相关性重排。',
    ],
  };
  // Preserve unknown square business fields as well as the observed modules.
  const raw = ((state as { initialState: { explore: { square: unknown } } }).initialState.explore.square);
  const list: ListV2 = { contractVersion: 2, operation: 'list', surface: 'explore', positions, source, hasMore: null };
  if (raw) list.raw = raw;
  return list;
}

/** Convenience: HTML to v2 list for the observed anonymous entry. */
export function zhihuExploreFromHtml(html: string, options: ZhihuExploreOptions = {}): ListV2 {
  return zhihuExploreList(parseZhihuPageState(html), options);
}
