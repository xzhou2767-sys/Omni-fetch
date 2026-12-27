import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { lstat, mkdir, readFile, rename, writeFile, unlink } from 'node:fs/promises';
import { AppError } from '../../core/errors.js';
import { createPageCursor, defaultCursorStore, loadPageCursor, pageScopeKey, savePageSnapshot, type CursorStore, type PageScope } from '../../core/cursor.js';
import { canonicalCommentId } from './comment-query.js';
import { currentAccount } from '../../core/account-context.js';

/** Task-local root identity evidence, with the same lifetime and generation scope
 * as ordinary F03 snapshots. No transport or authentication material is stored. */
export interface InstagramRootEvidence { code: string; mediaPk: string; rootIds: string[]; collectedAt: string }
function scopeFor(code: string, session: string): PageScope {
  return { platform: 'instagram', account: currentAccount(), session, operation: 'comments', surface: 'instagram/root-identity-proof', query: { code } };
}
function indexFile(scope: PageScope, store: CursorStore) { return path.join(store.dir, 'instagram-root-proofs', createHash('sha256').update(pageScopeKey(scope)).digest('hex') + '.json'); }
async function readIndex(file: string): Promise<string[]> {
  try {
    const info = await lstat(file);
    if (!info.isFile() || info.isSymbolicLink() || info.size > 8192) throw Error('invalid index');
    const value: unknown = JSON.parse(await readFile(file, 'utf8'));
    if (!Array.isArray(value) || value.length > 8 || value.some(token => typeof token !== 'string' || token.length > 512)) throw Error('invalid index');
    return value;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw new AppError('internal', 'Instagram 根评论证据索引无法核验');
  }
}
export async function saveInstagramRootEvidence(evidence: InstagramRootEvidence, session: string, store = defaultCursorStore): Promise<void> {
  if (!/^[A-Za-z0-9_-]{5,64}$/.test(evidence.code) || !evidence.mediaPk || evidence.mediaPk.length > 256 || evidence.rootIds.length > 1000 || evidence.rootIds.some(id => !canonicalCommentId(id))) throw new AppError('parse_failed', 'Instagram 根评论归属证据无效');
  const scope = scopeFor(evidence.code, session), file = indexFile(scope, store);
  const previous = await readIndex(file);
  const handle = await savePageSnapshot({ version: 2, scope, expiresAt: Date.now() + store.ttlMs, page: {
    positions: evidence.rootIds.map(id => ({ id })), hasMore: false,
    metadata: { code: evidence.code, mediaPk: evidence.mediaPk, collectedAt: evidence.collectedAt },
  } }, store);
  await mkdir(path.dirname(file), { recursive: true });
  const temp = file + '.' + randomBytes(8).toString('hex') + '.tmp';
  try { await writeFile(temp, JSON.stringify([createPageCursor(handle, 0), ...previous].slice(0, 8)), { encoding: 'utf8', flag: 'wx', mode: 0o600 }); await rename(temp, file); }
  finally { await unlink(temp).catch(() => {}); }
}
export async function loadInstagramParentEvidence(code: string, parentId: string, session: string, store: CursorStore = defaultCursorStore): Promise<{ mediaPk: string; parentId: string }> {
  const scope = scopeFor(code, session);
  for (const token of await readIndex(indexFile(scope, store))) {
    let handle;
    try { handle = await loadPageCursor<{ id: string }>(token, scope, store); }
    catch (error) { if (error instanceof AppError && error.code === 'cursor_expired') continue; throw error; }
    const metadata = handle.snapshot.page.metadata as { code?: unknown; mediaPk?: unknown };
    if (metadata?.code !== code || typeof metadata.mediaPk !== 'string' || !metadata.mediaPk || metadata.mediaPk.length > 256 || handle.snapshot.page.positions.some(node => !canonicalCommentId(node?.id))) throw new AppError('internal', 'Instagram 根评论证据结构无效');
    const parent = handle.snapshot.page.positions.find(node => canonicalCommentId(node.id) === canonicalCommentId(parentId));
    if (parent) return { mediaPk: metadata.mediaPk, parentId: parent.id };
  }
  throw new AppError('invalid_argument', '父评论缺少当前身份与同帖根批次的有效归属证据', { hint: '先显式读取该帖根评论，再选择当次根评论的 ref.id；不会自动补读根批次。' });
}
