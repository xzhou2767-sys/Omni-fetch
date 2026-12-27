import { AppError } from '../../core/errors.js';
import { decodeEntities } from './feed.js';
const entities = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const text = (value: string) => decodeEntities(value, entities);
const fail = (message: string): never => { throw new AppError('parse_failed', 'Reddit HTML 范围无法闭合：' + message); };

/** Strict attributes for the acquired SSR shape, including duplicate rejection. */
export function redditHtmlAttributes(tag: string): Record<string, string> {
  const start = /^<[A-Za-z][A-Za-z0-9-]*/.exec(tag);
  if (!start) return fail('无效标签');
  let remaining = tag.slice(start[0].length, -1).replace(/\/$/, '');
  const result: Record<string, string> = {};
  while (remaining.trim()) {
    const match = /^\s+([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/.exec(remaining);
    if (!match) return fail('属性形状未知');
    const key = match[1]!.toLowerCase();
    if (Object.hasOwn(result, key)) return fail('重复属性');
    Object.defineProperty(result, key, { value: text(match[2] ?? match[3] ?? match[4] ?? ''), enumerable: true });
    remaining = remaining.slice(match[0].length);
  }
  return result;
}


/** Linear token pass for contexts that cannot contribute active elements.
 * Unlike regex replacement, nested templates stay inert until their own end;
 * raw-text content cannot smuggle a gallery or a template-closing token. */
export function redditActiveHtml(html: string): string {
  const tokens = /<\/?[A-Za-z][A-Za-z0-9-]*(?=[\s/>])(?:"[^"]*"|'[^']*'|[^'"<>])*>/y;
  const rawText = new Set(['script', 'style', 'textarea', 'title', 'xmp', 'iframe', 'noembed', 'noframes', 'noscript', 'plaintext']);
  const output: string[] = [];
  let offset = 0, templates = 0;
  while (offset < html.length) {
    const start = html.indexOf('<', offset);
    if (start < 0) break;
    if (!templates) output.push(html.slice(offset, start));
    if (html.startsWith('<!--', start)) {
      const end = html.indexOf('-->', start + 4);
      offset = end < 0 ? html.length : end + 3;
      continue;
    }
    if (/^<!doctype\s/i.test(html.slice(start, start + 12))) {
      const end = html.indexOf('>', start + 2);
      if (end < 0) return fail('未闭合文档声明');
      if (!/^<!doctype\s+html\s*>$/i.test(html.slice(start, end + 1))) return fail('未知文档声明');
      offset = end + 1;
      continue;
    }
    tokens.lastIndex = start;
    const token = tokens.exec(html);
    if (!token) {
      // A malformed/unclosed start is rejected here, once. A global regex must
      // not rescan its remaining suffix at each later '<'.
      if (/^<\/?[A-Za-z!]/.test(html.slice(start, start + 3))) return fail('未闭合或未知标签');
      if (!templates) output.push('<');
      offset = start + 1;
      continue;
    }
    const value = token[0];
    if (value.slice(1).includes('<')) return fail('标签属性含未证嵌套 markup');
    const name = /^<\/?([A-Za-z][A-Za-z0-9-]*)/.exec(value)![1]!.toLowerCase();
    const closing = value.startsWith('</');
    if (!closing && rawText.has(name)) {
      const end = new RegExp('</' + name + '\\s*>', 'gi');
      end.lastIndex = tokens.lastIndex;
      const close = name === 'plaintext' ? null : end.exec(html);
      tokens.lastIndex = close ? end.lastIndex : html.length;
      offset = tokens.lastIndex;
      if (!close) break;
      continue;
    }
    if (name === 'template') {
      if (closing) { if (!templates) return fail('template 闭合形状未知'); templates--; }
      else templates++;
    } else if (!templates) output.push(value);
    offset = tokens.lastIndex;
  }
  if (templates) return fail('template 未闭合');
  output.push(html.slice(offset));
  return output.join('');
}
