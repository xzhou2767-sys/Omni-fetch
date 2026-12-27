import type { Page } from 'playwright';
import { createHash } from 'node:crypto';
import { AppError } from '../../core/errors.js';

/**
 * The public keyword read is allowed to replay only the exact persisted query
 * that was observed and reviewed.
 *
 * 2026-11-22 refresh (doc_id=30002314729354907, 11696 bytes = 2026-11-11's
 * 11610 bytes + 86 bytes for benign `ScalarField: rank_token` on
 * `XDTTopSerpMediaGridUnit`; 82 selection field paths + 1 pagination
 * `LinkedHandle` + 13 existing `RelayResolver: client__srcSet` fragment image
 * candidate fields): still has exactly two root fields (`xdt_viewer` with
 * `user { hide_like_and_view_counts, id }` and `xdt_fbsearch__top_serp_graphql`
 * with `after`, `first`, `request_data` and `page_info`/`edges`), the same 5
 * LocalArguments, and zero comment/reply/message/history fields. The complete
 * canonical structure stays pinned so any future platform change fails closed
 * here and needs a fresh bounded review.
 *
 * Digest source: .tmp/f07f-def-refresh-20261122/keyword-def.json
 * (previous 2026-11-11 pin was `343eb5202d9241c6e660dc65274f1721f4020786d790cdbe795987554544b119`).
 */
const OBSERVED_KEYWORD_SHAPES: Readonly<Record<string, string>> = Object.freeze({
  PolarisKeywordSearchExplorePageRelayQuery: '9e3eb59f9dade6a217de66947c61530b54f9ab9f69cf773723995db77adbd766',
});

const WRAPPERS = ['Operation', 'InlineFragment', 'Condition', 'Defer', 'Stream', 'ClientExtension', 'ActorChange', 'RequiredField', 'CatchField'];

/**
 * Deterministic JSON of a Relay operation. It mirrors the projection used when
 * the digest was observed: plain JSON only, insertion key order, bounded size.
 * An operation with accessors, symbols, cycles or non-JSON values is refused
 * instead of being stringified differently on another run.
 */
export function canonicalRelayOperation(value: unknown): string {
  const pieces: string[] = [];
  let characters = 0, count = 0;
  const add = (text: string): void => {
    characters += text.length;
    if (characters > 1024 * 1024) throw new Error('budget');
    pieces.push(text);
  };
  const encode = (item: unknown, depth: number): void => {
    if (depth > 128 || ++count > 50000) throw new Error('budget');
    if (item === null || typeof item === 'boolean' || typeof item === 'string') {
      if (typeof item === 'string' && (item.length > 65536 || characters + item.length * 6 + 2 > 1024 * 1024)) throw new Error('budget');
      add(JSON.stringify(item));
      return;
    }
    if (typeof item === 'number' && Number.isFinite(item) && !Object.is(item, -0)) {
      add(JSON.stringify(item));
      return;
    }
    if (!item || typeof item !== 'object' || Object.getOwnPropertySymbols(item).length || 'toJSON' in item) throw new Error('structure');
    const array = Array.isArray(item);
    const prototype = Object.getPrototypeOf(item);
    if (array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null) throw new Error('prototype');
    const descriptors = Object.getOwnPropertyDescriptors(item) as Record<string, PropertyDescriptor>;
    const keys = Object.keys(descriptors).filter(key => !(array && key === 'length'));
    if (keys.length > 4096) throw new Error('width');
    if (array) {
      const length = descriptors.length?.value;
      if (!Number.isSafeInteger(length) || (length as number) > 4096 || keys.length !== length) throw new Error('width');
    }
    add(array ? '[' : '{');
    keys.forEach((key, index) => {
      const descriptor = descriptors[key]!;
      if (!descriptor.enumerable || !('value' in descriptor) || key === 'toJSON' || (array && key !== String(index))) throw new Error('property');
      if (index) add(',');
      if (!array) {
        if (key.length > 1024 || characters + key.length * 6 + 3 > 1024 * 1024) throw new Error('budget');
        add(JSON.stringify(key));
        add(':');
      }
      encode(descriptor.value, depth + 1);
    });
    add(array ? ']' : '}');
  };
  encode(value, 0);
  return pieces.join('');
}

export type KeywordQueryVerifier = (page: Pick<Page, 'evaluate'>, name: string, postData: string) => Promise<void>;

async function verifyKeywordQueryDefinition(page: Pick<Page, 'evaluate'>, name: string, postData: string, pins: Readonly<Record<string, string>>): Promise<void> {
  const params = new URLSearchParams(postData);
  const docs = params.getAll('doc_id');
  const names = params.getAll('fb_api_req_friendly_name');
  if (!pins[name] || docs.length !== 1 || !docs[0]?.trim() || docs[0].length > 256 || names.length !== 1 || names[0] !== name) {
    throw new AppError('unsupported', 'Instagram 关键词查询缺少可核对的客户端定义');
  }
  let verified: string | { structure: string } = 'unavailable';
  try {
    verified = await page.evaluate(async ({ name, doc }) => {
      const isObject = (value: any): boolean => !!value && typeof value === 'object' && !Array.isArray(value);
      const wrappers = new Set(['Operation', 'InlineFragment', 'Condition', 'Defer', 'Stream', 'ClientExtension', 'ActorChange', 'RequiredField', 'CatchField']);
      let query: any;
      try { query = (globalThis as any).require?.(name + '.graphql'); } catch { return 'module'; }
      query = query?.default ?? query;
      if (query?.params?.id !== doc || query.params.name !== name || query.params.operationKind !== 'query' || !query.operation) return 'parameters';
      const operation = query.operation;

      // 1. Root selections: exactly the SERP connection and the viewer identity.
      //    Relay also emits a pagination handle at the same level as its field.
      const roots: any[] = [], top: any[] = [operation], topSeen = new Set<object>();
      let topCount = 0, handles = 0;
      while (top.length && topCount++ < 5000) {
        const item: any = top.pop();
        if (!isObject(item) || topSeen.has(item)) return 'top-structure';
        topSeen.add(item);
        if (item.kind === 'LinkedField') { roots.push(item); continue; }
        if (item.kind === 'LinkedHandle') {
          if (item.name !== 'xdt_fbsearch__top_serp_graphql' || item.handle !== 'connection' || (item.alias ?? null) !== null) return 'top-handle';
          if (++handles > 1) return 'top-handle-count';
          continue;
        }
        if (item.kind === 'ScalarField') return 'top-scalar';
        if (item !== operation && !wrappers.has(item.kind)) return 'top-wrapper';
        if (Array.isArray(item.selections)) for (const child of item.selections) top.push(child);
        if (isObject(item.field)) top.push(item.field);
      }
      const serp = roots.filter(item => item.name === 'xdt_fbsearch__top_serp_graphql');
      const viewer = roots.filter(item => item.name === 'xdt_viewer');
      if (top.length || roots.length !== 2 || serp.length !== 1 || viewer.length !== 1) return 'top-count';
      if ((serp[0].alias ?? null) !== null || (viewer[0].alias ?? null) !== null) return 'top-alias';

      // 2. SERP arguments: after/first variables plus the single input object that
      //    binds query/search_session_id/serp_session_id and two boolean literals.
      const args = Array.isArray(serp[0].args) ? serp[0].args : [];
      if (args.length !== 3 || new Set(args.map((arg: any) => arg?.name)).size !== 3) return 'serp-args';
      if (!args.some((arg: any) => arg?.name === 'after' && arg.kind === 'Variable' && arg.variableName === 'after')) return 'serp-after';
      if (!args.some((arg: any) => arg?.name === 'first' && arg.kind === 'Variable' && arg.variableName === 'first')) return 'serp-first';
      const inputs = args.filter((arg: any) => arg?.kind === 'ObjectValue');
      if (inputs.length !== 1) return 'serp-input-count';
      const input = inputs[0];
      if (typeof input.name !== 'string' || !input.name || input.name.length > 256 || !Array.isArray(input.fields) || input.fields.length !== 5) return 'serp-input-shape';
      const literals = input.fields.filter((field: any) => field?.kind === 'Literal');
      const variables = input.fields.filter((field: any) => field?.kind === 'Variable');
      if (literals.length !== 2 || literals.some((field: any) => typeof field.value !== 'boolean') || variables.length !== 3) return 'serp-input-fields';
      for (const variable of ['query', 'search_session_id', 'serp_session_id']) {
        if (!variables.some((field: any) => field.variableName === variable && field.name === variable)) return 'serp-input-binding';
      }

      // 3. SERP selections: only page_info/edges (and a Relay pagination handle).
      const selections = Array.isArray(serp[0].selections) ? serp[0].selections : [];
      let connections = 0;
      for (const item of selections) {
        if (!isObject(item)) return 'serp-selection';
        if (item.kind === 'ScalarField') {
          if (!['id', '__id', '__typename'].includes(item.name) || item.alias != null || item.args?.length) return 'serp-scalar';
          continue;
        }
        if (item.kind === 'LinkedField') {
          if ((item.name === 'page_info' || item.name === 'edges') && item.alias == null && (!item.args || item.args.length === 0)) { connections++; continue; }
          return 'serp-field';
        }
        if (item.kind === 'LinkedHandle') {
          if (item.name !== 'xdt_fbsearch__top_serp_graphql' || item.handle !== 'connection' || (item.alias ?? null) !== null) return 'serp-handle';
          continue;
        }
        return 'serp-wrapper';
      }
      if (connections !== 2) return 'serp-connection';

      // 4. Viewer identity: viewer.user with an id and one extra scalar only.
      //    Any viewer arguments are pinned by the complete digest, not guessed here.
      const viewerSelections = Array.isArray(viewer[0].selections) ? viewer[0].selections : [];
      if (viewerSelections.length !== 1) return 'viewer-count';
      const user = viewerSelections[0];
      if (!isObject(user) || user.kind !== 'LinkedField' || user.name !== 'user' || (user.alias ?? null) !== null || user.args?.length) return 'viewer-user';
      const userSelections = Array.isArray(user.selections) ? user.selections : [];
      if (userSelections.length !== 2 || userSelections.some((item: any) => !isObject(item) || item.kind !== 'ScalarField' || item.alias != null || item.args?.length)) return 'viewer-scalars';
      if (!userSelections.some((item: any) => item.name === 'id')) return 'viewer-id';

      // 5. No comment/reply, message or history field may ride along, at any depth.
      const todo: any[] = [operation], seen = new Set<object>();
      let visits = 0, characters = 0, forbidden = 0;
      while (todo.length) {
        const item: any = todo.pop();
        if (!item || typeof item !== 'object') continue;
        if (seen.has(item)) continue;
        seen.add(item);
        if (++visits > 20000) return 'shape-budget';
        if (item.kind === 'LinkedField' && typeof item.name === 'string') {
          // Scalar counters such as comment_count are part of the reviewed media
          // shape; a nested comment/reply/message/history *connection* is not.
          if (/comment|reply/i.test(item.name) || /message|inbox|thread|chat/i.test(item.name) || /history|recent.*search/i.test(item.name)) forbidden++;
        }
        for (const [key, child] of Object.entries(item)) {
          characters += key.length;
          if (typeof child === 'string') { characters += child.length; if (characters > 2 * 1024 * 1024) return 'shape-budget'; }
          todo.push(child);
        }
      }
      if (forbidden) return 'forbidden-field';

      // 6. Canonical structure: the same bounded encoding the digest was taken
      //    over. Accessors/symbols/cycles/non-JSON values are refused.
      const pieces: string[] = [];
      let encoded = 0, nodes = 0;
      const add = (text: string): void => { encoded += text.length; if (encoded > 1024 * 1024) throw Error('budget'); pieces.push(text); };
      const encode = (value: any, depth: number): void => {
        if (depth > 128 || ++nodes > 50000) throw Error('budget');
        if (value === null || typeof value === 'boolean' || typeof value === 'string') {
          if (typeof value === 'string' && (value.length > 65536 || encoded + value.length * 6 + 2 > 1024 * 1024)) throw Error('budget');
          add(JSON.stringify(value)); return;
        }
        if (typeof value === 'number' && Number.isFinite(value) && !Object.is(value, -0)) { add(JSON.stringify(value)); return; }
        if (!value || typeof value !== 'object' || Object.getOwnPropertySymbols(value).length || 'toJSON' in value) throw Error('structure');
        const array = Array.isArray(value), prototype = Object.getPrototypeOf(value);
        if (array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null) throw Error('prototype');
        const descriptors = Object.getOwnPropertyDescriptors(value), keys = Object.keys(descriptors).filter(key => !(array && key === 'length'));
        if (keys.length > 4096) throw Error('width');
        if (array) { const length = descriptors.length?.value; if (!Number.isSafeInteger(length) || length > 4096 || keys.length !== length) throw Error('width'); }
        add(array ? '[' : '{');
        for (let index = 0; index < keys.length; index++) {
          const key = keys[index]!, descriptor = descriptors[key]!;
          if (!descriptor.enumerable || !('value' in descriptor) || key === 'toJSON' || (array && key !== String(index))) throw Error('property');
          if (index) add(',');
          if (!array) { if (key.length > 1024 || encoded + key.length * 6 + 3 > 1024 * 1024) throw Error('budget'); add(JSON.stringify(key)); add(':'); }
          encode(descriptor.value, depth + 1);
        }
        add(array ? ']' : '}');
      };
      let structure: string;
      try { encode(operation, 0); structure = pieces.join(''); } catch { return 'shape'; }
      if (structure.length > 2 * 1024 * 1024) return 'shape-budget';
      return { structure };
    }, { name, doc: docs[0] });
  } catch { /* An unavailable definition is not proof of a read-only request. */ }
  if (typeof verified === 'object' && verified && typeof verified.structure === 'string' &&
      createHash('sha256').update(verified.structure).digest('hex') === pins[name]) return;
  const stage = typeof verified === 'string' && /^[a-z-]+$/.test(verified) ? verified : 'shape';
  throw new AppError('unsupported', 'Instagram 当前页面关键词查询定义不匹配，未发送请求', { hint: 'instagram.keyword-definition.stage=' + stage });
}

export const assertKeywordQueryDefinition: KeywordQueryVerifier = (page, name, postData) => verifyKeywordQueryDefinition(page, name, postData, OBSERVED_KEYWORD_SHAPES);
/** Offline code-only seam. Production browser construction never accepts external pins. */
export function keywordQueryVerifierForTests(pins: Readonly<Record<string, string>>): KeywordQueryVerifier {
  const frozen = Object.freeze({ ...pins });
  return (page, name, postData) => verifyKeywordQueryDefinition(page, name, postData, frozen);
}
