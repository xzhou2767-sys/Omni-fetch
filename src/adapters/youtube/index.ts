import {opsIdentity} from '../../core/ops-audit.js';
import {dispatchOperation} from '../../core/admission.js';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { browserProfileDir, presets } from '../../core/config.js';
import { Deadline } from '../../core/deadline.js';
import { AppError } from '../../core/errors.js';
import { localAccountStatus } from '../../core/accounts.js';
import { assertSessionLease, leaseOperation, retainSessionLeaseRoot, sessionLeaseDeadline, withSessionLease, type SessionLease } from '../../core/session.js';
import type { CallOptions } from '../../core/types.js';
import type { CommentRef, CommentsV2, ContentRef, ContentV2, DetailV2, ListV2, MediaV2, PositionV2, SearchV2, SourceV2 } from '../../core/contract-v2.js';
import type { AdapterCommentOptions, AdapterListOptions, AdapterPage, AdapterSearchOptions, ContentAdapter, NativeCursor } from '../contract.js';
import { assertOperationSupported, type GuardedOperation, type PlatformRuntime } from '../runtime.js';
import { attachRuntimeRiskAndHandoff } from '../../core/runtime-risk.js';
import { youtubeCapabilities } from './capabilities.js';
import { channelContinuation, channelSection, commentBatch, extractInitialData, extractPlayerResponse, object, playerFacts, repliesToken, searchContinuation, searchSection, text, watchComments, type CommentBatch, type Position } from './extract.js';
import { assertPlayable, channelFromRenderer, commentFromThread, contentFromPlayer, mediaFromPlayer, playlistFromLockup, playlistFromRenderer, videoFromLockup, videoFromRenderer } from './map.js';
import { channelVideosUrl, normalizeChannelRef, normalizeCommentRef, normalizeVideoRef, searchUrl, videoUrl, watchPageUrl, type YouTubeVideoRef } from './refs.js';
import { callInnertube, fetchYouTubePage, readClientConfig, type YouTubeClientConfig } from './web.js';
import { fetchYouTubeChannelAtomList, fetchYouTubeOembedDetail } from './public-feeds.js';
import { fetchYouTubeMediaPage } from './media-web.js';
import { YouTubeCleanupUncertain } from './cleanup.js';

export const YOUTUBE_SURFACE = 'channel/videos';
const baseRoots = () => ({ youtube: browserProfileDir('youtube', 'default') });
const accountRoots = () => ({ youtube: browserProfileDir('youtube') });
const REVOKED_MARKER = 'omni-anonymous-revoked';

interface StoredClient { context: Record<string, unknown>; apiKey: string; clientName: string; clientVersion: string; clientNameHint?: string }
interface SearchCursor extends StoredClient { v: 1; kind: 'search'; keyword: string; token: string }
interface ListCursor extends StoredClient { v: 1; kind: 'list'; surface: string; channel: string; token: string }
interface CommentsCursor extends StoredClient { v: 1; kind: 'comments'; video: string; token: string }

function timeout(options: CallOptions = {}): number {
  if (options.timeoutMs !== undefined) {
    if (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0) throw new AppError('invalid_argument', 'timeoutMs 必须为有限正数');
    return options.timeoutMs;
  }
  if (options.preset !== undefined && !Object.hasOwn(presets.timeoutMs, options.preset)) throw new AppError('invalid_argument', '未知时间预算 preset');
  return presets.timeoutMs[options.preset ?? 'balanced'];
}
export function youtubeTimeoutMs(options: CallOptions = {}): number { return timeout(options); }
function batchBudget(lease: SessionLease, options: CallOptions = {}, provided?: Deadline): Deadline {
  return sessionLeaseDeadline(lease, 'youtube') ?? provided ?? new Deadline(timeout(options));
}
const invalidCursor = (message: string): never => { throw new AppError('invalid_argument', message, { hint: '原样传回上次返回的 nextCursor；不猜测平台分页' }); };
function cursorRecord(value: NativeCursor | undefined): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalidCursor('YouTube 游标格式无效');
  return value as Record<string, unknown>;
}
function requireToken(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 32768 || /[\x00-\x20\x7f]/.test(value)) return invalidCursor('YouTube 连续令牌无效');
  return value;
}
function storedClient(value: unknown): StoredClient {
  const record = object(value);
  const context = object(record?.context);
  const apiKey = text(record?.apiKey);
  const clientName = text(record?.clientName);
  const clientVersion = text(record?.clientVersion);
  if (!record || !context || !apiKey || !clientName || !clientVersion || apiKey.length > 256) return invalidCursor('YouTube 游标缺少客户端上下文');
  const hint = record.clientNameHint;
  if (hint !== undefined && typeof hint !== 'string') return invalidCursor('YouTube 游标客户端提示无效');
  return { context, apiKey, clientName, clientVersion, ...(hint !== undefined ? { clientNameHint: hint } : {}) };
}
function clientOf(config: YouTubeClientConfig): StoredClient {
  return { context: config.context, apiKey: config.apiKey, clientName: config.clientName, clientVersion: config.clientVersion, ...(config.clientNameHint !== undefined ? { clientNameHint: config.clientNameHint } : {}) };
}
function asConfig(client: StoredClient): YouTubeClientConfig { return { ...client }; }

function parseSearchCursor(value: NativeCursor | undefined, keyword: string): SearchCursor {
  const record = cursorRecord(value);
  if (record.v !== 1 || record.kind !== 'search') return invalidCursor('游标不属于 YouTube 搜索');
  if (record.keyword !== keyword) return invalidCursor('游标所属关键词与本次搜索不一致');
  return { v: 1, kind: 'search', keyword, token: requireToken(record.token), ...storedClient(record) };
}
function parseListCursor(value: NativeCursor | undefined, channel: string): ListCursor {
  const record = cursorRecord(value);
  if (record.v !== 1 || record.kind !== 'list' || record.surface !== YOUTUBE_SURFACE) return invalidCursor('游标不属于 YouTube 频道列表');
  if (record.channel !== channel) return invalidCursor('游标所属频道与本次参数不一致');
  return { v: 1, kind: 'list', surface: YOUTUBE_SURFACE, channel, token: requireToken(record.token), ...storedClient(record) };
}
function parseCommentsCursor(value: NativeCursor | undefined, videoId: string): CommentsCursor {
  const record = cursorRecord(value);
  if (record.v !== 1 || record.kind !== 'comments') return invalidCursor('游标不属于 YouTube 顶层评论');
  if (record.video !== videoId) return invalidCursor('游标所属视频与本次引用不一致');
  return { v: 1, kind: 'comments', video: videoId, token: requireToken(record.token), ...storedClient(record) };
}
function searchNextCursor(token: string | undefined, keyword: string, client: StoredClient): NativeCursor | undefined {
  return token === undefined ? undefined : { v: 1, kind: 'search', keyword, token, ...client } as unknown as NativeCursor;
}
function listNextCursor(token: string | undefined, channel: string, client: StoredClient): NativeCursor | undefined {
  return token === undefined ? undefined : { v: 1, kind: 'list', surface: YOUTUBE_SURFACE, channel, token, ...client } as unknown as NativeCursor;
}
function commentsNextCursor(token: string | undefined, videoId: string, client: StoredClient): NativeCursor | undefined {
  return token === undefined ? undefined : { v: 1, kind: 'comments', video: videoId, token, ...client } as unknown as NativeCursor;
}

function uniqueLimitations(values: string[]): string[] { return [...new Set(values)]; }
function pageSource(page: { url: string; collectedAt: string }, tab: string, limitations: string[]): SourceV2 {
  return { method: 'page_state', pageUrl: page.url, tab, collectedAt: page.collectedAt, limitations: uniqueLimitations(['匿名 WEB 页面 SSR 数据（无 Cookie、无账号）；固定 hl=en&gl=US', ...limitations]) };
}
function apiSource(endpoint: string, tab: string, collectedAt: string, limitations: string[]): SourceV2 {
  return { method: 'xhr', tab, collectedAt, limitations: uniqueLimitations(['平台自身 WEB 客户端端点 youtubei/v1/' + endpoint + '（匿名上下文，公共 web key）', ...limitations]) };
}

function mapEntries(entries: Position[], limitations: string[]): PositionV2[] {
  const positions: PositionV2[] = [];
  for (const entry of entries) {
    if (entry.kind === 'video') {
      const mapped = videoFromRenderer(entry.node);
      positions.push({ kind: 'content', item: mapped.item });
      limitations.push(...mapped.limitations);
    } else if (entry.kind === 'channel') {
      const mapped = channelFromRenderer(entry.node);
      positions.push({ kind: 'content', item: mapped.item });
      limitations.push(...mapped.limitations);
    } else if (entry.kind === 'playlist') {
      const mapped = playlistFromRenderer(entry.node);
      positions.push({ kind: 'content', item: mapped.item });
      limitations.push(...mapped.limitations);
    } else {
      // Playlist results use lockupViewModel on results pages; video lockups are handled by
      // the channel surface, but a search page can expose either lockup kind.
      const lockup = object(entry.node.lockupViewModel);
      const mapped = lockup?.contentType === 'LOCKUP_CONTENT_TYPE_PLAYLIST' ? playlistFromLockup(lockup)
        : lockup?.contentType === 'LOCKUP_CONTENT_TYPE_VIDEO' ? videoFromLockup(lockup) : undefined;
      if (mapped) {
        positions.push({ kind: 'content', item: mapped.item });
        limitations.push(...mapped.limitations);
      } else positions.push({ kind: 'other', raw: entry.node });
    }
  }
  return positions;
}
function mapChannelEntries(entries: Position[], limitations: string[]): PositionV2[] {
  const positions: PositionV2[] = [];
  for (const entry of entries) {
    if (entry.kind === 'video') {
      const mapped = videoFromLockup(entry.node);
      positions.push({ kind: 'content', item: mapped.item });
      limitations.push(...mapped.limitations);
    } else positions.push({ kind: 'other', raw: entry.node });
  }
  return positions;
}
function counts(entries: Position[]): Record<string, number> {
  const result: Record<string, number> = {};
  for (const entry of entries) result[entry.kind] = (result[entry.kind] ?? 0) + 1;
  return result;
}

export function validateSearch(options: AdapterSearchOptions): void {
  if (!options || typeof options.keyword !== 'string' || !options.keyword.trim()) throw new AppError('invalid_argument', '关键词不能为空');
  if (options.paginationMode !== 'cursor') throw new AppError('unsupported', 'YouTube 搜索仅支持显式 cursor 模式', { hint: '使用 contractVersion: 2 与 paginationMode: cursor' });
  if (options.page !== undefined) throw new AppError('invalid_argument', 'YouTube cursor 搜索不接受 page');
  if (options.filters !== undefined && Object.keys(options.filters).length > 0) throw new AppError('unsupported', 'YouTube 搜索未验证任何筛选或排序参数', { hint: '仅接受空 filters；不把未验证参数映射成其他入口' });
  if (options.limit !== undefined && (!Number.isSafeInteger(options.limit) || options.limit < 1 || options.limit > youtubeCapabilities.limits.maxDeliveryLimit)) throw new AppError('invalid_argument', 'YouTube limit 必须为 1..1000 的安全整数');
  timeout(options);
}
export function validateList(options: AdapterListOptions): void {
  if (!options || options.surface !== YOUTUBE_SURFACE) throw new AppError('unsupported', 'YouTube 列表仅支持 channel/videos', { hint: 'parameters 提供 channelId（UC…）、@handle 或频道 URL' });
  const parameters = options.parameters ?? {};
  if (Object.keys(parameters).some(key => !['channelId', 'handle'].includes(key))) throw new AppError('unsupported', 'channel/videos 仅接受 parameters.channelId 或 parameters.handle');
  const channelId = parameters.channelId, handle = parameters.handle;
  if (channelId !== undefined && handle !== undefined) throw new AppError('invalid_argument', 'channel/videos 不能同时提供 channelId 与 handle');
  if (channelId === undefined && handle === undefined) throw new AppError('invalid_argument', 'channel/videos 需要 parameters.channelId 或 parameters.handle');
  for (const [name, value] of [['channelId', channelId], ['handle', handle]] as const) {
    if (value !== undefined && (typeof value !== 'string' || !value.trim())) throw new AppError('invalid_argument', 'parameters.' + name + ' 必须为非空字符串');
  }
  const channel = normalizeChannelRef({ platform: 'youtube', id: (channelId as string | undefined) ?? (handle as string) });
  if (options.cursor !== undefined) parseListCursor(options.cursor, channel.id);
  if (options.limit !== undefined && (!Number.isSafeInteger(options.limit) || options.limit < 1 || options.limit > youtubeCapabilities.limits.maxDeliveryLimit)) throw new AppError('invalid_argument', 'YouTube limit 必须为 1..1000 的安全整数');
  timeout(options);
}
function channelKeyOf(options: AdapterListOptions): string {
  const parameters = options.parameters ?? {};
  return normalizeChannelRef({ platform: 'youtube', id: (parameters.channelId as string | undefined) ?? (parameters.handle as string) }).id;
}

async function searchBatchInternal(options: AdapterSearchOptions, lease: SessionLease, provided?: Deadline): Promise<AdapterPage<SearchV2>> {
  validateSearch(options);
  const budget = batchBudget(lease, options, provided);
  if (options.cursor !== undefined) {
    const cursor = parseSearchCursor(options.cursor, options.keyword);
    const response = await callInnertube('search', asConfig(cursor), { continuation: cursor.token }, budget, options.signal);
    const section = searchContinuation(response.json);
    const limitations: string[] = ['本批由平台 continuation token 指定；条目顺序即平台返回顺序'];
    const positions = mapEntries(section.entries, limitations);
    const next = searchNextCursor(section.continuation, options.keyword, cursor);
    if (!section.continuation) limitations.push('本批未观察到 continuation token；是否已到末批未获独立证据');
    return {
      contractVersion: 2, operation: 'search', keyword: options.keyword, positions,
      source: apiSource('search', 'Search results (continuation)', response.collectedAt, limitations),
      hasMore: section.continuation ? true : null,
      ...(next !== undefined ? { nextCursor: next } : {}),
      raw: { batch: 'search-continuation', platformEnd: section.continuation ? 'more' : 'unknown', entryKinds: counts(section.entries), note: '页面级完整 JSON 未内联；逐条原料在各 position.item.raw' },
    };
  }
  const page = await fetchYouTubePage(searchUrl(options.keyword), budget, options.signal);
  const section = searchSection(extractInitialData(page.html));
  const client = clientOf(readClientConfig(page.html));
  const limitations: string[] = ['搜索结果主结果列按平台顺序；shelf 分组保留为 other 位置，不展开其中视频'];
  const positions = mapEntries(section.entries, limitations);
  if (!section.continuation) limitations.push('本批未观察到 continuation token；是否已到末批未获独立证据');
  return {
    contractVersion: 2, operation: 'search', keyword: options.keyword, positions,
    source: pageSource(page, 'Search results', limitations),
    hasMore: section.continuation ? true : null,
    ...(searchNextCursor(section.continuation, options.keyword, client) !== undefined ? { nextCursor: searchNextCursor(section.continuation, options.keyword, client)! } : {}),
    raw: { batch: 'search-page', pageUrl: page.url, entryKinds: counts(section.entries), note: '页面级完整 JSON 未内联；逐条原料在各 position.item.raw' },
  };
}

async function listBatchInternal(options: AdapterListOptions, lease: SessionLease, provided?: Deadline): Promise<AdapterPage<ListV2>> {
  validateList(options);
  const budget = batchBudget(lease, options, provided);
  const channel = channelKeyOf(options);
  if (options.cursor !== undefined) {
    const cursor = parseListCursor(options.cursor, channel);
    const response = await callInnertube('browse', asConfig(cursor), { continuation: cursor.token }, budget, options.signal);
    const section = channelContinuation(response.json);
    const limitations: string[] = ['频道 /videos 续批按平台返回顺序；条目为 lockupViewModel'];
    const positions = mapChannelEntries(section.entries, limitations);
    if (!section.continuation) limitations.push('本批未观察到 continuation token；是否已到末批未获独立证据');
    return {
      contractVersion: 2, operation: 'list', surface: YOUTUBE_SURFACE, positions,
      source: apiSource('browse', 'Channel /videos (continuation)', response.collectedAt, limitations),
      hasMore: section.continuation ? true : null,
      ...(listNextCursor(section.continuation, channel, cursor) !== undefined ? { nextCursor: listNextCursor(section.continuation, channel, cursor)! } : {}),
      raw: { batch: 'channel-continuation', channel, entryKinds: counts(section.entries), note: '页面级完整 JSON 未内联；逐条原料在各 position.item.raw' },
    };
  }
  const channelRef = normalizeChannelRef({ platform: 'youtube', id: channel });
  try {
    const page = await fetchYouTubePage(channelVideosUrl(channelRef), budget, options.signal);
    const section = channelSection(extractInitialData(page.html));
    const client = clientOf(readClientConfig(page.html));
    const limitations: string[] = ['频道 /videos 标签页按平台顺序；条目为 lockupViewModel'];
    const positions = mapChannelEntries(section.entries, limitations);
    if (!section.continuation) limitations.push('本批未观察到 continuation token；是否已到末批未获独立证据');
    const next = listNextCursor(section.continuation, channel, client);
    return {
      contractVersion: 2, operation: 'list', surface: YOUTUBE_SURFACE, positions,
      source: pageSource(page, 'Channel /videos', limitations),
      hasMore: section.continuation ? true : null,
      ...(next !== undefined ? { nextCursor: next } : {}),
      raw: {
        batch: 'channel-page', channel,
        header: { title: section.title ?? null, handle: section.handle ?? null, subscriberText: section.subscriberText ?? null, videoCountText: section.videoCountText ?? null },
        entryKinds: counts(section.entries), note: '页面级完整 JSON 未内联；逐条原料在各 position.item.raw',
      },
    };
  } catch (error) {
    if (/^UC[A-Za-z0-9_-]{22}$/.test(channelRef.id) && error instanceof AppError && ['risk_control', 'login_required', 'network_error', 'parse_failed'].includes(error.code)) {
      try {
        return await fetchYouTubeChannelAtomList(channelRef.id, budget, {
          ...(options.signal ? { signal: options.signal } : {}),
          fallbackReason: `${error.code}: ${error.message}`,
        });
      } catch {
        throw error;
      }
    }
    throw error;
  }
}

function isYouTubeBotGate(playability: unknown, error: AppError): boolean {
  if (error.code === 'login_required') return true;
  if (error.code !== 'unsupported') return false;
  const record = object(playability);
  if (text(record?.status) !== 'LOGIN_REQUIRED') return false;
  const reason = [text(record?.reason), error.hint, error.message].filter(Boolean).join(' ');
  return /(?:not a bot|confirm you['’]?re not a bot|不是机器人)/i.test(reason);
}

async function detailWithLease(target: YouTubeVideoRef, options: CallOptions, lease: SessionLease): Promise<DetailV2> {
  assertSessionLease(lease, 'youtube');
  timeout(options);
  const budget = batchBudget(lease, options);
  let observedPlayability: unknown;
  try {
    const page = await fetchYouTubePage(watchPageUrl(target.id), budget, options.signal);
    const player = playerFacts(extractPlayerResponse(page.html));
    observedPlayability = player.playability;
    assertPlayable(player, target.id);
    const mapped = contentFromPlayer(player, target.id);
    return {
      contractVersion: 2, operation: 'detail', item: mapped.item,
      source: pageSource(page, 'Watch page (ytInitialPlayerResponse)', mapped.limitations),
      raw: { playabilityStatus: player.playability, videoDetails: player.details, microformat: player.microformat },
    };
  } catch (error) {
    if (error instanceof AppError && isYouTubeBotGate(observedPlayability, error)) {
      try {
        return await fetchYouTubeOembedDetail(target.id, budget, {
          ...(options.signal ? { signal: options.signal } : {}),
          ...(observedPlayability !== undefined ? { originalPlayability: observedPlayability } : {}),
          fallbackReason: `${error.code}: ${error.message}`,
        });
      } catch {
        throw error;
      }
    }
    throw error;
  }
}
async function mediaWithLease(target: YouTubeVideoRef, options: CallOptions, lease: SessionLease): Promise<MediaV2> {
  assertSessionLease(lease, 'youtube');
  timeout(options);
  const budget = batchBudget(lease, options);
  const page = await fetchYouTubeMediaPage(watchPageUrl(target.id), budget, options.signal);
  const player = playerFacts(extractPlayerResponse(page.html));
  assertPlayable(player, target.id);
  const media = mediaFromPlayer(player, target);
  media.limitations.unshift('本次媒体原语采用匿名 Safari WEB 表示（单次 HTTPS，不重试或切换身份）；不读取清单或视频分片');
  if (media.attachments.length === 0) throw new AppError('unsupported', '该视频的匿名播放响应未包含媒体或缩略图候选');
  return {
    contractVersion: 2, operation: 'resolve_media', ref: { platform: 'youtube', id: target.id }, attachments: media.attachments,
    source: pageSource(page, 'Watch page (streamingData)', media.limitations),
    raw: {
      playabilityStatus: player.playability,
      streamingData: player.streaming,
      representation: 'anonymous Safari WEB; HTTPS with 64 KiB header and 16 MiB decoded body safety caps',
      selection: 'none; every observed format, HLS manifest, SABR endpoint and thumbnail from this one response are retained',
    },
  };
}

/** Join only an entity whose native commentId agrees with this view. Toolbar and
 * comment keys are distinct on real responses; a key alone must not select another comment. */
function commentEntityFor(batch: CommentBatch, view: Record<string, unknown>): Record<string, unknown> | undefined {
  const id = text(view.commentId);
  if (!id) return undefined;
  const keys = [view.toolbarStateKey, view.commentSurfaceKey, view.commentKey].filter((key): key is string => typeof key === 'string');
  for (const key of keys) {
    const entity = batch.entities.get(key);
    if (entity && text(object(entity.properties)?.commentId) === id) return entity;
  }
  for (const entity of batch.entities.values()) if (text(object(entity.properties)?.commentId) === id) return entity;
  return undefined;
}
function commentList(batch: CommentBatch, root: YouTubeVideoRef, requestedParent?: CommentRef): { comments: CommentsV2['comments']; limitations: string[] } {
  const comments: CommentsV2['comments'] = [];
  const limitations: string[] = [];
  const refs = new Map<string, CommentRef>();
  for (const thread of batch.threads) {
    const view = thread.view;
    const entity = commentEntityFor(batch, view);
    // A top-level thread belongs to the requested parent (reply batch); an inline sub-thread
    // belongs to the platform-nested thread that precedes it in this batch.
    const parent = thread.parentId !== undefined ? refs.get(thread.parentId) : requestedParent;
    if (thread.parentId !== undefined && !parent) limitations.push('内嵌回复的原生父线程不在本批映射中，未声明父关系');
    const mapped = commentFromThread({ view, entity }, { platform: 'youtube', id: root.id }, parent, thread.parentId !== undefined);
    refs.set(mapped.comment.ref.id, mapped.comment.ref);
    comments.push(mapped.comment);
    limitations.push(...mapped.limitations);
  }
  return { comments, limitations };
}
function commentsRaw(batch: CommentBatch, extra: Record<string, unknown> = {}): Record<string, unknown> {
  const nested = batch.threads.filter(thread => thread.parentId !== undefined).length;
  return {
    headerCountText: batch.headerCountText ?? null,
    threadCount: batch.threads.length,
    topLevelThreadCount: batch.threads.length - nested,
    nestedThreadCount: nested,
    entityCount: batch.entities.size,
    continuationReturned: batch.continuation !== undefined,
    note: '逐条原料在各 comment.raw（原生 thread 视图与 entity payload）',
    ...extra,
  };
}
async function firstCommentsBatch(root: YouTubeVideoRef, budget: Deadline, signal?: AbortSignal): Promise<{ batch: CommentBatch; page: { url: string; collectedAt: string }; collectedAt: string; watch: ReturnType<typeof watchComments>; client?: YouTubeClientConfig }> {
  const page = await fetchYouTubePage(watchPageUrl(root.id), budget, signal);
  const initial = extractInitialData(page.html);
  const watch = watchComments(initial);
  if (!watch.continuation) return { batch: { threads: [], entities: new Map() }, page, collectedAt: page.collectedAt, watch };
  const client = readClientConfig(page.html);
  const response = await callInnertube('next', client, { continuation: watch.continuation }, budget, signal);
  return { batch: commentBatch(response.json), page, collectedAt: response.collectedAt, watch, client };
}
async function commentsBatchInternal(root: YouTubeVideoRef, options: AdapterCommentOptions, lease: SessionLease, provided?: Deadline): Promise<AdapterPage<CommentsV2>> {
  assertSessionLease(lease, 'youtube');
  const content: ContentRef = { platform: 'youtube', id: root.id };
  timeout(options);
  const budget = batchBudget(lease, options, provided);
  const parent = options.parent ? normalizeCommentRef(options.parent, content) : undefined;
  if (parent) {
    if (options.cursor !== undefined) throw new AppError('unsupported', '指定父评论仅交付首批；原生跨批未验证', { hint: '不自动跨批查找父评论' });
    const first = await firstCommentsBatch(root, budget, options.signal);
    if (!first.watch.continuation) throw new AppError('not_found', '观看页未提供评论区；无法定位指定父评论');
    const thread = first.batch.threads.find(candidate => text(candidate.view.commentId) === parent.id);
    if (!thread) throw new AppError('not_found', '指定父评论不在本次顶层评论首批中', { hint: '先读取顶层评论定位该父评论；自动跨批查找未实现' });
    const token = repliesToken(thread.raw);
    if (!token) throw new AppError('not_found', '该评论未提供回复续取令牌（可能没有回复或回复未展示）');
    const response = await callInnertube('next', asConfig(clientOf(first.client!)), { continuation: token }, budget, options.signal);
    const batch = commentBatch(response.json);
    const mapped = commentList(batch, root, parent);
    const parentEntity = commentEntityFor(first.batch, thread.view);
    const parentCountLabels = new Set([...first.batch.entities.values()]
      .filter(entity => text(object(entity.properties)?.commentId) === parent.id)
      .map(entity => text(object(entity.toolbar)?.replyCount)));
    const replyCountText = parentCountLabels.size === 1 ? text(object(parentEntity?.toolbar)?.replyCount) : undefined;
    const parsedCount = replyCountText !== undefined && /^\d+$/.test(replyCountText) ? Number(replyCountText) : NaN;
    const replyCount = Number.isSafeInteger(parsedCount) ? parsedCount : NaN;
    const directThreads = batch.threads.filter(candidate => candidate.parentId === undefined).length;
    const nestedThreads = batch.threads.length - directThreads;
    const replyContinuationObserved = batch.continuation !== undefined || batch.threads.some(candidate => repliesToken(candidate.raw) !== undefined);
    const uniqueIds = new Set(mapped.comments.map(comment => comment.ref.id));
    const everyDirectParentMatches = mapped.comments.every(comment => comment.ref.parent?.id === parent.id
      && comment.ref.parent.platform === parent.platform && comment.ref.parent.content.id === root.id
      && comment.ref.parent.content.platform === 'youtube');
    // A count is evidence only when the whole observed direct set agrees. Do not
    // deduplicate positions, count nested threads twice, or hide an unverified continuation.
    const complete = Number.isFinite(replyCount) && replyCount > 0 && !replyContinuationObserved
      && nestedThreads === 0 && directThreads === replyCount && uniqueIds.size === directThreads && everyDirectParentMatches;
    const limitations = [replyContinuationObserved
      ? '指定父评论回复批次；本批观察到 continuation token，原生跨批未验证，未签发该原生游标'
      : '指定父评论回复批次；平台在该响应中未返回 continuation token，回复原生跨批未验证', ...mapped.limitations];
    if (!complete) limitations.push('回复总数与返回评论条数无法证明相等；剩余未读保持未知');
    return {
      contractVersion: 2, operation: 'comments', content, comments: mapped.comments,
      source: apiSource('next', 'Specified-parent replies', response.collectedAt, limitations),
      hasMore: complete ? false : null,
      raw: commentsRaw(batch, {
        parentId: parent.id,
        continuationReturned: replyContinuationObserved,
        replyCount: Number.isFinite(replyCount) ? replyCount : null,
        directReplyThreads: directThreads,
        nestedReplyThreads: nestedThreads,
        completeByReportedCount: complete,
        note: '逐条原料在各 comment.raw；内嵌二级回复按平台嵌套位置归入其父回复',
      }),
    };
  }
  if (options.cursor !== undefined) {
    const cursor = parseCommentsCursor(options.cursor, root.id);
    const response = await callInnertube('next', asConfig(cursor), { continuation: cursor.token }, budget, options.signal);
    const batch = commentBatch(response.json);
    const mapped = commentList(batch, root);
    const limitations: string[] = [...mapped.limitations];
    if (!batch.continuation) limitations.push('本批未观察到 continuation token；是否已到评论末批未获独立证据');
    return {
      contractVersion: 2, operation: 'comments', content, comments: mapped.comments,
      source: apiSource('next', 'Top-level comments (continuation)', response.collectedAt, limitations),
      hasMore: batch.continuation ? true : null,
      ...(commentsNextCursor(batch.continuation, root.id, cursor) !== undefined ? { nextCursor: commentsNextCursor(batch.continuation, root.id, cursor)! } : {}),
      raw: commentsRaw(batch),
    };
  }
  const first = await firstCommentsBatch(root, budget, options.signal);
  if (!first.watch.continuation) {
    return {
      contractVersion: 2, operation: 'comments', content, comments: [],
      source: pageSource(first.page, 'Watch page (comments section absent)', ['观看页未提供评论区续取令牌（可能关闭评论、无评论或页面未呈现）；不判定为确实为零']),
      hasMore: null,
      raw: { sectionObserved: false, note: '没有发起额外请求；评论关闭与空评论在此观察下不可区分' },
    };
  }
  const mapped = commentList(first.batch, root);
  const limitations: string[] = [...mapped.limitations];
  if (!first.batch.continuation) limitations.push('本批未观察到 continuation token；是否已到评论末批未获独立证据');
  return {
    contractVersion: 2, operation: 'comments', content, comments: mapped.comments,
    source: apiSource('next', 'Top-level comments', first.collectedAt, limitations),
    hasMore: first.batch.continuation ? true : null,
    ...(commentsNextCursor(first.batch.continuation, root.id, clientOf(first.client!)) !== undefined ? { nextCursor: commentsNextCursor(first.batch.continuation, root.id, clientOf(first.client!))! } : {}),
    raw: commentsRaw(first.batch, { headerCountText: first.watch.headerCountText ?? first.batch.headerCountText ?? null }),
  };
}

async function anonymousRevocation(): Promise<string | null> {
  try { return await readFile(path.join(accountRoots().youtube, REVOKED_MARKER), 'utf8'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw new AppError('internal', '无法读取本地匿名绑定状态'); }
}
async function anonymousRevoked(): Promise<boolean> { return await anonymousRevocation() !== null; }
/** Local anonymous binding: identical inputs produce the same digest across processes; an explicit
 * local revocation changes it, which invalidates previously issued cursors. No credential is involved. */
export async function youtubeBinding(): Promise<string> {
  const marker = await anonymousRevocation();
  return createHash('sha256').update(JSON.stringify({ version: 'youtube-anonymous-binding-v1', platform: 'youtube', revoked: marker !== null, ...(marker !== null ? { revocation: createHash('sha256').update(marker).digest('hex') } : {}) })).digest('hex');
}

/** Retain inside the registered operation, before caller catch/detach and F03 draining.
 * The transaction callback may have already returned, but the lease is not closed
 * until this operation settles; retainSessionLeaseRoot explicitly permits that phase. */
function youtubeLeaseOperation<T>(lease: SessionLease, operation: () => Promise<T>, operationName = 'read'): Promise<T> {
  return leaseOperation(lease, 'youtube', async () => {
    opsIdentity('anonymous');try { return await dispatchOperation('youtube',operationName,sessionLeaseDeadline(lease,'youtube'),undefined,operation); }
    catch (error) {
      if (error instanceof YouTubeCleanupUncertain) retainSessionLeaseRoot(lease, 'youtube');
      throw await attachRuntimeRiskAndHandoff('youtube', error, {
        operation: operationName,
        identity: 'anonymous',
        stoppedStage: operationName,
        recordTicket: false,
      });
    }
  });
}

export function createYouTubeRuntime(): PlatformRuntime {
  let runtime!: PlatformRuntime;
  const transaction = <T>(task: (lease: SessionLease) => Promise<T>, deadline?: Deadline): Promise<T> => withSessionLease('youtube', async lease => {
    try { return await task(lease); }
    catch (error) { if (error instanceof YouTubeCleanupUncertain) retainSessionLeaseRoot(lease, 'youtube'); throw error; }
  }, deadline, baseRoots());
  const adapter: ContentAdapter = {
    platform: 'youtube',
    search: async options => { validateSearch(options); return runtime.read('search', (_adapter, lease) => searchBatchInternal(options, lease), new Deadline(timeout(options))); },
    list: async options => { validateList(options); return runtime.read('list', (_adapter, lease) => listBatchInternal(options, lease), new Deadline(timeout(options))); },
    detail: async (ref, options = {}, lease) => { const target = normalizeVideoRef(ref); return lease ? youtubeLeaseOperation(lease, () => detailWithLease(target, options, lease), 'detail') : runtime.read('detail', (_adapter, owned) => detailWithLease(target, options, owned), new Deadline(timeout(options))); },
    resolveMedia: async (ref, options = {}, lease) => { const target = normalizeVideoRef(ref); return lease ? youtubeLeaseOperation(lease, () => mediaWithLease(target, options, lease), 'resolveMedia') : runtime.read('resolveMedia', (_adapter, owned) => mediaWithLease(target, options, owned), new Deadline(timeout(options))); },
    comments: async (ref, options = {}) => { const target = normalizeVideoRef(ref); return runtime.read('comments', (_adapter, lease) => commentsBatchInternal(target, options, lease), new Deadline(timeout(options))); },
  };
  runtime = {
    adapter,
    transaction,
    binding: () => youtubeBinding(),
    batchIdentity: () => 'anonymous' as const,
    read: <T>(kind: GuardedOperation, operation: (adapter: ContentAdapter, lease: SessionLease) => Promise<T>, deadline?: Deadline): Promise<T> => {
      assertOperationSupported(youtubeCapabilities, kind);
      return transaction(async lease => youtubeLeaseOperation(lease, () => operation(adapter, lease), kind), deadline);
    },
    accountStatus: () => localAccountStatus('youtube', accountRoots()),
    revoke: () => transaction(async lease => {
      assertSessionLease(lease, 'youtube');
      await mkdir(accountRoots().youtube, { recursive: true });
      await writeFile(path.join(accountRoots().youtube, REVOKED_MARKER), JSON.stringify({ revokedAt: new Date().toISOString(), generation: randomUUID() }), { mode: 0o600 });
    }),
    bindingStatus: () => transaction(async () => ({ status: await anonymousRevoked() ? 'revoked' as const : 'missing' as const })),
    capabilities: () => youtubeCapabilities,
    loginStatus: async () => { throw new AppError('unsupported', 'YouTube 适配器使用匿名公开访问，没有可探测的登录状态', { hint: '该适配器不使用账号；capabilities 声明 loginRequired: false' }); },
    login: async () => { throw new AppError('unsupported', 'YouTube 适配器不提供人工登录流程'); },
    searchBatch: (options, lease, deadline) => { assertOperationSupported(youtubeCapabilities, 'search'); return youtubeLeaseOperation(lease, () => searchBatchInternal(options, lease, deadline), 'search'); },
    listBatch: (options, lease, deadline) => { assertOperationSupported(youtubeCapabilities, 'list'); return youtubeLeaseOperation(lease, () => listBatchInternal(options, lease, deadline), 'list'); },
    commentsBatch: (ref, options, lease, deadline) => { assertOperationSupported(youtubeCapabilities, 'comments'); const target = normalizeVideoRef(ref); return youtubeLeaseOperation(lease, () => commentsBatchInternal(target, options, lease, deadline), 'comments'); },
  };
  return runtime;
}
export const youtubeRuntime = createYouTubeRuntime();
export const youtubeContentAdapter = youtubeRuntime.adapter;
/** Exported for CLI/MCP parameter gates; the adapter itself validates the same rules. */
export const youtubeRefs = { normalizeVideoRef, normalizeChannelRef, normalizeCommentRef, videoUrl };
