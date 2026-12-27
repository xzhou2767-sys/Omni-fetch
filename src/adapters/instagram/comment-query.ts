import type { Page } from 'playwright';
import { createHash } from 'node:crypto';
import { AppError } from '../../core/errors.js';

type ObjectValue = Record<string, unknown>;
function object(value: unknown): value is ObjectValue { return !!value && typeof value === 'object' && !Array.isArray(value); }
export function canonicalCommentId(value: unknown): string | undefined { return normalizeCommentId(value); }
function normalizeCommentId(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value || value.length > 256) return undefined;
  const result = value.startsWith('POLARIS_') ? value.slice('POLARIS_'.length) : value;
  return result.trim() && !/\s/.test(result) ? result : undefined;
}

/** IDs usable for a same-post root-parent proof. A node explicitly carrying a
 * parent is not promoted to a root just because it appeared in the connection. */
export function provenRootCommentIds(connection: unknown): string[] {
  if (!object(connection) || !Array.isArray(connection.edges)) throw new AppError('parse_failed', 'Instagram 根评论连接不可核验');
  const ids: string[] = [];
  const relationships = new Map<string, boolean>();
  for (const edge of connection.edges) {
    if (!object(edge) || !object(edge.node)) continue;
    const parent = edge.node.parent_comment_id;
    const id = edge.node.pk ?? edge.node.id;
    if (typeof id !== 'string' || !id) continue;
    const canonical = normalizeCommentId(id);
    if (!canonical) throw new AppError('parse_failed', 'Instagram 根评论原生身份无效');
    const identities = [edge.node.pk, edge.node.id].filter(value => value !== undefined && value !== null);
    if (identities.some(value => !normalizeCommentId(value) || normalizeCommentId(value) !== canonical)) throw new AppError('parse_failed', 'Instagram 根评论原生身份互相矛盾');
    const isRoot = parent === undefined || parent === null || parent === '';
    if (relationships.has(canonical) && relationships.get(canonical) !== isRoot) throw new AppError('parse_failed', 'Instagram 同一评论的父关系互相矛盾');
    relationships.set(canonical, isRoot);
    if (isRoot) ids.push(id);
  }
  return ids;
}

/** A reply proof uses the observed child connection and every returned edge
 * must explicitly belong to the chosen parent; ambiguity fails closed. */
export function verifiedParentReplyConnection(payload: unknown, parentId: string): { connection: ObjectValue; nodes: ObjectValue[]; identityBasis: 'response-root' | 'request-context' } {
  const data = object(payload) && object(payload.data) ? payload.data : undefined;
  const root = data && object(data.fetch__XIGComment) ? data.fetch__XIGComment : undefined;
  if (!root || !normalizeCommentId(parentId)) throw new AppError('parse_failed', 'Instagram 回复响应缺少目标父评论根');
  const rootIds = [root.pk, root.id].filter(value => value !== undefined && value !== null);
  if (rootIds.some(value => !normalizeCommentId(value) || normalizeCommentId(value) !== normalizeCommentId(parentId))) {
    throw new AppError('parse_failed', 'Instagram 回复响应父节点身份与请求不一致');
  }
  const connection = root.child_comments_connection;
  if (!object(connection) || !Array.isArray(connection.edges) || !object(connection.page_info)) {
    throw new AppError('parse_failed', 'Instagram 回复响应缺少已验证的子评论连接');
  }
  const nodes: ObjectValue[] = [];
  for (const edge of connection.edges as unknown[]) {
    if (!object(edge) || !object(edge.node) || edge.node.parent_comment_id !== parentId) {
      throw new AppError('parse_failed', 'Instagram 回复未能证明属于指定父评论');
    }
    const id = edge.node.pk ?? edge.node.id;
    if (!normalizeCommentId(id)) throw new AppError('parse_failed', 'Instagram 回复缺少可引用的原生身份');
    const replyIds = [edge.node.pk, edge.node.id].filter(value => value !== undefined && value !== null);
    if (replyIds.some(value => !normalizeCommentId(value) || normalizeCommentId(value) !== normalizeCommentId(id) || normalizeCommentId(value) === normalizeCommentId(parentId))) {
      throw new AppError('parse_failed', 'Instagram 回复原生身份无效或与父评论相同');
    }
    nodes.push(edge.node);
  }
  return { connection, nodes, identityBasis: rootIds.length ? 'response-root' : 'request-context' };
}

/** Pins the complete observed operation, including variable defaults and selections.
 * Any platform change needs a fresh bounded review before it may dispatch. */
const OBSERVED_COMMENT_SHAPES: Readonly<Record<string, string>> = Object.freeze({
  // 2026-11-13 definition refresh: the client added a liked-by-author badge
  // provider and a conditional owner avatar/badge field inside the media root.
  PolarisPostChildCommentsQuery: '272698add5cbd5ca480b9b7443f266c7b8cbc909b607f4ec73ccbe151f077503',
  PolarisPostCommentsPaginationQuery: '53af510549503fc16416c9799b811757d61fb31df08005f363ebd9faa395e30d',
});
/** Read-only diagnostic view of the production pins; never accepted as a caller input. */
export const instagramCommentQueryPins: Readonly<Record<string, string>> = OBSERVED_COMMENT_SHAPES;
export type CommentQueryVerifier = (page: Pick<Page, 'evaluate'>, name: string, postData: string) => Promise<void>;

async function verifyCommentQueryDefinition(page: Pick<Page, 'evaluate'>, name: string, postData: string, pins: Readonly<Record<string, string>>): Promise<void> {
  const expected = name === 'PolarisPostCommentsPaginationQuery'
    ? { root: 'xig_polaris_media', rootAlias: 'comments_media', connection: 'comments_info_connection', connectionAlias: 'comments_connection', identity: 'media_id' }
    : name === 'PolarisPostChildCommentsQuery'
      ? { root: 'fetch__XIGComment', rootAlias: null, connection: 'child_comments_connection', connectionAlias: null, identity: 'parent_comment_id' }
      : undefined;
  const params = new URLSearchParams(postData);
  const docs = params.getAll('doc_id');
  const names = params.getAll('fb_api_req_friendly_name');
  if (!expected || docs.length !== 1 || !docs[0]?.trim() || docs[0].length > 256 || names.length !== 1 || names[0] !== name) {
    throw new AppError('unsupported', 'Instagram 评论查询缺少可核对的客户端定义');
  }
  let verified: string | { structure: string } = 'unavailable';
  try {
    verified = await page.evaluate(({ name, doc, root, rootAlias, connection, connectionAlias, identity }) => {
      let query: any;
      try { query = (globalThis as any).require?.(name + '.graphql'); } catch { return 'module'; }
      query = query?.default ?? query;
      if (query?.params?.id !== doc || query.params.name !== name || query.params.operationKind !== 'query') return 'parameters';
      const operation = query.operation;
      if (!Array.isArray(operation?.argumentDefinitions) ||
          !(identity === 'media_id' ? [identity, 'after', 'first', 'sort_order'] : [identity, 'after', 'before', 'first', 'last']).every(required => operation.argumentDefinitions.some((arg: any) => arg?.name === required))) return 'definitions';
      const wrappers = new Set(['Operation', 'InlineFragment', 'Condition', 'Defer', 'Stream', 'ClientExtension', 'ActorChange', 'RequiredField', 'CatchField']);
      // Finding one safe path is insufficient: the persisted operation dispatches
      // every top-level field. Refuse any parallel or unrecognized root field.
      const top = [operation], topSeen = new Set<object>(), roots: any[] = [];
      let topCount = 0;
      while (top.length && topCount++ < 5000) {
        const item: any = top.pop();
        if (!item || typeof item !== 'object' || topSeen.has(item)) return 'top-structure';
        topSeen.add(item);
        if (item.kind === 'LinkedField') {
          const identityBound = Array.isArray(item.args) && item.args.length === 1 && item.args.some((arg: any) => arg?.name === 'id' && arg.kind === 'Variable' && arg.variableName === identity);
          if (item.name !== root || (item.alias ?? null) !== rootAlias || !identityBound) return 'top-field';
          roots.push(item);
          continue;
        }
        if (item !== operation && !wrappers.has(item.kind)) return 'top-wrapper';
        if (Array.isArray(item.selections)) for (const child of item.selections) top.push(child);
        if (item.field && typeof item.field === 'object') top.push(item.field);
      }
      if (top.length || roots.length !== 1 || !Array.isArray(roots[0].selections)) return 'top-count';
      const pending = [...roots[0].selections], seen = new Set<object>();
      // Conditional media detail fields are pinned by the exact operation digest.
      // They may only add known read-only media fields, never another connection.
      const conditional = new Set<object>();
      let count = 0, connections = 0;
      while (pending.length && count++ < 5000) {
        const item: any = pending.pop();
        if (!item || typeof item !== 'object' || seen.has(item)) return 'root-structure';
        seen.add(item);
        const conditionalField = conditional.has(item);
        if (item.kind === 'ScalarField') {
          const allowedScalars = conditionalField ? ['id', '__id', '__typename', 'liked_by_media_owner_badge_enabled'] : ['id', '__id', '__typename'];
          if (!allowedScalars.includes(item.name) || item.alias != null || item.args?.length) return 'root-scalar';
          continue;
        }
        if (item.kind === 'LinkedField') {
          if (conditionalField && item.name === 'user' && item.alias == null && !item.args?.length) {
            if (!Array.isArray(item.selections) || item.selections.some((value: any) => value?.kind !== 'ScalarField' ||
                !['id', 'profile_pic_url', '__typename'].includes(value?.name) || value?.alias != null || value?.args?.length)) return 'root-field';
            continue;
          }
          if (item.name !== connection || (item.alias ?? null) !== connectionAlias || !Array.isArray(item.args)) return 'root-field';
          connections++;
          const allowed = identity === 'media_id' ? ['after', 'first', 'input'] : ['after', 'before', 'first', 'last'];
          if (item.args.length !== allowed.length || new Set(item.args.map((arg: any) => arg?.name)).size !== allowed.length || item.args.some((arg: any) => !allowed.includes(arg?.name))) return 'connection-args';
          for (const key of allowed.filter(key => key !== 'input')) {
            const arg = item.args.find((value: any) => value.name === key);
            if (arg?.kind !== 'Variable' || arg.variableName !== key) return 'connection-binding';
          }
          if (identity === 'media_id') {
            const input = item.args.find((value: any) => value.name === 'input');
            if (input?.kind !== 'ObjectValue' || !Array.isArray(input.fields) || input.fields.length !== 1 ||
                input.fields[0]?.name !== 'sort_order' || input.fields[0]?.kind !== 'Variable' || input.fields[0]?.variableName !== 'sort_order') return 'connection-input';
          }
          continue;
        }
        if (item.kind === 'LinkedHandle') {
          if (item.name !== connection || item.handle !== 'connection' || (item.alias ?? null) !== connectionAlias) return 'root-handle';
          continue;
        }
        if (!wrappers.has(item.kind)) return 'root-wrapper';
        if (Array.isArray(item.selections)) for (const child of item.selections) { conditional.add(child); pending.push(child); }
        if (item.field && typeof item.field === 'object') { conditional.add(item.field); pending.push(item.field); }
      }
      if (pending.length || connections !== 1) return 'connection-count';
      const todo = [operation], nodes = new Set<object>(); let visits = 0, characters = 0;
      while (todo.length) {
        const value: any = todo.pop();
        if (typeof value === 'string') { characters += value.length; if (characters > 2 * 1024 * 1024) return 'shape-budget'; continue; }
        if (!value || typeof value !== 'object') continue;
        if (nodes.has(value)) continue; // Relay may share immutable subtrees.
        nodes.add(value); if (++visits > 20000) return 'shape-budget';
        for (const [key, child] of Object.entries(value)) { characters += key.length; todo.push(child); }
      }
      const structure = JSON.stringify(operation);
      return typeof structure === 'string' && structure.length <= 2 * 1024 * 1024 ? { structure } : 'shape-budget';
    }, { name, doc: docs[0], ...expected });
  } catch { /* An unavailable definition is not proof of a read-only request. */ }
  if (typeof verified === 'object' && verified && typeof verified.structure === 'string' &&
      createHash('sha256').update(verified.structure).digest('hex') === pins[name]) return;
  const stage = typeof verified === 'string' && /^[a-z-]+$/.test(verified) ? verified : 'shape';
  throw new AppError('unsupported', 'Instagram 当前页面评论查询定义不匹配，未发送请求', { hint: 'instagram.comment-definition.stage=' + stage });
}

export const assertCommentQueryDefinition: CommentQueryVerifier = (page, name, postData) => verifyCommentQueryDefinition(page, name, postData, OBSERVED_COMMENT_SHAPES);
/** Offline code-only seam. Production browser construction never accepts external pins. */
export function commentQueryVerifierForTests(pins: Readonly<Record<string, string>>): CommentQueryVerifier {
  const frozen = Object.freeze({ ...pins });
  return (page, name, postData) => verifyCommentQueryDefinition(page, name, postData, frozen);
}
