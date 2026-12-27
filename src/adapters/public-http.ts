import type { Deadline } from '../core/deadline.js';
import { AppError } from '../core/errors.js';
import { retryAfterHeader } from '../core/risk-policy.js';

export const PUBLIC_HTTP_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export type PublicFetch = (input: string, init?: RequestInit) => Promise<Response>;

export interface PublicHttpOptions {
  headers?: Record<string, string>;
  maxBytes?: number;
  redirect?: RequestRedirect;
  signal?: AbortSignal;
  fetch?: PublicFetch;
  label: string;
}

export interface PublicTextResponse {
  requestedUrl: string;
  finalUrl: string;
  status: number;
  contentType: string | null;
  text: string;
  collectedAt: string;
  headers: Headers;
}

function isAbortError(error: unknown): boolean {
  const name = (error as { name?: string } | null)?.name;
  return name === 'AbortError' || name === 'TimeoutError';
}

function composeSignal(deadline: Deadline, external?: AbortSignal): { signal: AbortSignal; dispose: () => void } {
  const remaining = deadline.remaining();
  const controller = new AbortController();
  const onExternal = () => controller.abort((external as AbortSignal & { reason?: unknown }).reason);
  if (external) {
    if (external.aborted) controller.abort((external as AbortSignal & { reason?: unknown }).reason);
    else external.addEventListener('abort', onExternal, { once: true });
  }
  const timer = setTimeout(() => controller.abort(new AppError('timeout', '公开协议请求超时')), remaining);
  return {
    signal: controller.signal,
    dispose: () => {
      clearTimeout(timer);
      external?.removeEventListener('abort', onExternal);
    },
  };
}

async function cancelBody(body: ReadableStream<Uint8Array> | null): Promise<void> {
  if (!body) return;
  try {
    await body.cancel();
  } catch {
    // Best-effort cancellation on error/limit path.
  }
}

async function readBoundedText(
  response: Response,
  maxBytes: number,
  signal: AbortSignal,
  deadline: Deadline,
  label: string,
): Promise<string> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await cancelBody(response.body);
    throw new AppError('parse_failed', `${label}响应超过 ${maxBytes} 字节上限，未解析`);
  }
  const reader = response.body?.getReader();
  if (!reader) return '';
  let complete = false;
  let onAbort = () => {};
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(new AppError('timeout', `${label}响应读取超时或已取消`));
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    for (;;) {
      deadline.remaining();
      const step = await Promise.race([reader.read(), aborted]);
      if (step.done) {
        complete = true;
        break;
      }
      bytes += step.value.byteLength;
      if (bytes > maxBytes) {
        throw new AppError('parse_failed', `${label}响应超过 ${maxBytes} 字节上限，未解析`);
      }
      chunks.push(step.value);
    }
    deadline.remaining();
    return Buffer.concat(chunks, bytes).toString('utf8');
  } catch (error) {
    if (error instanceof AppError) throw error;
    if (signal.aborted || isAbortError(error)) throw new AppError('timeout', `${label}响应读取超时或已取消`, { cause: error });
    throw new AppError('network_error', `${label}响应读取失败`, { cause: error });
  } finally {
    signal.removeEventListener('abort', onAbort);
    if (!complete) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/** Single bounded anonymous HTTP GET with streaming byte cap; never sends cookies or retries. */
export async function fetchPublicText(
  url: string,
  deadline: Deadline,
  options: PublicHttpOptions,
): Promise<PublicTextResponse> {
  const maxBytes = options.maxBytes ?? 4 * 1024 * 1024;
  const fetchImpl: PublicFetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const { signal, dispose } = composeSignal(deadline, options.signal);
  try {
    if (signal.aborted) {
      throw new AppError('timeout', `${options.label}请求已取消`);
    }
    let response: Response;
    try {
      response = await fetchImpl(url, {
        method: 'GET',
        redirect: options.redirect ?? 'follow',
        headers: {
          'user-agent': PUBLIC_HTTP_USER_AGENT,
          'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
          ...(options.headers ?? {}),
        },
        signal,
      });
    } catch (error) {
      if (error instanceof AppError) throw error;
      if (signal.aborted || isAbortError(error)) throw new AppError('timeout', `${options.label}请求超时或已取消`, { cause: error });
      throw new AppError('network_error', `${options.label}网络请求失败`, { cause: error });
    }
    if (signal.aborted) {
      await cancelBody(response.body);
      throw new AppError('timeout', `${options.label}请求已取消`);
    }
    if (response.status === 429) {
      await cancelBody(response.body);
      throw new AppError('rate_limited', `${options.label}受到限流（HTTP 429）`, retryAfterHeader(response.headers.get('retry-after') ?? undefined));
    }
    if (response.status === 404) {
      await cancelBody(response.body);
      throw new AppError('not_found', `${options.label}目标不存在（HTTP 404）`);
    }
    if (response.status === 412) {
      await cancelBody(response.body);
      throw new AppError('risk_control', `${options.label}被风控拦截（HTTP 412）`);
    }
    if (!response.ok) {
      await cancelBody(response.body);
      throw new AppError('network_error', `${options.label}请求失败（HTTP ${response.status}）`);
    }
    const text = await readBoundedText(response, maxBytes, signal, deadline, options.label);
    return {
      requestedUrl: url,
      finalUrl: response.url || url,
      status: response.status,
      contentType: response.headers.get('content-type'),
      text,
      collectedAt: new Date().toISOString(),
      headers: response.headers,
    };
  } finally {
    dispose();
  }
}

export async function fetchPublicJson<T = unknown>(
  url: string,
  deadline: Deadline,
  options: PublicHttpOptions,
): Promise<Omit<PublicTextResponse, 'text'> & { json: T }> {
  const res = await fetchPublicText(url, deadline, {
    ...options,
    headers: { accept: 'application/json', ...(options.headers ?? {}) },
  });
  let json: T;
  try {
    json = JSON.parse(res.text) as T;
  } catch (error) {
    throw new AppError('parse_failed', `${options.label}返回的不是有效 JSON`, { cause: error });
  }
  return {
    requestedUrl: res.requestedUrl,
    finalUrl: res.finalUrl,
    status: res.status,
    contentType: res.contentType,
    collectedAt: res.collectedAt,
    headers: res.headers,
    json,
  };
}
