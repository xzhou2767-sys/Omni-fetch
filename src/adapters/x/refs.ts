import type { CommentRef, ContentRef } from '../../core/contract-v2.js';
import { AppError } from '../../core/errors.js';

/** Only inputs backed by the observed official X status pages; never navigate arbitrary URLs. */
export function normalizeXRef(input: ContentRef): ContentRef {
  if (!input || input.platform !== 'x' || typeof input.id !== 'string' || !input.id.trim()) throw new AppError('invalid_argument', '需要合法 X 内容引用');
  if (/^[0-9]{1,20}$/.test(input.id)) return { platform: 'x', id: input.id };
  let url: URL; try { url = new URL(input.id); } catch { throw new AppError('invalid_argument', 'X 引用需要原生数字字符串 ID 或 https://x.com/USER/status/ID'); }
  const match = /^\/[A-Za-z0-9_]{1,30}\/status\/([0-9]{1,20})\/?$/.exec(url.pathname);
  if (url.origin !== 'https://x.com' || url.username || url.password || url.search || url.hash || !match) throw new AppError('invalid_argument', 'X URL 与平台或支持的帖子路径不匹配');
  return { platform: 'x', id: match[1]! };
}
export function xStatusUrl(ref: ContentRef): string { return 'https://x.com/i/status/' + normalizeXRef(ref).id; }
export function normalizeXParent(input: CommentRef, root: ContentRef, depth = 0): CommentRef {
  if (depth >= 16 || !input || input.platform !== 'x') throw new AppError('invalid_argument', 'X 父评论引用无效');
  const ref = normalizeXRef(input), content = normalizeXRef(input.content);
  if (content.id !== root.id || ref.id === root.id) throw new AppError('invalid_argument', '父评论与所属根帖不一致');
  return { ...ref, content: root, ...(input.parent ? { parent: normalizeXParent(input.parent, root, depth + 1) } : {}) };
}
