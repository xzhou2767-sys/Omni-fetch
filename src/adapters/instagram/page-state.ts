import type { Attachment, CommentV2, ContentRef, ContentV2, DetailV2, MediaV2, PositionV2, SourceV2 } from '../../core/contract-v2.js';
import type { AttachmentType, ContentType } from '../../core/contract-v2.js';
import { AppError } from '../../core/errors.js';
import { projectInstagram } from './redaction.js';
import { parse, type DefaultTreeAdapterTypes } from 'parse5';

/**
 * Instagram 网页是 Relay/GraphQL 应用：匿名首屏可用的结构化原料来自导航 HTML 中
 * 的 <script type="application/json"> 预取数据（页面状态），续批来自同页 GraphQL 响应。
 * 本文件只做纯解析与映射：不启动浏览器、不访问平台。
 *
 * 证据：docs/f07f-instagram-method-evidence.md
 * - 帖子/Reels/轮播/图片：xig_polaris_media（含 if_not_gated_logged_out 与 comments_connection）
 * - 话题列表：xig_logged_out_popular_search_media_info.edges / page_info
 * - 评论续批：xig_polaris_media.comments_connection（PolarisLoggedOutDesktopWWWPostCommentsPaginationQuery）
 */

export const INSTAGRAM_STATE_LIMITATIONS = [
  '原料来自导航 HTML 内嵌的 Relay 预取数据（page_state），不是平台公开 JSON API 契约；字段随页面版本变化。',
  '已知认证字段、URL与内嵌结构中的认证值已投影遮蔽；头像/追踪字段移除。必要媒体签名保留但会过期，不承诺识别未知秘密。',
  '列表节点可能缺少 taken_at / like_count 等字段；缺失保持未知，不补造。',
] as const;

export interface CapturedGraphql {
  url: string;
  requestName: string | null;
  variables: unknown;
  data: unknown;
  at: string;
}

/** 一次页面导航的原始观察；documentHtml 是导航响应体，domHtml 是渲染后的 DOM。 */
export interface InstagramCapture {
  pageUrl: string;
  finalUrl: string;
  status: number | null;
  documentHtml: string;
  domHtml?: string;
  collectedAt: string;
  graphql: CapturedGraphql[];
  observation?: { graphqlDispatches: number; blockedGraphqlRequests: number; blockedAncillaryRequests: number; cleanupConfirmed: boolean };
}

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
function asObject(value: unknown, message: string): JsonObject {
  if (!isObject(value)) throw new AppError('parse_failed', message);
  return value;
}
function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}
function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}
function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}
function isoFromUnix(value: unknown): string | undefined {
  const seconds = asNumber(value);
  if (seconds === undefined) return undefined;
  const date = new Date(seconds * 1000);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

/** Parse every JSON script in an HTML document; malformed scripts are skipped, not guessed. */
export function parseJsonScripts(html: string): unknown[] {
  return managedDocumentScripts(html).map(entry => entry.value);
}

/** Depth-first search for the first value under an exact key. */
export function findFirstByKey(root: unknown, key: string): unknown {
  const stack: unknown[] = [root];
  const seen = new Set<object>();
  while (stack.length) {
    const node = stack.pop();
    if (!node || typeof node !== 'object' || seen.has(node)) continue;
    seen.add(node);
    if (!Array.isArray(node) && Object.prototype.hasOwnProperty.call(node, key)) return (node as JsonObject)[key];
    for (const value of Object.values(node)) if (value && typeof value === 'object') stack.push(value);
  }
  return undefined;
}

/** Every value under an exact key, in document order. */
export function findAllByKey(root: unknown, key: string): unknown[] {
  const values: unknown[] = [];
  const stack: unknown[] = [root];
  const seen = new Set<object>();
  while (stack.length) {
    const node = stack.pop();
    if (!node || typeof node !== 'object' || seen.has(node)) continue;
    seen.add(node);
    if (!Array.isArray(node) && Object.prototype.hasOwnProperty.call(node, key)) values.push((node as JsonObject)[key]);
    for (const value of Object.values(node)) if (value && typeof value === 'object') stack.push(value);
  }
  return values;
}

function parseState(capture: InstagramCapture): unknown[] {
  return parseJsonScripts(capture.documentHtml);
}

/** Known authentication/tracking projection, before native data reaches snapshots. */
export function sanitizeNative(value: unknown): unknown { return projectInstagram(value); }

export interface PostState {
  media: JsonObject;
  comments: JsonObject | null;
  stateKind: 'page_state';
}

/** Internal raw objects must be projected with sanitizeNative before publication. */
export interface ManagedPostCommentsState extends PostState {
  mediaPk: string;
  /** scriptIndex counts application/json script nodes, including malformed ones. */
  evidence: { posts: { scriptIndex: number; nodeOrdinal: number; raw: JsonObject }[]; connectionOwners: { scriptIndex: number; nodeOrdinal: number; raw: JsonObject }[] };
}

/** Extract one post's xig_polaris_media and its top-level comments_connection. */
export function extractPostState(capture: InstagramCapture): PostState {
  const scripts = parseState(capture);
  let code: string | undefined;
  try { code = /^\/(?:p|reel)\/([A-Za-z0-9_-]{5,64})\/$/.exec(new URL(capture.pageUrl).pathname)?.[1]; } catch { /* rejected below */ }
  const mediaPk = code ? anonymousPostMediaPk(capture, code) : undefined;
  if (!code || !mediaPk) throw new AppError('parse_failed', 'Instagram 页面缺少唯一可核验的帖子身份');
  const matches = scripts.flatMap(script => findAllByKey(script, 'xig_polaris_media')).filter(isObject).filter(value => {
    const inner = isObject(value.if_not_gated_logged_out) ? value.if_not_gated_logged_out : value;
    return inner.code === code && inner.pk === mediaPk;
  });
  if (matches.length > 1 && matches.some(value => !equivalentJson(value, matches[0]))) throw new AppError('parse_failed', 'Instagram 页面包含冲突的同帖原料');
  const media = matches[0];
  if (!isObject(media)) {
    throw new AppError('parse_failed', 'Instagram 页面未包含可识别的帖子预取数据', {
      hint: '导航可能被登录/挑战页替换，或页面版本已变化；原始 HTML 长度 ' + capture.documentHtml.length,
    });
  }
  const comments = isObject(media.comments_connection) ? media.comments_connection : null;
  return { media, comments, stateKind: 'page_state' };
}

function normalizeInstagramMediaId(value: string): string {
  const normalized = value.startsWith('POLARIS_') ? value.slice('POLARIS_'.length) : value;
  if (!/^\d{1,32}$/.test(normalized)) throw new AppError('parse_failed', 'Instagram 媒体原生身份格式无效');
  return normalized;
}

/** JSON object key order is irrelevant; array order and duplicate positions are
 * retained. Iterate with explicit bounds so hostile depth cannot exhaust the stack. */
function equivalentJson(left: unknown, right: unknown): boolean {
  const pending = [{ left, right, depth: 0 }];
  let count = 0;
  while (pending.length) {
    const pair = pending.pop()!;
    if (++count > 200000 || pair.depth > 128) throw new AppError('parse_failed', 'Instagram 评论连接比较超过解析预算');
    if (Object.is(pair.left, pair.right)) continue;
    if (!pair.left || !pair.right || typeof pair.left !== 'object' || typeof pair.right !== 'object') return false;
    const leftArray = Array.isArray(pair.left), rightArray = Array.isArray(pair.right);
    if (leftArray !== rightArray) return false;
    if (Array.isArray(pair.left) && Array.isArray(pair.right)) {
      if (pair.left.length !== pair.right.length) return false;
      for (let index = 0; index < pair.left.length; index++) pending.push({ left: pair.left[index], right: pair.right[index], depth: pair.depth + 1 });
      continue;
    }
    const a = pair.left as JsonObject, b = pair.right as JsonObject;
    const keys = Object.keys(a);
    if (keys.length !== Object.keys(b).length || keys.some(key => !Object.hasOwn(b, key))) return false;
    for (const key of keys) pending.push({ left: a[key], right: b[key], depth: pair.depth + 1 });
  }
  return true;
}

/** Canonical decimal value, used only for checking JSON number round trips. */
function decimalValue(token: string): string {
  const match = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(token)!;
  if ((match[4]?.replace(/^[+-]?0*/, '').length ?? 0) > 8) throw new AppError('parse_failed', 'Instagram JSON 数值指数超过解析预算');
  const fraction = match[3] ?? '';
  const digits = (match[2]! + fraction).replace(/^0+/, '');
  if (!digits) return match[1] ? '-0' : '0';
  const significant = digits.replace(/0+$/, '');
  const exponent = BigInt(match[4] ?? '0') - BigInt(fraction.length) + BigInt(digits.length - significant.length);
  return (match[1] ?? '') + significant + 'e' + exponent.toString();
}

/** JSON.parse silently collapses repeated object keys and may round numbers.
 * Its successful parse validates the grammar first; this pass checks decoded
 * keys and round-trippable numeric values without recursively walking input. */
function assertUniqueJsonKeys(content: string): void {
  const stack: ({ kind: 'object'; keys: Set<string>; expectKey: boolean } | { kind: 'array' })[] = [];
  const numberToken = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
  for (let index = 0; index < content.length; index++) {
    const character = content[index];
    if (character === '"') {
      const start = index++;
      while (index < content.length) {
        if (content[index] === '\\') { index += 2; continue; }
        if (content[index] === '"') break;
        index++;
      }
      const frame = stack.at(-1);
      if (frame?.kind === 'object' && frame.expectKey) {
        const key = JSON.parse(content.slice(start, index + 1)) as string;
        if (frame.keys.has(key)) throw new AppError('parse_failed', 'Instagram JSON 包含重复的对象键');
        frame.keys.add(key);
        frame.expectKey = false;
      }
    } else if (character === '-' || character !== undefined && character >= '0' && character <= '9') {
      numberToken.lastIndex = index;
      const match = numberToken.exec(content)!;
      const value = Number(match[0]);
      if (!Number.isFinite(value) || Number.isInteger(value) && !Number.isSafeInteger(value) ||
          decimalValue(match[0]) !== decimalValue(JSON.stringify(value))) {
        throw new AppError('parse_failed', 'Instagram JSON 含无法精确保留的数值');
      }
      index = numberToken.lastIndex - 1;
    } else if (character === '{' || character === '[') {
      if (stack.length >= 128) throw new AppError('parse_failed', 'Instagram JSON 嵌套超过解析预算');
      stack.push(character === '{' ? { kind: 'object', keys: new Set(), expectKey: true } : { kind: 'array' });
    } else if (character === '}' || character === ']') {
      stack.pop();
    } else if (character === ',') {
      const frame = stack.at(-1);
      if (frame?.kind === 'object') frame.expectKey = true;
    }
  }
}

/** Strict in-memory parse for a managed comment response; callers must project
 * known credentials before persisting or publishing the returned raw values. */
export function parseManagedCommentResponse(text: string): unknown {
  if (Buffer.byteLength(text, 'utf8') > 4 * 1024 * 1024) throw new AppError('parse_failed', 'Instagram 评论响应超过解析预算');
  let value: unknown;
  try { value = JSON.parse(text) as unknown; }
  catch { throw new AppError('parse_failed', 'Instagram 评论响应不是有效 JSON'); }
  assertUniqueJsonKeys(text);
  return value;
}

/** Parse the navigation response as inert HTML, not as a regular expression:
 * comments, raw-text elements and template contents are not active script nodes. */
function managedDocumentScripts(html: string): { value: unknown; scriptIndex: number }[] {
  if (Buffer.byteLength(html, 'utf8') > 4 * 1024 * 1024) throw new AppError('parse_failed', 'Instagram 页面超过解析预算');
  const document = parse(html, { scriptingEnabled: true });
  const pending: DefaultTreeAdapterTypes.Node[] = [document];
  const values: { value: unknown; scriptIndex: number }[] = [];
  let count = 0, scriptCount = 0;
  while (pending.length && count++ < 200000) {
    const node = pending.pop()!;
    if ('tagName' in node && ['template', 'noscript'].includes(node.tagName)) continue;
    if ('tagName' in node && node.tagName === 'script' && node.namespaceURI === 'http://www.w3.org/1999/xhtml' &&
        node.attrs.find(attr => attr.name === 'type')?.value.trim().toLowerCase() === 'application/json') {
      if (++scriptCount > 128) throw new AppError('parse_failed', 'Instagram JSON 脚本数量超过解析预算');
      const content = node.childNodes.map(child => child.nodeName === '#text' && 'value' in child ? child.value : '').join('');
      let value: unknown;
      try { value = JSON.parse(content) as unknown; } catch { continue; /* malformed scripts are not evidence */ }
      assertUniqueJsonKeys(content);
      values.push({ value, scriptIndex: scriptCount - 1 });
      continue;
    }
    if ('childNodes' in node) for (let index = node.childNodes.length - 1; index >= 0; index--) pending.push(node.childNodes[index]!);
  }
  if (pending.length) throw new AppError('parse_failed', 'Instagram HTML 结构超过解析预算');
  return values;
}

/** Navigation may pre-bind anonymous pagination only from actual JSON script
 * nodes of this exact post document. Unknown/ambiguous identity binds nothing. */
export function anonymousPostMediaPk(capture: InstagramCapture, code: string): string | undefined {
  try {
    const expected = new URL(capture.pageUrl), actual = new URL(capture.finalUrl);
    if (capture.status !== 200 || expected.href !== actual.href || expected.origin !== 'https://www.instagram.com' || expected.username || expected.password || expected.search || expected.hash ||
        !['/p/' + code + '/', '/reel/' + code + '/'].includes(expected.pathname)) return undefined;
    const pending = managedDocumentScripts(capture.documentHtml).map(entry => entry.value);
    const candidates: { codes: unknown[]; pks: string[]; malformed: boolean }[] = [];
    const found = new Set<string>(); let count = 0, invalid = false;
    while (pending.length && count++ < 200000) {
      const node = pending.pop();
      if (!node || typeof node !== 'object') continue;
      if (Array.isArray(node)) {
        if (node.length > 200000 - count) return undefined;
        count += node.length;
        for (const value of node) if (value && typeof value === 'object') pending.push(value);
        continue;
      }
      const record = node as JsonObject;
      const media = isObject(record.xig_polaris_media) ? record.xig_polaris_media : undefined;
      const inner = media && isObject(media.if_not_gated_logged_out) ? media.if_not_gated_logged_out : media;
      if (media) {
        const identities = inner && inner !== media ? [media, inner] : [media];
        const codes = identities.map(value => value.code).filter(value => value !== undefined && value !== null);
        const rawPks = identities.map(value => value.pk).filter(value => value !== undefined && value !== null);
        const malformed = rawPks.some(value => typeof value !== 'string' || !value || value.length > 256);
        const pks = rawPks.filter((value): value is string => typeof value === 'string' && !!value && value.length <= 256);
        candidates.push({ codes, pks, malformed });
        if (codes.includes(code)) {
          if (malformed || codes.some(value => value !== code) || new Set(pks).size !== 1) invalid = true;
          else found.add(pks[0]!);
        }
      }
      const values = Object.values(record);
      if (values.length > 200000 - count) return undefined;
      for (const value of values) if (value && typeof value === 'object') pending.push(value);
    }
    if (pending.length || invalid || found.size !== 1) return undefined;
    const selected = [...found][0]!;
    if (candidates.some(entry => entry.pks.includes(selected) && (entry.malformed || entry.pks.some(pk => pk !== selected) || entry.codes.some(value => value !== code)))) return undefined;
    return selected;
  } catch { return undefined; }
}

/** Logged-in SSR can split the post code and comment connection across two
 * objects. Join them only by the same native media id in this exact document. */
export function extractManagedPostComments(capture: InstagramCapture, expectedCode: string): ManagedPostCommentsState {
  if (!/^[A-Za-z0-9_-]{5,64}$/.test(expectedCode)) throw new AppError('parse_failed', 'Instagram 请求帖子短码无效');
  let page: URL, final: URL;
  try { page = new URL(capture.pageUrl); final = new URL(capture.finalUrl); }
  catch { throw new AppError('parse_failed', 'Instagram 受管评论页面地址无效'); }
  if (capture.status !== 200 || page.href !== final.href || page.origin !== 'https://www.instagram.com' || page.username || page.password ||
      page.search || page.hash || !['/p/' + expectedCode + '/', '/reel/' + expectedCode + '/'].includes(page.pathname)) {
    throw new AppError('parse_failed', 'Instagram 受管评论页面与请求帖子不一致');
  }
  const scripts = managedDocumentScripts(capture.documentHtml);
  const pending: { value: unknown; scriptIndex: number }[] = [];
  for (let index = scripts.length - 1; index >= 0; index--) pending.push(scripts[index]!);
  const seen = new Set<object>();
  const posts: { node: JsonObject; ids: string[]; malformed: boolean; scriptIndex: number; nodeOrdinal: number }[] = [];
  const postCandidates: { node: JsonObject; ids: string[]; malformed: boolean }[] = [];
  const owners: { owner: JsonObject; ids: string[]; malformed: boolean; connection?: JsonObject }[] = [];
  const connections: { owner: JsonObject; connection: JsonObject; ids: string[]; malformed: boolean; scriptIndex: number; nodeOrdinal: number }[] = [];
  const codeIdentities: { code: string; ids: string[] }[] = [];
  let count = 0;
  while (pending.length && count++ < 200000) {
    const { value, scriptIndex } = pending.pop()!;
    if (!value || typeof value !== 'object' || seen.has(value)) continue;
    seen.add(value);
    if (Array.isArray(value)) {
      if (value.length > 200000 - count) throw new AppError('parse_failed', 'Instagram 受管评论页面结构超出解析预算');
      count += value.length;
      for (let index = value.length - 1; index >= 0; index--) if (value[index] && typeof value[index] === 'object') pending.push({ value: value[index], scriptIndex });
      continue;
    }
    const node = value as JsonObject;
    const isPost = node.__typename === 'XDTMediaDict', isOwner = node.__typename === 'XIGPolarisVideoMedia';
    const normalized = (['pk', 'id'] as const).filter(key => node[key] !== undefined && node[key] !== null).map(key => {
      const id = node[key];
      if (typeof id !== 'string') return '';
      // XDTMediaDict.id can be the observed mediaPk_ownerPk compound; its
      // first numeric component must still agree with the separate media pk.
      if (isPost && key === 'id' && /^\d{1,32}_\d{1,32}$/.test(id)) return id.split('_')[0]!;
      return id.replace(/^POLARIS_/, '');
    });
    const malformed = normalized.some(id => !/^\d{1,32}$/.test(id));
    const ids = normalized.filter(id => /^\d{1,32}$/.test(id));
    if (isPost) {
      postCandidates.push({ node, ids, malformed });
      if (node.code === expectedCode) posts.push({ node, ids, malformed, scriptIndex, nodeOrdinal: count });
    }
    if (isPost && typeof node.code === 'string' && /^[A-Za-z0-9_-]{5,64}$/.test(node.code) && ids.length) codeIdentities.push({ code: node.code, ids });
    if (isOwner) {
      const connection = isObject(node.comments_connection) && Array.isArray(node.comments_connection.edges) ? node.comments_connection : undefined;
      owners.push({ owner: node, ids, malformed, ...(connection ? { connection } : {}) });
      if (connection) connections.push({ owner: node, connection, ids, malformed, scriptIndex, nodeOrdinal: count });
    }
    const children = Object.values(node);
    if (children.length > 200000 - count) throw new AppError('parse_failed', 'Instagram 受管评论页面结构超出解析预算');
    for (let index = children.length - 1; index >= 0; index--) if (children[index] && typeof children[index] === 'object') pending.push({ value: children[index], scriptIndex });
  }
  if (pending.length) throw new AppError('parse_failed', 'Instagram 受管评论页面结构超出解析预算');
  const postIds = new Set(posts.flatMap(post => post.ids));
  if (!posts.length || posts.some(post => post.malformed || !post.ids.length || new Set(post.ids).size !== 1) || postIds.size !== 1) {
    throw new AppError('parse_failed', 'Instagram 受管评论页面包含冲突的帖子身份');
  }
  const selectedId = [...postIds][0]!;
  const compoundIds = new Set(postCandidates.filter(entry => entry.ids.includes(selectedId) && typeof entry.node.id === 'string' && /^\d{1,32}_\d{1,32}$/.test(entry.node.id)).map(entry => entry.node.id as string));
  if (compoundIds.size > 1) throw new AppError('parse_failed', 'Instagram 关联帖子对象的复合身份不一致');
  if (postCandidates.some(entry => (entry.node.code === expectedCode || entry.ids.includes(selectedId)) &&
      (entry.malformed || !entry.ids.length || entry.ids.some(id => id !== selectedId) ||
       entry.node.code !== undefined && entry.node.code !== expectedCode))) {
    throw new AppError('parse_failed', 'Instagram 关联帖子对象的原生身份不一致');
  }
  if (codeIdentities.some(entry => entry.code !== expectedCode && entry.ids.includes(selectedId))) {
    throw new AppError('parse_failed', 'Instagram 帖子原生身份对应多个短码');
  }
  if (owners.some(entry => (entry.owner.code === expectedCode || entry.ids.includes(selectedId)) &&
      (entry.malformed || !entry.ids.length || entry.ids.some(id => id !== selectedId) ||
       entry.owner.code !== undefined && entry.owner.code !== expectedCode ||
       Object.hasOwn(entry.owner, 'comments_connection') && !entry.connection))) {
    throw new AppError('parse_failed', 'Instagram 评论媒体与帖子原生身份或连接不一致');
  }
  const matches = connections.filter(entry => entry.ids.includes(selectedId));
  if (!matches.length) throw new AppError('parse_failed', 'Instagram 未能将受管评论连接到当前帖子');
  const selected = matches[0]!;
  if (matches.some(match => match.malformed || match.ids.some(id => id !== selectedId) ||
      match.owner.code !== undefined && match.owner.code !== expectedCode || !equivalentJson(match.connection, selected.connection))) {
    throw new AppError('parse_failed', 'Instagram 受管评论页面包含冲突的帖子或评论连接');
  }
  return { media: posts[0]!.node, mediaPk: selectedId, comments: selected.connection, evidence: {
    posts: posts.map(post => ({ scriptIndex: post.scriptIndex, nodeOrdinal: post.nodeOrdinal, raw: post.node })),
    connectionOwners: matches.map(match => ({ scriptIndex: match.scriptIndex, nodeOrdinal: match.nodeOrdinal, raw: match.owner })),
  }, stateKind: 'page_state' };
}

export interface TopicState {
  connection: JsonObject;
  stateKind: 'page_state' | 'xhr';
}

/** Extract a topic media connection from SSR or from a pagination GraphQL response. */
export function extractTopicState(payload: unknown, stateKind: TopicState['stateKind']): TopicState {
  const connection = findFirstByKey(payload, 'xig_logged_out_popular_search_media_info');
  if (!isObject(connection)) throw new AppError('parse_failed', 'Instagram 话题列表响应未包含可识别的媒体连接');
  return { connection, stateKind };
}

export interface CommentsState {
  connection: JsonObject;
  stateKind: 'page_state' | 'xhr';
  mediaIdentity: { code?: string; pk?: string };
  identityBasis: 'response-fields-and-request-context' | 'request-context-only';
}
export interface ManagedCommentsState extends CommentsState {
  /** Internal raw object; callers project before publishing it. */
  evidence: { media: JsonObject };
}

/** Extract the comments connection from a post payload. */
export function extractCommentsState(payload: unknown, stateKind: CommentsState['stateKind'], expected?: { code: string; mediaPk: string }): CommentsState {
  const media = findFirstByKey(payload, 'xig_polaris_media');
  if (!isObject(media)) throw new AppError('parse_failed', 'Instagram 评论载荷未包含帖子对象');
  const connection = isObject(media.comments_connection) ? media.comments_connection : undefined;
  if (!connection) throw new AppError('parse_failed', 'Instagram 帖子未包含 comments_connection');
  const identities = [media, isObject(media.if_not_gated_logged_out) ? media.if_not_gated_logged_out : undefined].filter(isObject);
  const mediaIdentity: { code?: string; pk?: string } = {};
  for (const identity of identities) for (const key of ['code', 'pk'] as const) {
    const value = identity[key];
    if (value === undefined || value === null) continue;
    if (typeof value !== 'string' || !value || (expected && value !== (key === 'code' ? expected.code : expected.mediaPk)) || (mediaIdentity[key] !== undefined && mediaIdentity[key] !== value)) {
      throw new AppError('parse_failed', 'Instagram 评论续批响应的媒体身份与本次请求不一致');
    }
    mediaIdentity[key] = value;
  }
  return { connection, stateKind, mediaIdentity, identityBasis: Object.keys(mediaIdentity).length ? 'response-fields-and-request-context' : 'request-context-only' };
}

/** The logged-in query's response aliases were observed on the current client;
 * unrelated or contradictory objects must not be used as the current batch. */
export function extractManagedCommentsState(payload: unknown, expected: { code: string; mediaPk: string }): ManagedCommentsState {
  if (!/^[A-Za-z0-9_-]{5,64}$/.test(expected.code)) throw new AppError('parse_failed', 'Instagram 请求帖子短码无效');
  normalizeInstagramMediaId(expected.mediaPk);
  const data = isObject(payload) && isObject(payload.data) ? payload.data : undefined;
  const media = data && isObject(data.comments_media) ? data.comments_media : undefined;
  const connection = media && isObject(media.comments_connection) ? media.comments_connection : undefined;
  if (!media || !connection || !Array.isArray(connection.edges) || !isObject(connection.page_info)) throw new AppError('parse_failed', 'Instagram 受管续批缺少已证评论连接');
  const mediaIdentity: { code?: string; pk?: string } = {};
  for (const [key, expectedValue] of [['code', expected.code], ['pk', expected.mediaPk], ['id', expected.mediaPk]] as const) {
    const value = media[key];
    if (value === undefined || value === null) continue;
    if (typeof value !== 'string' || !value || (key === 'code' ? value !== expectedValue : normalizeInstagramMediaId(value) !== normalizeInstagramMediaId(expectedValue))) {
      throw new AppError('parse_failed', 'Instagram 受管续批媒体身份不一致');
    }
    if (key === 'code') mediaIdentity.code = value;
    else mediaIdentity.pk = normalizeInstagramMediaId(value);
  }
  return { connection, stateKind: 'xhr', mediaIdentity, identityBasis: Object.keys(mediaIdentity).length ? 'response-fields-and-request-context' : 'request-context-only', evidence: { media } };
}

function mediaType(node: JsonObject): ContentType {
  const type = asNumber(node.media_type);
  if (type === 1) return 'image';
  if (type === 2) return 'video';
  if (type === 8) return 'image';
  const typename = asString(node.__typename);
  if (typename?.includes('Video')) return 'video';
  if (typename?.includes('Image') || typename?.includes('Carousel')) return 'image';
  if (Array.isArray(node.video_versions) && node.video_versions.length) return 'video';
  if (Array.isArray(node.image_versions2) || Array.isArray(node.carousel_media)) return 'image';
  return 'unknown';
}

function attachmentType(node: JsonObject): AttachmentType {
  if (Array.isArray(node.video_versions) && node.video_versions.length) return 'video';
  if (firstImageUrl(node) !== undefined) return 'image';
  return 'unknown';
}

function firstVideoUrl(node: JsonObject): string | undefined {
  for (const version of asArray(node.video_versions)) {
    if (isObject(version)) {
      const url = asString(version.url);
      if (url) return url;
    }
  }
  return undefined;
}

function firstImageUrl(node: JsonObject): string | undefined {
  const versions = isObject(node.image_versions2) ? node.image_versions2 : undefined;
  for (const candidate of asArray(versions?.candidates)) {
    if (isObject(candidate)) {
      const url = asString(candidate.url);
      if (url) return url;
    }
  }
  return asString(node.display_uri);
}

function attachmentFromNode(node: JsonObject, owner: ContentRef, idFallback?: string): Attachment {
  const type = attachmentType(node);
  const url = type === 'video' ? firstVideoUrl(node) : firstImageUrl(node);
  const nativeId = asString(node.pk) ?? asString(node.code) ?? idFallback;
  return {
    ...(nativeId === undefined ? {} : { ref: { content: owner, id: nativeId } }),
    type,
    ...(url === undefined ? {} : { url }),
    raw: sanitizeNative(node),
  };
}

function attachmentsFor(media: JsonObject, ref: ContentRef): Attachment[] | undefined {
  const carousel = asArray(media.carousel_media);
  if (carousel.length > 0) {
    return carousel.map(child => isObject(child) ? attachmentFromNode(child, ref) : { type: 'unknown', raw: sanitizeNative(child) });
  }
  const type = attachmentType(media);
  if (type === 'unknown' || (type === 'video' ? firstVideoUrl(media) === undefined : firstImageUrl(media) === undefined)) return undefined;
  return [attachmentFromNode(media, ref)];
}

function statsFor(node: JsonObject): ContentV2['stats'] | undefined {
  const stats: NonNullable<ContentV2['stats']> = {};
  const play = asNumber(node.play_count);
  const like = asNumber(node.like_count);
  const reply = asNumber(node.comment_count);
  if (play !== undefined) stats.play = play;
  if (like !== undefined) stats.like = like;
  if (reply !== undefined) stats.reply = reply;
  return Object.keys(stats).length ? stats : undefined;
}

function canonicalPostUrl(code: string): string {
  return 'https://www.instagram.com/p/' + code + '/';
}

/** Map an SSR media node to the ContentV2 shell; unknown fields stay absent. */
export function mapMediaNode(node: JsonObject, ref: ContentRef): ContentV2 {
  node = sanitizeNative(node) as JsonObject;
  const code = asString(node.code);
  if (!code) throw new AppError('parse_failed', 'Instagram 帖子对象缺少短码');
  if (code !== ref.id) throw new AppError('parse_failed', 'Instagram 页面帖子短码与请求不一致', { hint: '请求 ' + ref.id + '，页面 ' + code });
  const user = isObject(node.user) ? node.user : undefined;
  const caption = isObject(node.caption) ? node.caption : undefined;
  const type = mediaType(node);
  const stats = statsFor(node);
  const attachments = attachmentsFor(node, ref);
  const coverUrl = asString(node.display_uri) ?? firstImageUrl(node);
  return {
    ref: { platform: 'instagram', id: code },
    type,
    url: canonicalPostUrl(code),
    ...(asString(caption?.text) === undefined ? {} : { text: asString(caption?.text)! }),
    ...(asString(user?.username) === undefined ? {} : { author: asString(user?.username)! }),
    ...(isoFromUnix(node.taken_at) === undefined ? {} : { publishedAt: isoFromUnix(node.taken_at)! }),
    ...(coverUrl === undefined ? {} : { coverUrl }),
    ...(stats === undefined ? {} : { stats }),
    ...(attachments === undefined ? {} : { attachments }),
    raw: sanitizeNative(node),
  };
}

function source(pageUrl: string, collectedAt: string, tab: string, limitations: string[] = []): SourceV2 {
  return { method: 'page_state', pageUrl: sanitizeNative(pageUrl) as string, tab, collectedAt, limitations: [...INSTAGRAM_STATE_LIMITATIONS, ...limitations] };
}

export function postStateDetail(capture: InstagramCapture, ref: ContentRef): DetailV2 {
  const state = extractPostState(capture);
  const safeMedia = sanitizeNative(state.media) as JsonObject;
  const node = isObject(safeMedia.if_not_gated_logged_out) ? safeMedia.if_not_gated_logged_out : safeMedia;
  const item = mapMediaNode(node, ref);
  return {
    contractVersion: 2,
    operation: 'detail',
    item,
    source: source(capture.finalUrl, capture.collectedAt, 'post'),
    raw: {
      stateKind: state.stateKind,
      media: sanitizeNative(state.media),
      commentsConnection: state.comments ? sanitizeNative(state.comments) : null,
      documentBytes: Buffer.byteLength(capture.documentHtml, 'utf8'),
      ...(capture.observation ? { observation: capture.observation } : {}),
    },
  };
}

export function postStateMedia(capture: InstagramCapture, ref: ContentRef): MediaV2 {
  const detail = postStateDetail(capture, ref);
  const attachments = detail.item.attachments ?? [];
  if (attachments.length === 0) {
    throw new AppError('parse_failed', 'Instagram 帖子未观察到媒体候选', { hint: '帖子可能只有文字或字段未被页面预取' });
  }
  return {
    contractVersion: 2,
    operation: 'resolve_media',
    ref: detail.item.ref,
    attachments,
    source: { ...detail.source, limitations: [...(detail.source.limitations ?? []), '候选顺序沿用原生 carousel_media / image_versions2 / video_versions 顺序；不替调用方选择清晰度。'] },
    raw: detail.raw,
  };
}

export interface TopicBatchState {
  positions: PositionV2[];
  hasMore: boolean | null;
  nextCursor?: { v: 1; kind: 'topic'; topic: string; after: string };
  raw: unknown;
  collectedAt: string;
  pageUrl: string;
  sourceKind: 'page_state' | 'xhr';
  requestName?: string;
}

/** Map one topic media connection batch to a ListV2-compatible payload. */
export function mapTopicBatch(connection: JsonObject, topic: string, capture: InstagramCapture, stateKind: 'page_state' | 'xhr', requestName?: string): TopicBatchState {
  if (!Array.isArray(connection.edges)) throw new AppError('parse_failed', 'Instagram 话题连接缺少 edges 数组，不能确认空列表');
  const edges = connection.edges;
  if (edges.length === 0 && !isObject(connection.page_info)) throw new AppError('parse_failed', 'Instagram 空话题连接缺少同批分页事实');
  const positions: PositionV2[] = [];
  for (const edge of edges) {
    if (!isObject(edge) || !isObject(edge.node)) { positions.push({ kind: 'other', raw: sanitizeNative(edge) }); continue; }
    const node = sanitizeNative(edge.node) as JsonObject;
    const code = asString(node.code);
    if (!code) { positions.push({ kind: 'other', raw: sanitizeNative(edge) }); continue; }
    const ref: ContentRef = { platform: 'instagram', id: code };
    const user = isObject(node.user) ? node.user : undefined;
    const caption = isObject(node.caption) ? node.caption : undefined;
    const stats = statsFor(node);
    const item: ContentV2 = {
      ref,
      type: mediaType(node),
      url: canonicalPostUrl(code),
      ...(asString(caption?.text) === undefined ? {} : { text: asString(caption?.text)! }),
      ...(asString(user?.username) === undefined ? {} : { author: asString(user?.username)! }),
      ...(asString(node.display_uri) === undefined ? {} : { coverUrl: asString(node.display_uri)! }),
      ...(stats === undefined ? {} : { stats }),
      raw: sanitizeNative(node),
    };
    positions.push({ kind: 'content', item });
  }
  const pageInfo = isObject(connection.page_info) ? connection.page_info : undefined;
  const hasNext = pageInfo?.has_next_page;
  const after = asString(pageInfo?.end_cursor);
  if (after !== undefined && sanitizeNative(after) !== after) throw new AppError('parse_failed', 'Instagram 续取材料需要移除已知敏感字段，拒绝保存不安全或已改变的原生游标');
  const hasMore = hasNext === false ? false : hasNext === true && after !== undefined ? true : null;
  return {
    positions,
    hasMore,
    ...(hasMore === true && after !== undefined ? { nextCursor: { v: 1 as const, kind: 'topic' as const, topic, after } } : {}),
    raw: sanitizeNative(connection),
    collectedAt: capture.collectedAt,
    pageUrl: capture.finalUrl,
    sourceKind: stateKind,
    ...(requestName === undefined ? {} : { requestName }),
  };
}

export interface CommentBatchState {
  comments: CommentV2[];
  hasMore: boolean | null;
  nextCursor?: { v: 1; kind: 'comments'; code: string; mediaPk: string; after: string };
  raw: unknown;
  collectedAt: string;
  pageUrl: string;
  sourceKind: 'page_state' | 'xhr';
}

/** Map a root or child comments connection; parent replies keep their direct parent ref. */
export function mapCommentsBatch(connection: JsonObject, root: ContentRef, mediaPk: string, capture: InstagramCapture, stateKind: 'page_state' | 'xhr'): CommentBatchState {
  if (!Array.isArray(connection.edges)) throw new AppError('parse_failed', 'Instagram 评论连接缺少 edges 数组，不能确认空列表');
  if (connection.edges.length === 0 && !isObject(connection.page_info)) throw new AppError('parse_failed', 'Instagram 空评论连接缺少同批分页事实');
  const comments: CommentV2[] = [];
  for (const edge of connection.edges) {
    if (!isObject(edge) || !isObject(edge.node)) throw new AppError('parse_failed', 'Instagram 评论节点结构无法识别，未静默丢弃');
    const node = sanitizeNative(edge.node) as JsonObject;
    const id = asString(node.pk) ?? asString(node.id);
    if (!id) throw new AppError('parse_failed', 'Instagram 评论节点缺少原生身份，未静默丢弃');
    const user = isObject(node.user) ? node.user : undefined;
    const parentId = asString(node.parent_comment_id);
    comments.push({
      ref: {
        platform: 'instagram',
        id,
        content: root,
        ...(parentId === undefined ? {} : { parent: { platform: 'instagram', id: parentId, content: root } }),
      },
      ...(asString(node.text) === undefined ? {} : { text: asString(node.text)! }),
      ...(asString(user?.username) === undefined ? {} : { author: asString(user?.username)! }),
      ...(isoFromUnix(node.created_at) === undefined ? {} : { publishedAt: isoFromUnix(node.created_at)! }),
      raw: sanitizeNative(node),
    });
  }
  const pageInfo = isObject(connection.page_info) ? connection.page_info : undefined;
  const hasNext = pageInfo?.has_next_page;
  const after = asString(pageInfo?.end_cursor);
  if (after !== undefined && sanitizeNative(after) !== after) throw new AppError('parse_failed', 'Instagram 续取材料需要移除已知敏感字段，拒绝保存不安全或已改变的原生游标');
  const hasMore = hasNext === false ? false : hasNext === true && after !== undefined ? true : null;
  return {
    comments,
    hasMore,
    ...(hasMore === true && after !== undefined ? { nextCursor: { v: 1 as const, kind: 'comments' as const, code: root.id, mediaPk, after } } : {}),
    raw: sanitizeNative(connection),
    collectedAt: capture.collectedAt,
    pageUrl: capture.finalUrl,
    sourceKind: stateKind,
  };
}
