import { AppError } from '../../core/errors.js';

/** Facts about an already-received douyin response. Never platform business semantics.
 * Signatures below were observed on 2026-11-06 from plain HTTPS requests:
 * - 403 text/plain body "Blocked by ArgusSecurityPlugin Uifid Not Found";
 * - 200 application/json with a zero-byte body for unsigned API calls;
 * - 200 text/html containing "_$jsvmprt" and an empty <body> for /video and /search routes.
 * These are direct-request observations only; a real page may behave differently. */
export type DouyinResponseFact =
  | { kind: 'json'; size: number }
  | { kind: 'html'; size: number; javascriptShell: boolean }
  | { kind: 'argus_blocked'; detail: string }
  | { kind: 'empty'; status: number }
  | { kind: 'unknown'; size: number };

const ARGUS = /Blocked by (?:ArgusSecurityPlugin|Argus)[^\r\n]{0,120}/i;
const JSVM_SHELL = /_\$jsvmprt/;

/** Classification is byte-level and does not guess whether the content exists. */
export function classifyDouyinResponse(input: { status: number; contentType?: string | null; body: string }): DouyinResponseFact {
  const body = typeof input.body === 'string' ? input.body : '';
  const type = (input.contentType ?? '').toLowerCase();
  if (body.trim().length === 0) return { kind: 'empty', status: input.status };
  const argus = ARGUS.exec(body);
  if (argus) return { kind: 'argus_blocked', detail: argus[0] };
  const trimmed = body.trimStart();
  if (type.includes('json') || trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try { JSON.parse(body); return { kind: 'json', size: body.length }; }
    catch { return { kind: 'unknown', size: body.length }; }
  }
  if (type.includes('html') || trimmed.startsWith('<')) {
    return { kind: 'html', size: body.length, javascriptShell: JSVM_SHELL.test(body) };
  }
  return { kind: 'unknown', size: body.length };
}

/** Only facts with an operational consequence become errors. Unknown stays unknown. */
export function douyinResponseError(fact: DouyinResponseFact): AppError | undefined {
  switch (fact.kind) {
    case 'argus_blocked':
      return new AppError('risk_control', '抖音返回安全插件拦截，未取得业务内容；不代表作品不存在', { hint: '不自动重试或换号；请确认访问身份与页面路径后再试' });
    case 'empty':
      return new AppError('parse_failed', '抖音响应为空（HTTP ' + String(fact.status) + '）；不能据此断定作品不存在或列表为空', { hint: '改用真实页面读取；不要用空 body 推断平台业务结论' });
    case 'html':
      if (fact.javascriptShell) return new AppError('risk_control', '抖音直连返回 JS 虚拟机防护壳，未包含业务内容', { hint: '需要真实浏览器执行页面自身脚本；不要自动重试直连请求' });
      return undefined;
    case 'json':
      return undefined;
    default:
      return undefined;
  }
}
