import { createHash } from 'node:crypto';
import { z } from 'zod';
import { AppError } from '../../core/errors.js';
import { Deadline } from '../../core/deadline.js';
import { presets } from '../../core/config.js';
import { readPage } from '../../core/list.js';
import { defaultCursorStore, type CursorStore, type PageScope } from '../../core/cursor.js';
import { withZhihuCallerScope } from './caller-scope.js';
import type { CallOptions } from '../../core/types.js';
import type { CallerPageEvidenceV2, ListV2, PositionV2, SourceV2 } from '../../core/contract-v2.js';
import { boundedZhihuJson, parseZhihuCallerPage, zhihuCallerBinding, zhihuCallerSessionSchema, ZHIHU_INPUT_LIMITS, type ZhihuCallerPage, type ZhihuCallerSession } from './caller-input.js';
import { classifyZhihuFailure } from './errors.js';
import { parseZhihuPageState, zhihuExploreList } from './explore.js';
import { zhihuPublicOutput } from './redaction.js';

export type ZhihuCallerEvidence = CallerPageEvidenceV2;
export interface ZhihuCallerList extends ListV2 {
  source: SourceV2 & { callerEvidence: ZhihuCallerEvidence };
  acquisition: 'caller-supplied';
}
export interface ZhihuCallerListOptions extends CallOptions {
  surface: string;
  parameters?: Record<string, unknown>;
  callerPage?: unknown;
  cursor?: string;
  limit?: number;
}
const parametersSchema = z.object({ callerSession: zhihuCallerSessionSchema }).strict();
function callerSession(parameters: unknown, check: () => void): ZhihuCallerSession {
  const parsed = parametersSchema.safeParse(boundedZhihuJson(parameters ?? {}, check));
  if (!parsed.success) throw new AppError('invalid_argument', '知乎 parameters 只接受 callerSession: {kind: anonymous|authorized, id, generation}，均为非凭据标识');
  return parsed.data.callerSession;
}

/** Adapter batch boundary: one explicit input, no cursor or implicit fetch. */
export function zhihuCallerListBatch(options: Omit<ZhihuCallerListOptions, 'cursor'> & { cursor?: unknown }, check = zhihuBudgetCheck(new Deadline(zhihuTimeoutMs(options)), options.signal)): ZhihuCallerList {
  if (options.surface !== 'explore') throw new AppError('unsupported', '知乎仅支持已取证 surface: explore');
  if (options.cursor !== undefined) throw new AppError('unsupported', '原生续取未取证；公开快照余项须使用 readZhihuCallerList');
  if (options.callerPage === undefined) throw new AppError('invalid_argument', '知乎首批读取必须显式提供 callerPage');
  return parseZhihuCallerExplore(options.callerPage, callerSession(options.parameters, check), check);
}

export function zhihuTimeoutMs(options: CallOptions): number {
  const timeout = options.timeoutMs ?? presets.timeoutMs[options.preset ?? 'balanced'];
  if (typeof timeout !== 'number' || !Number.isFinite(timeout) || timeout <= 0 || timeout > ZHIHU_INPUT_LIMITS.timeoutMs) throw new AppError('invalid_argument', '知乎 timeout 必须为有限正数且不超过 90000ms');
  return timeout;
}
export function zhihuBudgetCheck(deadline: Deadline, signal?: AbortSignal): () => void {
  return () => {
    if (signal?.aborted) throw new AppError('timeout', '知乎本地解析/快照操作已取消', { hint: '不会执行浏览器动作或自动重放原料；底层文件 I/O 可能已完成，未承诺硬中断或回滚' });
    deadline.remaining();
  };
}
function finalPageUrl(value: string): URL {
  let url: URL;
  try { url = new URL(value); } catch { throw new AppError('invalid_argument', 'callerPage.pageUrl 必须是知乎 HTTPS 页面'); }
  if (url.href !== value || url.protocol !== 'https:' || !['www.zhihu.com', 'zhuanlan.zhihu.com'].includes(url.hostname) || url.username || url.password || url.port) throw new AppError('invalid_argument', 'callerPage.pageUrl 超出知乎 HTTPS 页面范围');
  return url;
}

/** Pure semantic import. Caller claims are retained, not elevated to host evidence. */
export function parseZhihuCallerExplore(input: unknown, session: ZhihuCallerSession, check: () => void = () => {}): ZhihuCallerList {
  const page = parseZhihuCallerPage(input, check);
  if (page.representation.kind === 'page_response' || page.representation.kind === 'dom') throw new AppError('unsupported', '知乎 explore 仅支持已取证 page_state/html，不消费响应型搜索或DOM实体原料');
  if(page.httpStatus===undefined)throw new AppError('invalid_argument','explore旧表示必须有真实HTTP观察');
  const url = finalPageUrl(page.pageUrl);
  const body = page.representation.kind === 'html' ? page.representation.value : JSON.stringify(page.representation.value);
  const failure = classifyZhihuFailure({ status: page.httpStatus, location: url.pathname, contentType: page.representation.kind === 'html' ? 'text/html' : 'application/json', body });
  if (failure) throw failure;
  if (url.origin !== 'https://www.zhihu.com' || url.pathname !== '/explore' || url.search || url.hash) throw new AppError('unsupported', '知乎目前仅已取证 /explore 的两个 square 模块', { hint: '搜索、详情、评论与媒体须先取得调用方本机浏览器的真实同次样本；不自动换路径' });
  const extracted = page.representation.kind === 'html' ? parseZhihuPageState(page.representation.value) : page.representation.value;
  // HTML JSON can be much more deeply nested than the bounded HTML string itself.
  const state = boundedZhihuJson(extracted, check);
  check();
  const parsed = zhihuExploreList(state, { pageUrl: page.pageUrl, collectedAt: page.collectedAt });
  if (parsed.positions.length > ZHIHU_INPUT_LIMITS.positions) throw new AppError('invalid_argument', '知乎单批超过 1000 个位置上限');
  const callerEvidence: ZhihuCallerEvidence = {
    execution: 'caller-local-browser', routeSelection: 'caller', identityAuthority: 'caller-declared-not-attested',
    pageUrl: page.pageUrl, collectedAt: page.collectedAt,
    identity: session, actions: page.actions, representation: page.representation.kind, httpStatus: page.httpStatus,
    receivedAt: new Date().toISOString(), inputDigest: createHash('sha256').update(JSON.stringify(page)).digest('hex'),
  };
  const result: ZhihuCallerList = { ...parsed, acquisition: 'caller-supplied', source: {
    ...parsed.source, callerEvidence, limitations: [...(parsed.source.limitations ?? []),
      '到达路径由调用方选择，执行位置由调用方声明为本机真实浏览器；本服务没有独立验证浏览器、身份、动作执行或原料与页面同次性。',
      '这是调用方原料导入，不是本服务实时抓取；collectedAt 来自调用方，receivedAt 仅为接收时间。',
      '只解析并保留 explore.square；其他 initialState/HTML 未纳入交付或快照，不声称完整页面原料。',
      '已知认证字段已脱敏（含知乎凭据与 generic token 键）；question.token 原生 ID 别名被遮蔽，question.id 保留；未知秘密无法保证识别。',
      '身份/代次由调用方真实执行层负责；已知变更或本地撤销须显式revoke_caller_scope撤旧数据域，再按实际授权选择新generation。服务不认证声明或感知未报告远端注销。',
    ],
  } };
  check();
  return zhihuPublicOutput(result) as ZhihuCallerList;
}

/** Registered adapter entry is scoped too; the pure batch mapper remains reusable inside a held transaction. */
export async function scopedZhihuCallerListBatch(options: Parameters<typeof zhihuCallerListBatch>[0]): Promise<ZhihuCallerList> {
  const deadline = new Deadline(zhihuTimeoutMs(options)), check = zhihuBudgetCheck(deadline, options.signal); check();
  if (options.surface !== 'explore') throw new AppError('unsupported', '知乎仅支持已取证 surface: explore');
  if (options.cursor !== undefined) throw new AppError('unsupported', '原生续取未取证；公开快照余项须使用 readZhihuCallerList');
  if (options.callerPage === undefined) throw new AppError('invalid_argument', '知乎首批读取必须显式提供 callerPage');
  const input = boundedZhihuJson({ surface: options.surface, parameters: options.parameters ?? {}, ...(options.callerPage === undefined ? {} : { callerPage: options.callerPage }), ...(options.cursor === undefined ? {} : { cursor: options.cursor }), ...(options.limit === undefined ? {} : { limit: options.limit }) }, check) as Parameters<typeof zhihuCallerListBatch>[0];
  const session = callerSession(input.parameters, check);
  return withZhihuCallerScope({ session, deadline, signal: options.signal, cursor: input.cursor !== undefined }, async () => zhihuCallerListBatch(input, check));
}

/** At most one supplied native batch. No browser, profile, platform request or native continuation. */
export async function readZhihuCallerList(options: ZhihuCallerListOptions, deps: { store?: CursorStore; deadline?: Deadline } = {}) {
  const deadline = deps.deadline ?? new Deadline(zhihuTimeoutMs(options));
  const check = zhihuBudgetCheck(deadline, options.signal);
  check();
  if (options.surface !== 'explore') throw new AppError('unsupported', '知乎仅支持已取证 surface: explore');
  if (options.limit !== undefined && (!Number.isSafeInteger(options.limit) || options.limit < 1 || options.limit > 1000)) throw new AppError('invalid_argument', 'limit 必须为 1..1000 的安全整数');
  if (options.cursor !== undefined && (typeof options.cursor !== 'string' || !options.cursor.trim())) throw new AppError('invalid_argument', 'cursor 必须为非空字符串');
  // Bound the combined public payload too, not just either field in isolation.
  boundedZhihuJson({ surface: options.surface, parameters: options.parameters ?? {}, ...(options.callerPage === undefined ? {} : { callerPage: options.callerPage }), ...(options.cursor === undefined ? {} : { cursor: options.cursor }), ...(options.limit === undefined ? {} : { limit: options.limit }) }, check);
  const session = callerSession(options.parameters, check);
  if (options.cursor !== undefined && options.callerPage !== undefined) throw new AppError('invalid_argument', '余项续读不接受 callerPage；只传原 cursor 和相同 callerSession');
  if (options.cursor === undefined && options.callerPage === undefined) throw new AppError('invalid_argument', '知乎首批读取必须显式提供 callerPage，不会替调用方访问页面');
  const scope: PageScope = { platform: 'zhihu', account: 'default', operation: 'list', surface: 'explore', query: {}, session: zhihuCallerBinding(session) };
  return withZhihuCallerScope({ session, store: deps.store ?? defaultCursorStore, deadline, ...(options.signal ? { signal: options.signal } : {}), cursor: options.cursor !== undefined }, async () => {
  const delivery = await readPage<PositionV2>({ ...(options.limit === undefined ? {} : { limit: options.limit }), ...(options.cursor === undefined ? {} : { cursor: options.cursor }) }, {
    ...(deps.store ? { store: deps.store } : {}),
    scope: async () => { check(); return scope; },
    fetchPage: async continuation => {
      check();
      if (continuation !== undefined) throw new AppError('unsupported', '知乎 explore 没有已验证的原生续取');
      const { positions, hasMore, ...metadata } = parseZhihuCallerExplore(options.callerPage, session, check);
      check();
      return { positions, hasMore, metadata };
    },
  });
  check();
  return { ...(delivery.metadata as Omit<ZhihuCallerList, 'positions' | 'hasMore'>), positions: delivery.positions,
    hasMore: delivery.hasMore, nextCursor: delivery.nextCursor, cached: delivery.cached, delivery: delivery.delivery,
    execution: { browserActions: 0, platformRequests: 0, importedBatches: delivery.cached ? 0 : 1, cancellation: 'cooperative-local-checkpoints' },
  };
  });
}
