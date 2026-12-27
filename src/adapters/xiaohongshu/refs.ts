/**
 * F07A Xiaohongshu/Rednote content references.
 *
 * Verified input forms (2026-11-05 anonymous share-link observation and
 * 2026-11-06 redirect probe):
 *   - https://www.rednote.com/discovery/item/<24-hex>?xsec_source=app_share&xsec_token=<token>
 *   - https://www.rednote.com/explore/<24-hex>
 *   - https://www.xiaohongshu.com/explore/<24-hex>  (302 -> www.rednote.com, observed)
 *   - share short links on xhslink.cn / xhslink.com (/o/<token>) are only an
 *     entry point: their HTTP redirect target still has to be resolved before a
 *     note identity exists, so they are classified, never guessed.
 *
 * No other host, path, query name or ID shape is treated as a note reference.
 */
import type { ContentRef } from '../../core/contract-v2.js';
import { AppError } from '../../core/errors.js';

export const XHS_PLATFORM = 'xiaohongshu';
const NOTE_ID = /^[0-9a-f]{24}$/;
const NOTE_HOSTS = new Set(['www.rednote.com', 'rednote.com', 'www.xiaohongshu.com', 'xiaohongshu.com']);
const SHARE_HOSTS = new Set(['xhslink.cn', 'xhslink.com', 'www.xhslink.cn', 'www.xhslink.com']);
const NOTE_PATHS = ['/explore/', '/discovery/item/'];

export interface NotePathInput { id: string; xsecToken?: string; xsecSource?: string; host: string; pathname: string }
export type ClassifiedInput =
  | { kind: 'note'; value: NotePathInput }
  | { kind: 'share'; host: string; token: string; url: string };

function tokenFrom(query: URLSearchParams): { xsecToken?: string; xsecSource?: string } {
  const token = query.get('xsec_token');
  const source = query.get('xsec_source');
  return {
    ...(token !== null && token.length > 0 ? { xsecToken: token } : {}),
    ...(source !== null && source.length > 0 ? { xsecSource: source } : {}),
  };
}

/** Classify one caller-supplied note ID, note URL or share short link. */
export function classifyXhsInput(raw: string): ClassifiedInput {
  const input = typeof raw === 'string' ? raw.trim() : '';
  if (!input) throw new AppError('invalid_argument', '需要小红书笔记 ID、笔记 URL 或分享短链');
  if (NOTE_ID.test(input)) return { kind: 'note', value: { id: input, host: '', pathname: '' } };
  let url: URL;
  try { url = new URL(input); } catch { throw new AppError('invalid_argument', '小红书引用需要 24 位十六进制笔记 ID、红书笔记 URL 或 xhslink 分享短链'); }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new AppError('invalid_argument', '小红书引用仅接受 http(s) URL');
  if (url.username || url.password) throw new AppError('invalid_argument', '小红书引用不接受 URL 内嵌凭据');
  if (SHARE_HOSTS.has(url.hostname)) {
    const match = /^\/o\/([A-Za-z0-9]{1,64})\/?$/.exec(url.pathname);
    if (!match) throw new AppError('invalid_argument', '不支持的小红书分享短链路径', { hint: '已观察的形式为 https://xhslink.cn/o/<token>' });
    return { kind: 'share', host: url.hostname, token: match[1]!, url: url.href };
  }
  if (!NOTE_HOSTS.has(url.hostname)) throw new AppError('unsupported', '未观察到该域名作为小红书笔记入口: ' + url.hostname, { hint: '已观察 www.rednote.com 与 www.xiaohongshu.com' });
  for (const prefix of NOTE_PATHS) {
    if (!url.pathname.startsWith(prefix)) continue;
    const rest = url.pathname.slice(prefix.length);
    const id = rest.endsWith('/') ? rest.slice(0, -1) : rest;
    if (!NOTE_ID.test(id)) throw new AppError('invalid_argument', '笔记 ID 必须是 24 位小写十六进制字符串');
    return { kind: 'note', value: { id, host: url.hostname, pathname: url.pathname, ...tokenFrom(url.searchParams) } };
  }
  throw new AppError('invalid_argument', '不支持的小红书笔记路径', { hint: '已观察 /explore/<id> 与 /discovery/item/<id>' });
}

/** Public reference: platform + native note ID only. Access tokens never enter it. */
export function normalizeXhsRef(input: ContentRef | string): ContentRef {
  if (typeof input === 'string') {
    const classified = classifyXhsInput(input);
    if (classified.kind === 'share') throw new AppError('unsupported', '分享短链仍需先解析 302 目标才能得到笔记身份', { hint: '先用可观察的 HTTP 跟随取得 /discovery/item/<id> 目标，再传入笔记 URL' });
    return { platform: XHS_PLATFORM, id: classified.value.id };
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new AppError('invalid_argument', '需要小红书内容引用');
  if (input.platform !== XHS_PLATFORM) throw new AppError('invalid_argument', '内容引用平台必须是 xiaohongshu');
  const raw = typeof input.id === 'string' ? input.id.trim() : '';
  if (!raw) throw new AppError('invalid_argument', '小红书内容 ID 不能为空');
  if (NOTE_ID.test(raw)) return { platform: XHS_PLATFORM, id: raw };
  const classified = classifyXhsInput(raw);
  if (classified.kind === 'share') throw new AppError('unsupported', '分享短链仍需先解析 302 目标才能得到笔记身份');
  return { platform: XHS_PLATFORM, id: classified.value.id };
}

/** Canonical note page URL on the observed canonical host. */
export function xhsNoteUrl(ref: ContentRef): string {
  return 'https://www.rednote.com/explore/' + normalizeXhsRef(ref).id;
}

/** Access facts that are not part of the public reference. Internal use only. */
export function xhsAccessToken(input: ContentRef | string): { xsecToken?: string; xsecSource?: string } {
  if (typeof input !== 'string') return {};
  const classified = classifyXhsInput(input);
  return classified.kind === 'note' ? { ...(classified.value.xsecToken !== undefined ? { xsecToken: classified.value.xsecToken } : {}), ...(classified.value.xsecSource !== undefined ? { xsecSource: classified.value.xsecSource } : {}) } : {};
}
