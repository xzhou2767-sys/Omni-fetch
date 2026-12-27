import type { Deadline } from '../../core/deadline.js';
import { AppError } from '../../core/errors.js';
import { retryAfterHeader } from '../../core/risk-policy.js';
import { extractAssignedJson } from './extract.js';
import { cancelYouTubeResource } from './cleanup.js';

export const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const MAX_PAGE_BYTES = 16 * 1024 * 1024;
const MAX_INNERTUBE_BYTES = 16 * 1024 * 1024;

export interface YouTubePage {
  url: string;
  requestedUrl: string;
  status: number;
  html: string;
  collectedAt: string;
}
export interface YouTubeClientConfig {
  context: Record<string, unknown>;
  apiKey: string;
  clientName: string;
  clientVersion: string;
  clientNameHint?: string;
}

function abortReason(signal: AbortSignal | undefined): unknown { return signal?.reason; }
function timeoutOf(error: unknown): boolean {
  const name = (error as { name?: string })?.name;
  return name === 'TimeoutError' || name === 'AbortError';
}
function checkActive(deadline: Deadline, signal?: AbortSignal): void {
  if (signal?.aborted) throw new AppError('timeout', 'YouTube 读取已取消');
  deadline.remaining();
}
function composed(deadline: Deadline, signal?: AbortSignal): AbortSignal {
  checkActive(deadline, signal);
  const timeout = AbortSignal.timeout(Math.min(deadline.remaining(), 2_147_483_647));
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}
function readError(error: unknown, what: string, signal?: AbortSignal): never {
  if (error instanceof AppError) throw error;
  if (signal?.aborted || timeoutOf(error)) throw new AppError('timeout', what + '超时或已取消');
  throw new AppError('network_error', what + '失败', { cause: error });
}
/** Limit decoded response bytes while streaming, not after response.text() allocated the body.
 * The same deadline covers headers, every body read, decoding and the caller's parsing. */
export async function readYouTubeText(response: Response, maxBytes: number, deadline: Deadline, signal?: AbortSignal): Promise<string> {
  let active: AbortSignal;
  try { active = composed(deadline, signal); }
  catch (error) { await cancelYouTubeResource(response.body); throw error; }
  const reader = response.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let size = 0;
  let cancellation: Promise<void> | undefined;
  const cancel = () => cancellation ??= cancelYouTubeResource(reader);
  let abort!: () => void;
  const aborted = new Promise<never>((_resolve, reject) => {
    abort = () => { cancel().catch(() => {}); reject(new AppError('timeout', 'YouTube 响应读取超时或已取消')); };
    active.addEventListener('abort', abort, { once: true });
    if (active.aborted) abort();
  });
  try {
    while (true) {
      checkActive(deadline, active);
      const part = await Promise.race([reader.read(), aborted]);
      if (part.done) break;
      size += part.value.byteLength;
      if (size > maxBytes) throw new AppError('parse_failed', 'YouTube 响应超过读取字节上限，未解析');
      chunks.push(part.value);
    }
    checkActive(deadline, active);
    return Buffer.concat(chunks, size).toString('utf8');
  } catch (error) { return readError(error, 'YouTube 响应读取', active); }
  finally {
    active.removeEventListener('abort', abort);
    await cancel();
    reader.releaseLock();
  }
}
function statusError(what: string, status: number, headers: Headers): AppError {
  if (status === 429) return new AppError('rate_limited', what + '受到限流（HTTP 429）', retryAfterHeader(headers.get('retry-after') ?? undefined));
  if (status === 404) return new AppError('not_found', what + '不存在（HTTP 404）');
  return new AppError('network_error', what + '未成功（HTTP ' + status + '）');
}
export function isConsentUrl(value: string): boolean {
  try { const u = new URL(value); return u.hostname === 'consent.youtube.com'; } catch { return false; }
}

/** One anonymous public page read. No cookies, no login state, no automatic retry. */
export async function fetchYouTubePage(url: string, deadline: Deadline, signal?: AbortSignal): Promise<YouTubePage> {
  let response: Response;
  try {
    response = await fetch(url, {
      redirect: 'follow',
      headers: { 'user-agent': USER_AGENT, 'accept-language': 'en-US,en;q=0.9', accept: 'text/html,application/xhtml+xml' },
      signal: composed(deadline, signal),
    });
  } catch (error) {
    if (error instanceof AppError) throw error;
    if (signal?.aborted) throw new AppError('timeout', 'YouTube 页面读取已取消', { cause: abortReason(signal) });
    if (timeoutOf(error)) throw new AppError('timeout', 'YouTube 页面请求超时');
    throw new AppError('network_error', 'YouTube 页面请求失败', { cause: error });
  }
  if (isConsentUrl(response.url)) { await cancelYouTubeResource(response.body); throw new AppError('unsupported', 'YouTube 返回 Cookie 同意页；匿名请求无法读取内容', { hint: '该路径不做同意交互，也不复用其他会话' }); }
  if (!response.ok) { await cancelYouTubeResource(response.body); throw statusError('YouTube 页面请求', response.status, response.headers); }
  const html = await readYouTubeText(response, MAX_PAGE_BYTES, deadline, signal);
  checkActive(deadline, signal);
  return { url: response.url, requestedUrl: url, status: response.status, html, collectedAt: new Date().toISOString() };
}

/** Client context captured from the platform's own ytcfg on the same page that produced the tokens. */
export function readClientConfig(html: string): YouTubeClientConfig {
  const marker = /ytcfg\.set\(\{/.exec(html);
  if (!marker) throw new AppError('parse_failed', 'YouTube 页面缺少 ytcfg 客户端配置');
  const json = extractAssignedJson(html, marker.index + 'ytcfg.set('.length);
  let cfg: Record<string, unknown>;
  try { cfg = JSON.parse(json) as Record<string, unknown>; }
  catch { throw new AppError('parse_failed', 'YouTube ytcfg 无法解析'); }
  const context = cfg.INNERTUBE_CONTEXT;
  const apiKey = cfg.INNERTUBE_API_KEY;
  const client = context && typeof context === 'object' && !Array.isArray(context) ? (context as Record<string, unknown>).client : undefined;
  const clientRecord = client && typeof client === 'object' && !Array.isArray(client) ? client as Record<string, unknown> : undefined;
  if (!context || typeof context !== 'object' || typeof apiKey !== 'string' || !apiKey || !clientRecord || typeof clientRecord.clientName !== 'string' || typeof clientRecord.clientVersion !== 'string') {
    throw new AppError('parse_failed', 'YouTube 客户端配置不完整');
  }
  const hint = cfg.INNERTUBE_CONTEXT_CLIENT_NAME;
  return {
    context: context as Record<string, unknown>,
    apiKey,
    clientName: clientRecord.clientName,
    clientVersion: clientRecord.clientVersion,
    ...(typeof hint === 'number' || typeof hint === 'string' ? { clientNameHint: String(hint) } : {}),
  };
}

/** The platform's own web-client endpoint, using the public key and context captured from its page.
 * This is not the Data API and requires no developer key or account. */
export async function callInnertube(endpoint: 'search' | 'browse' | 'next', config: YouTubeClientConfig, payload: Record<string, unknown>, deadline: Deadline, signal?: AbortSignal): Promise<{ json: unknown; status: number; collectedAt: string }> {
  let response: Response;
  try {
    response = await fetch('https://www.youtube.com/youtubei/v1/' + endpoint + '?key=' + encodeURIComponent(config.apiKey) + '&prettyPrint=false', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'user-agent': USER_AGENT,
        'accept-language': 'en-US,en;q=0.9',
        origin: 'https://www.youtube.com',
        'x-origin': 'https://www.youtube.com',
        ...(config.clientNameHint ? { 'x-youtube-client-name': config.clientNameHint } : {}),
        'x-youtube-client-version': config.clientVersion,
      },
      body: JSON.stringify({ context: config.context, ...payload }),
      signal: composed(deadline, signal),
    });
  } catch (error) {
    if (error instanceof AppError) throw error;
    if (signal?.aborted) throw new AppError('timeout', 'YouTube 请求已取消', { cause: abortReason(signal) });
    if (timeoutOf(error)) throw new AppError('timeout', 'YouTube 接口请求超时');
    throw new AppError('network_error', 'YouTube 接口请求失败', { cause: error });
  }
  if (!response.ok) { await cancelYouTubeResource(response.body); throw statusError('YouTube 接口请求', response.status, response.headers); }
  const text = await readYouTubeText(response, MAX_INNERTUBE_BYTES, deadline, signal);
  let json: unknown;
  try { json = JSON.parse(text); }
  catch { throw new AppError('parse_failed', 'YouTube 接口响应不是有效 JSON'); }
  checkActive(deadline, signal);
  if (jsonObject(json)?.error !== undefined) throw new AppError('parse_failed', 'YouTube 接口返回错误对象，而非有效业务批次', { hint: '未把 HTTP 200 当作取数成功；不自动重试或切换身份' });
  return { json, status: response.status, collectedAt: new Date().toISOString() };
}

export function jsonObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
export function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}
