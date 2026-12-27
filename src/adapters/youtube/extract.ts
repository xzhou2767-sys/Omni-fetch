import { AppError } from '../../core/errors.js';

/** String-aware brace scan. Page-embedded JSON contains braces inside strings, so a
 * naive depth counter would truncate it. Returns the exact object text. */
export function extractAssignedJson(text: string, start: number): string {
  if (text[start] !== '{') throw new AppError('parse_failed', 'YouTube 页面数据不是 JSON 对象起点');
  let depth = 0, inString = false, escaped = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (c === '\\') escaped = true;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') { inString = true; continue; }
    if (c === '{') depth++;
    else if (c === '}') { depth--; if (depth === 0) return text.slice(start, i + 1); }
  }
  throw new AppError('parse_failed', 'YouTube 页面数据未闭合');
}

function embedded(html: string, pattern: RegExp): unknown | undefined {
  const marker = pattern.exec(html);
  if (!marker) return undefined;
  // The match ends with the opening brace of the assigned object; use the matched text
  // rather than a fixed offset because the assignment spellings differ in length.
  const text = extractAssignedJson(html, marker.index + marker[0].length - 1);
  try { return JSON.parse(text) as unknown; }
  catch { throw new AppError('parse_failed', 'YouTube 页面内嵌数据无法解析'); }
}

/** Observed 2026-11-06: the same URL alternated between an inline `var ytInitialData = {…}`
 * assignment and a JSON `<script id="yt-initial-data">` element parsed by page code.
 * Both are the platform's own page state; support both instead of assuming one shape. */
function elementJson(html: string, id: string): unknown | undefined {
  const pattern = new RegExp('<script[^>]*\\bid="' + id + '"[^>]*>([\\s\\S]*?)</script>');
  const match = pattern.exec(html);
  if (!match) return undefined;
  try { return JSON.parse(match[1]!.trim()) as unknown; }
  catch { throw new AppError('parse_failed', 'YouTube 页面数据元素无法解析'); }
}
export function extractInitialData(html: string): unknown {
  const element = elementJson(html, 'yt-initial-data');
  if (element !== undefined) return element;
  const value = embedded(html, /(?:var\s+ytInitialData|window\[['"]ytInitialData['"]\]|window\.ytInitialData)\s*=\s*\{/);
  if (value === undefined) throw new AppError('parse_failed', 'YouTube 页面缺少 ytInitialData');
  return value;
}
export function extractPlayerResponse(html: string): unknown {
  const element = elementJson(html, 'yt-initial-player-response');
  if (element !== undefined) return element;
  const value = embedded(html, /(?:var\s+ytInitialPlayerResponse|window\[['"]ytInitialPlayerResponse['"]\]|window\.ytInitialPlayerResponse)\s*=\s*\{/);
  if (value === undefined) {
    // Objective challenge form only, after normal player data was not found.
    // A title/script containing verification words is never sufficient.
    if(/<form\b[^>]*action=["'][^"']*(?:google[.]com\/sorry\/|\/sorry\/)[^"']*["']/i.test(html)&&/(?:class=["'][^"']*g-recaptcha|name=["']captcha["'])/i.test(html))throw new AppError('risk_control','YouTube 返回明确人机验证表单；须由本人处理');
    throw new AppError('parse_failed', 'YouTube 观看页缺少 ytInitialPlayerResponse');
  }
  return value;
}

export type Json = Record<string, unknown>;
export const object = (value: unknown): Json | undefined => value && typeof value === 'object' && !Array.isArray(value) ? value as Json : undefined;
export const array = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
export const text = (value: unknown): string | undefined => typeof value === 'string' && value.length > 0 ? value : undefined;
export function get(value: unknown, path: string): unknown {
  let current: unknown = value;
  for (const key of path.split('.')) {
    if (Array.isArray(current) && /^(0|[1-9][0-9]*)$/.test(key)) {
      current = current[Number(key)];
      continue;
    }
    const record = object(current);
    if (!record) return undefined;
    current = record[key];
  }
  return current;
}

/** Depth-first collection in document order; never sorts or deduplicates. */
export function collect(root: unknown, key: string, limit = 20000): Json[] {
  const found: Json[] = [];
  const visit = (node: unknown): void => {
    if (found.length >= limit || !node || typeof node !== 'object') return;
    if (Array.isArray(node)) { for (const item of node) visit(item); return; }
    for (const [name, value] of Object.entries(node as Json)) {
      if (name === key && value && typeof value === 'object' && !Array.isArray(value)) found.push(value as Json);
      visit(value);
    }
  };
  visit(root);
  return found;
}

export function continuationToken(node: unknown): string | undefined {
  return text(get(node, 'continuationEndpoint.continuationCommand.token'));
}

export interface Position { kind: 'video' | 'channel' | 'playlist' | 'other'; node: Json }
function positionsOf(contents: unknown[]): { entries: Position[]; continuation?: string } {
  const entries: Position[] = [];
  let continuation: string | undefined;
  for (const item of contents) {
    const record = object(item);
    if (!record) continue;
    if (object(record.videoRenderer)) entries.push({ kind: 'video', node: record.videoRenderer as Json });
    else if (object(record.channelRenderer)) entries.push({ kind: 'channel', node: record.channelRenderer as Json });
    else if (object(record.playlistRenderer)) entries.push({ kind: 'playlist', node: record.playlistRenderer as Json });
    else if (object(record.continuationItemRenderer)) { continuation ??= continuationToken(record.continuationItemRenderer); }
    else entries.push({ kind: 'other', node: record });
  }
  return { entries, ...(continuation ? { continuation } : {}) };
}

export interface SearchSection { entries: Position[]; continuation?: string }
/** Search results page: only the primary result column, in platform order.
 * An observed but empty result column is a legitimate empty batch, not a parse failure. */
export function searchSection(initial: unknown): SearchSection {
  const sectionList = get(initial, 'contents.twoColumnSearchResultsRenderer.primaryContents.sectionListRenderer');
  if (!sectionList) throw new AppError('parse_failed', 'YouTube 搜索结果结构未观察到');
  const entries: Position[] = [];
  let continuation: string | undefined;
  for (const section of array(object(sectionList)?.contents)) {
    const itemSection = object(object(section)?.itemSectionRenderer);
    if (itemSection) {
      const parsed = positionsOf(array(itemSection.contents));
      entries.push(...parsed.entries);
      continuation ??= parsed.continuation;
      continue;
    }
    // Observed 2026-11-06: the results column ends with a bare {continuationItemRenderer}
    // directly under sectionListRenderer, not wrapped in an itemSectionRenderer.
    const wrapper = object(object(section)?.continuationItemRenderer);
    const token = continuationToken(wrapper);
    if (token) { continuation ??= token; continue; }
    if (object(section)) entries.push({ kind: 'other', node: object(section)! });
  }
  return { entries, ...(continuation ? { continuation } : {}) };
}

/** Search/reply continuations can wrap the items in itemSectionRenderer. Unwrap only that
 * observed container; every other renderer stays in platform order. */
function unwrapItemSections(items: unknown[]): unknown[] {
  const out: unknown[] = [];
  for (const item of items) {
    const section = object(object(item)?.itemSectionRenderer);
    if (section) out.push(...unwrapItemSections(array(section.contents)));
    else out.push(item);
  }
  return out;
}

export interface ChannelSection { title?: string; handle?: string; subscriberText?: string; videoCountText?: string; entries: Position[]; continuation?: string; tab?: string }
/** Channel /videos tab: header identity facts plus the rich grid in platform order. */
export function channelSection(initial: unknown): ChannelSection {
  const header = object(get(initial, 'header.pageHeaderRenderer'));
  const view = object(get(header, 'content.pageHeaderViewModel'));
  const title = text(get(view, 'title.dynamicTextViewModel.text.content')) ?? text(get(header, 'pageTitle'));
  const texts: string[] = [];
  for (const row of array(get(view, 'metadata.contentMetadataViewModel.metadataRows'))) {
    for (const part of array(object(row)?.metadataParts)) {
      const content = text(get(part, 'text.content'));
      if (content) texts.push(content);
    }
  }
  const handle = texts.find(value => value.startsWith('@'));
  const subscriberText = texts.find(value => /subscriber/i.test(value));
  const videoCountText = texts.find(value => /\bvideo[s]?\b/i.test(value));
  const tabs = array(get(initial, 'contents.twoColumnBrowseResultsRenderer.tabs')).map(tab => object(get(tab, 'tabRenderer'))).filter((tab): tab is Json => !!tab);
  const active = tabs.find(tab => tab.selected === true) ?? tabs[0];
  const grid = get(active, 'content.richGridRenderer.contents');
  if (grid === undefined) throw new AppError('parse_failed', 'YouTube 频道列表结构未观察到（可能需要改用另一种标签页或页面形态）');
  const contents = array(grid).map(item => {
    const rich = object(object(item)?.richItemRenderer);
    return rich ? rich.content : item;
  });
  const parsed = positionsOf(contents);
  const entries = parsed.entries.map(entry => entry.kind === 'other' && object(entry.node.lockupViewModel) ? { kind: 'video' as const, node: entry.node.lockupViewModel as Json } : entry);
  return {
    ...(title ? { title } : {}), ...(handle ? { handle } : {}), ...(subscriberText ? { subscriberText } : {}), ...(videoCountText ? { videoCountText } : {}),
    entries, ...(parsed.continuation ? { continuation: parsed.continuation } : {}),
    ...(text(active?.tabIdentifier) ?? text(active?.title) ? { tab: text(active?.tabIdentifier) ?? text(active?.title) } : {}),
  };
}

export interface WatchComments { continuation?: string; headerCountText?: string; sectionObserved: boolean }
/** Watch page: the comment continuation offered by the platform, or evidence it was absent. */
export function watchComments(initial: unknown): WatchComments {
  for (const section of collect(initial, 'itemSectionRenderer')) {
    if (section.sectionIdentifier !== 'comment-item-section') continue;
    const header = array(section.contents).map(item => object(get(item, 'commentsHeaderRenderer'))).find(Boolean);
    const countText = text(get(header, 'countText.runs.0.text'));
    return { ...(continuationTokenOfSection(section) ? { continuation: continuationTokenOfSection(section) } : {}), ...(countText ? { headerCountText: countText } : {}), sectionObserved: true };
  }
  return { sectionObserved: false };
}
function continuationTokenOfSection(section: Json): string | undefined {
  for (const item of array(section.contents)) {
    const token = continuationToken(object(item)?.continuationItemRenderer);
    if (token) return token;
  }
  return undefined;
}

export interface ContinuationPayload { items: unknown[]; continuation?: string; observed: boolean }
/** Both browse continuations (onResponseReceivedActions) and next continuations
 * (onResponseReceivedEndpoints/Commands) were observed; this reads whichever the platform returned. */
export function continuationPayload(json: unknown): ContinuationPayload {
  const containers = ['onResponseReceivedActions', 'onResponseReceivedEndpoints', 'onResponseReceivedCommands'];
  const seen = new Set<unknown>();
  const items: unknown[] = [];
  let observed = false;
  let continuation: string | undefined;
  // Responses were observed to split one logical batch over several actions (e.g. a header
  // action followed by the thread action); concatenate in order instead of taking the first.
  const add = (list: unknown[]): void => {
    for (const item of list) {
      if (seen.has(item)) continue;
      seen.add(item);
      items.push(item);
      const token = continuationToken(object(item)?.continuationItemRenderer);
      if (token && !continuation) continuation = token;
    }
  };
  for (const name of containers) {
    for (const raw of array(get(json, name))) {
      const action = object(raw);
      if (!action) continue;
      for (const field of ['appendContinuationItemsAction', 'reloadContinuationItemsCommand']) {
        const values = get(action, field + '.continuationItems');
        if (Array.isArray(values)) { observed = true; add(values); }
      }
    }
  }
  if (items.length === 0) {
    const contents = get(json, 'continuationContents.sectionListContinuation.contents');
    if (Array.isArray(contents)) { observed = true; add(contents.flatMap(section => array(object(object(section)?.itemSectionRenderer)?.contents))); }
  }
  return { items, observed, ...(continuation ? { continuation } : {}) };
}
function continuationIn(items: unknown[]): string | undefined {
  for (const item of items) {
    const token = continuationToken(object(item)?.continuationItemRenderer);
    if (token) return token;
  }
  return undefined;
}

export interface SearchContinuation extends SearchSection { headerCountText?: string }
export function searchContinuation(json: unknown): SearchContinuation {
  const payload = continuationPayload(json);
  if (!payload.observed) throw new AppError('parse_failed', 'YouTube 搜索续批结构未观察到，未当作空结果');
  const parsed = positionsOf(unwrapItemSections(payload.items));
  return { entries: parsed.entries, ...(payload.continuation ?? parsed.continuation ? { continuation: payload.continuation ?? parsed.continuation } : {}) };
}
export function channelContinuation(json: unknown): ChannelSection {
  const payload = continuationPayload(json);
  if (!payload.observed) throw new AppError('parse_failed', 'YouTube 频道续批结构未观察到，未当作空列表');
  const parsed = positionsOf(payload.items.map(item => {
    const rich = object(object(item)?.richItemRenderer);
    return rich ? rich.content : item;
  }));
  const entries = parsed.entries.map(entry => entry.kind === 'other' && object(entry.node.lockupViewModel) ? { kind: 'video' as const, node: entry.node.lockupViewModel as Json } : entry);
  return { entries, ...(payload.continuation ?? parsed.continuation ? { continuation: payload.continuation ?? parsed.continuation } : {}) };
}

export interface CommentThread { view: Json; raw: unknown; parentId?: string }
export interface CommentBatch { threads: CommentThread[]; continuation?: string; headerCountText?: string; entities: Map<string, Json> }
/** Adds a thread and any inline sub-threads. Native nesting is the only parent evidence used
 * for sub-threads; the entity side table is joined later by the adapter. */
function addCommentThread(node: unknown, threads: CommentThread[], parentId?: string): void {
  const renderer = object(node);
  if (!renderer) return;
  const view = object(get(renderer, 'commentViewModel.commentViewModel')) ?? {};
  const id = text(view.commentId);
  threads.push({ view, raw: renderer, ...(parentId ? { parentId } : {}) });
  for (const sub of array(get(renderer, 'replies.commentRepliesRenderer.subThreads'))) {
    const child = object(get(sub, 'commentThreadRenderer'));
    if (child) addCommentThread(child, threads, id);
  }
}
/** Comment/replies continuation response: platform order plus the entity payload side table. */
export function commentBatch(json: unknown): CommentBatch {
  const entities = new Map<string, Json>();
  for (const mutation of array(get(json, 'frameworkUpdates.entityBatchUpdate.mutations'))) {
    const entity = object(object(object(mutation)?.payload)?.commentEntityPayload);
    if (!entity) continue;
    const key = text(entity.key);
    if (key) entities.set(key, entity);
  }
  const threads: CommentThread[] = [];
  let headerCountText: string | undefined;
  const payload = continuationPayload(json);
  for (const raw of payload.items) {
    const item = object(raw);
    if (!item) continue;
    if (object(item.commentThreadRenderer)) addCommentThread(item.commentThreadRenderer, threads);
    else if (object(item.commentsHeaderRenderer)) headerCountText = text(get(item, 'commentsHeaderRenderer.countText.runs.0.text')) ?? text(get(item, 'commentsHeaderRenderer.headerText.runs.0.text'));
  }
  const continuation = payload.continuation;
  // An observed header with no threads is a legitimate empty batch; only reject a response
  // that carries none of the observed structures at all.
  if (threads.length === 0 && !continuation && entities.size === 0 && !headerCountText) throw new AppError('parse_failed', 'YouTube 评论续批结构未观察到');
  return { threads, ...(continuation ? { continuation } : {}), ...(headerCountText ? { headerCountText } : {}), entities };
}

/** Reply continuation token attached to one top-level thread. */
export function repliesToken(thread: unknown): string | undefined {
  const renderer = object(get(thread, 'replies.commentRepliesRenderer'));
  for (const sub of array(renderer?.subThreads)) {
    const token = continuationToken(object(sub)?.continuationItemRenderer);
    if (token) return token;
  }
  return undefined;
}

export interface PlayerFacts {
  playability: { status?: string; reason?: string };
  details: Json;
  microformat: Json;
  streaming: Json;
}
export function playerFacts(player: unknown): PlayerFacts {
  const reason = text(get(player, 'playabilityStatus.reason'));
  const status = text(get(player, 'playabilityStatus.status'));
  return {
    playability: { ...(status ? { status } : {}), ...(reason ? { reason } : {}) },
    details: object(get(player, 'videoDetails')) ?? {},
    microformat: object(get(player, 'microformat.playerMicroformatRenderer')) ?? {},
    streaming: object(get(player, 'streamingData')) ?? {},
  };
}
