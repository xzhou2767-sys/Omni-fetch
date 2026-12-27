import type { CommentRef, CommentV2, ContentRef, ContentV2, PositionV2 } from '../../core/contract-v2.js';
import { parseXTweet, type XContentLimitation } from './content.js';
type R = Record<string, unknown>;
const rec = (v: unknown): R => v !== null && typeof v === 'object' && !Array.isArray(v) ? v as R : {};
const str = (v: unknown): string | undefined => typeof v === 'string' && /^\d+$/.test(v) ? v : undefined;
export interface XTimelineError { kind: 'error'; error: { code: 'parse_failed' | 'invalid_argument' | 'not_found'; message: string }; batch?: XTimelineBatch }
const fail = (message: string, batch?: XTimelineBatch, code: XTimelineError['error']['code'] = 'parse_failed'): XTimelineError => ({ kind: 'error', error: { code, message }, ...(batch ? { batch } : {}) });
export interface XTweetNode { id: string; raw: unknown; path: string; entryId?: string; modulePath?: string; content: ContentV2 }
export interface XPositionDescriptor { path: string; entryId?: string; modulePath?: string; raw: unknown; role: 'tweet' | 'other' | 'cursor' }
export interface XTimelineBatch { kind: 'success'; positions: PositionV2[]; tweetNodes: XTweetNode[]; descriptors: XPositionDescriptor[]; cursors: XPositionDescriptor[]; limitations: XContentLimitation[]; instructions: unknown[]; raw: unknown }
/** Only observed timeline slots are visited. Quotes and embedded reposts are never candidates. */
export function extractXTimeline(json: unknown, kind: 'search' | 'home' | 'detail' | 'comments'): XTimelineBatch | XTimelineError {
  const data = rec(rec(json).data);
  const value = kind === 'search' ? rec(rec(rec(data.search_by_raw_query).search_timeline).timeline).instructions : kind === 'home' ? rec(data.home).home_timeline_urt : rec(data.threaded_conversation_with_injections_v2).instructions;
  const instructions = kind === 'home' ? rec(value).instructions : value;
  if (!Array.isArray(instructions)) return fail('Expected native timeline instructions are missing');
  const batch: XTimelineBatch = { kind: 'success', positions: [], tweetNodes: [], descriptors: [], cursors: [], limitations: [], instructions, raw: json };
  function slot(raw: unknown, path: string, entryId?: string, modulePath?: string): void {
    const content = rec(raw);
    const descriptor = { path, ...(entryId ? { entryId } : {}), ...(modulePath ? { modulePath } : {}), raw };
    if ((content.entryType === 'TimelineTimelineCursor' || content.itemType === 'TimelineTimelineCursor') && typeof content.cursorType === 'string' && typeof content.value === 'string') {
      const d: XPositionDescriptor = { ...descriptor, role: 'cursor' }; batch.cursors.push(d); batch.descriptors.push(d); return;
    }
    if (Array.isArray(content.items)) {
      // The complete module boundary and unknown metadata remain in raw and descriptors.
      batch.descriptors.push({ ...descriptor, role: 'other' });
      if (content.items.length === 0) batch.positions.push({ kind: 'other', raw });
      content.items.forEach((child, i) => { const c = rec(child), item = rec(c.item); slot(item.itemContent ?? c, path + '.items[' + i + '].item.itemContent', typeof c.entryId === 'string' ? c.entryId : entryId, path); });
      return;
    }
    const item = content.itemContent === undefined ? content : rec(content.itemContent);
    const result = rec(item.tweet_results).result;
    const parsed = parseXTweet(result);
    if (result !== undefined) batch.limitations.push(...parsed.limitations.map(l => ({ ...l, path: path + ':' + l.path })));
    // Promoted slots are preserved, not misrepresented as organic content.
    if (parsed.kind === 'content' && !parsed.limitations.some(l => l.code === 'repost_mapping_unverified') && item.promotedMetadata === undefined && content.promotedMetadata === undefined) {
      batch.positions.push({ kind: 'content', item: parsed.content });
      batch.tweetNodes.push({ id: parsed.content.ref.id, raw: result, path, ...(entryId ? { entryId } : {}), ...(modulePath ? { modulePath } : {}), content: parsed.content });
      batch.descriptors.push({ ...descriptor, role: 'tweet' });
    } else { batch.positions.push({ kind: 'other', raw }); batch.descriptors.push({ ...descriptor, role: 'other' }); batch.limitations.push({ code: 'unmapped_timeline_position', path }); }
  }
  instructions.forEach((instruction, i) => {
    const ins = rec(instruction), base = 'instructions[' + i + ']';
    if (Array.isArray(ins.entries)) ins.entries.forEach((e, n) => { const entry = rec(e); slot(entry.content ?? e, base + '.entries[' + n + '].content', typeof entry.entryId === 'string' ? entry.entryId : undefined); });
    else if (ins.entry !== undefined) { const entry = rec(ins.entry); slot(entry.content ?? ins.entry, base + '.entry.content', typeof entry.entryId === 'string' ? entry.entryId : undefined); }
    else if (Array.isArray(ins.moduleItems)) ins.moduleItems.forEach((e, n) => { const entry = rec(e); slot(rec(entry.item).itemContent ?? e, base + '.moduleItems[' + n + '].item.itemContent', typeof entry.entryId === 'string' ? entry.entryId : undefined, base); });
    else if (ins.type !== 'TimelineClearCache' && ins.type !== 'TimelineTerminateTimeline') { batch.positions.push({ kind: 'other', raw: instruction }); batch.limitations.push({ code: 'unknown_instruction', path: base }); }
  });
  return batch;
}
export function selectXDetail(batch: XTimelineBatch, ref: ContentRef): { kind: 'success'; item: ContentV2; batch: XTimelineBatch } | XTimelineError {
  if (ref.platform !== 'x' || !str(ref.id)) return fail('Expected X reference', batch, 'invalid_argument');
  const matches = batch.tweetNodes.filter(n => n.id === ref.id);
  if (!matches.length) return fail('Target is not an identifiable top-level or module Tweet; absence is not deletion evidence', batch);
  if (batch.limitations.some(l => l.code === 'conflicting_ids') || matches.some(n => JSON.stringify(n.raw) !== JSON.stringify(matches[0]!.raw))) return fail('Conflicting target identities or representations', batch);
  return { kind: 'success', item: matches[0]!.content, batch };
}
export interface XCommentContext { node: XTweetNode; role: 'root' | 'parent' | 'comment' | 'context' | 'unknown'; replyTo?: string; conversationId?: string }
export interface XCommentsBatch { kind: 'success'; comments: CommentV2[]; context: XCommentContext[]; batch: XTimelineBatch; limitations: XContentLimitation[] }
/** Trusted service evidence may authorize an empty native batch, never a total-zero or end claim. */
export interface XCommentsOptions { allowEmptyBatch?: boolean }
/** Relationship proof is independent of module/display order. No zero-reply or end inference. */
export function extractXComments(batch: XTimelineBatch, root: ContentRef, parent?: CommentRef, options?: XCommentsOptions): XCommentsBatch | XTimelineError {
  if (root.platform !== 'x' || !str(root.id) || (parent && (parent.platform !== 'x' || !str(parent.id) || parent.content.platform !== 'x' || parent.content.id !== root.id || parent.id === root.id))) return fail('Invalid root/parent reference', batch, 'invalid_argument');
  const facts = batch.tweetNodes.map(node => { const outer = rec(node.raw), tweet = outer.__typename === 'TweetWithVisibilityResults' ? rec(outer.tweet) : outer, legacy = rec(tweet.legacy); return { node, replyTo: str(legacy.in_reply_to_status_id_str), conversationId: str(legacy.conversation_id_str) }; });
  const byId = new Map<string, typeof facts[number]>();
  for (const f of facts) { const old = byId.get(f.node.id); if (old && (old.replyTo !== f.replyTo || old.conversationId !== f.conversationId)) return fail('Conflicting relationship facts', batch); byId.set(f.node.id, f); }
  if (batch.limitations.some(l => l.code === 'conflicting_ids')) return fail('Conflicting native identity', batch);
  const rootFact = byId.get(root.id);
  const globalRoot = rootFact !== undefined && !rootFact.replyTo && rootFact.conversationId === root.id;
  function reaches(id: string, target: string): boolean { const seen = new Set<string>(); while (!seen.has(id)) { if (id === target) return true; seen.add(id); const next = byId.get(id)?.replyTo; if (!next) return false; id = next; } return false; }
  if (parent?.parent !== undefined) {
    const fact = byId.get(parent.id);
    if (fact && fact.replyTo !== undefined && fact.replyTo !== parent.parent.id) return fail('Caller parent chain conflicts with the observed native parent', batch, 'invalid_argument');
  }
  if (parent) { const f = byId.get(parent.id); if (!f) return fail('Native parent was not observed', batch);
    if (!reaches(parent.id, root.id) && !(globalRoot && f.conversationId === root.id)) {
      const other = f.conversationId && byId.get(f.conversationId);
      if (other && other.node.id !== root.id && !other.replyTo && other.conversationId === other.node.id) return fail('Native parent belongs to another observed root', batch, 'invalid_argument');
      return fail('Native parent relationship to root is unproven', batch);
    }
  }
  const refs = new Map<string, CommentRef>();
  function reference(id: string, seen = new Set<string>()): CommentRef | undefined { if (refs.has(id)) return refs.get(id); if (seen.has(id) || id === root.id) return undefined; seen.add(id); const f = byId.get(id); if (!f?.replyTo) return undefined;
    const ancestor = f.replyTo === root.id ? undefined : reference(f.replyTo, seen);
    if (f.replyTo !== root.id && !ancestor) return undefined;
    const ref: CommentRef = { platform: 'x', id, content: root, ...(ancestor ? { parent: ancestor } : {}) }; refs.set(id, ref); return ref;
  }
  // A native-incomplete parent chain cannot promote a caller's ancestor claim into platform fact.
  let callerAncestorUnverified = false;
  if (parent && !reference(parent.id)) {
    refs.set(parent.id, { platform: 'x', id: parent.id, content: root });
    callerAncestorUnverified = parent.parent !== undefined;
  }
  const comments: CommentV2[] = [], context: XCommentContext[] = []; let unknown = false;
  for (const f of facts) {
    let role: XCommentContext['role'] = f.node.id === root.id ? 'root' : f.node.id === parent?.id ? 'parent' : 'context';
    if (role === 'context') {
      const ref = reference(f.node.id);
      if (ref && (!parent || reaches(f.node.id, parent.id))) { const c = f.node.content; comments.push({ ref, ...(c.text !== undefined ? { text: c.text } : {}), ...(c.author !== undefined ? { author: c.author } : {}), ...(c.publishedAt !== undefined ? { publishedAt: c.publishedAt } : {}), ...(c.attachments !== undefined ? { attachments: c.attachments } : {}), raw: f.node.raw }); role = 'comment'; }
      else if (!ref) {
        const knownGlobalRoot = !f.replyTo && f.conversationId === f.node.id;
        const knownAncestor = reaches(root.id, f.node.id);
        const otherRoot = f.conversationId ? byId.get(f.conversationId) : undefined;
        const knownOtherConversation = otherRoot && otherRoot.node.id !== root.id && !otherRoot.replyTo && otherRoot.conversationId === otherRoot.node.id;
        if (!knownGlobalRoot && !knownAncestor && !knownOtherConversation) { role = 'unknown'; unknown = true; }
      }
    }
    // Optional derived facts must be absent, not explicit undefined: F03 snapshots are lossless JSON.
    context.push({ node: f.node, role, ...(f.replyTo !== undefined ? { replyTo: f.replyTo } : {}), ...(f.conversationId !== undefined ? { conversationId: f.conversationId } : {}) });
  }
  if (!comments.length) {
    // The caller owns pagination evidence. A flag cannot repair unknown identities or relationships.
    const unresolvedIdentity = batch.limitations.some(l => l.code === 'identity_unresolved');
    if (unknown || unresolvedIdentity || options?.allowEmptyBatch !== true) return fail(unknown || unresolvedIdentity ? 'Unresolved reply identity or ownership; cannot claim an empty batch' : 'No proven replies in this batch; no native zero-reply evidence', batch);
  }
  return { kind: 'success', comments, context, batch, limitations: [...batch.limitations, ...(unknown ? [{ code: 'unresolved_comment_context', path: 'tweetNodes' }] : []), ...(callerAncestorUnverified ? [{ code: 'caller_parent_chain_unverified', path: 'parent' }] : [])] };
}
