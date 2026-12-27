import { AppError } from '../../core/errors.js';
import type { Deadline } from '../../core/deadline.js';
import { assertRedditPageUsable, isRedditBlockedDocument, isRedditAtomDocument, isRedditChallengeUrl, isRedditHumanChallengePage, isRedditJavaScriptChallengePage, redditBlockedError, redditChallengeError } from './access.js';

/**
 * Reddit public Atom feed transport.
 *
 * Observed 2026-11-06: HTML pages and public .json endpoints were blocked at the
 * network edge, while public .rss feeds returned real content. The anonymous RSS
 * route is rate limited to roughly one request per minute per egress IP
 * (x-ratelimit-remaining: 0.0 and x-ratelimit-reset: 50-60 seconds). The adapter
 * makes exactly one feed request per operation and never retries automatically.
 */

/** Descriptive UA; the observed real requests used a normal Chrome UA, but this value is
 * part of the request identity and is recorded with every source. */
export const REDDIT_USER_AGENT = 'omni-fetch/0.1 (local single-user; public Reddit Atom feed reader)';

/** Decoded feed-body ceiling, not a wire-byte accounting claim. */
export const REDDIT_MAX_FEED_BYTES = 4 * 1024 * 1024;

export type RedditFetch = (
  input: string,
  init: { headers: Record<string, string>; redirect: 'error'; signal: AbortSignal },
) => Promise<Response>;

export interface RedditRssResponse {
  requestedUrl: string;
  finalUrl: string;
  status: number;
  contentType: string | null;
  xml: string;
  collectedAt: string;
  retryAfterMs?: number;
}

function retryAfterMs(headers: Headers): number | undefined {
  const reset = headers.get('x-ratelimit-reset');
  if (reset !== null) {
    const seconds = Number(reset);
    if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
  }
  const retry = headers.get('retry-after');
  if (retry !== null) {
    const seconds = Number(retry);
    if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
    const date = Date.parse(retry);
    if (Number.isFinite(date)) return Math.max(0, date - Date.now());
  }
  return undefined;
}

function combineSignals(deadline: Deadline, external?: AbortSignal): { signal: AbortSignal; dispose: () => void } {
  // Budget may already be exhausted after lock waiting. Check it before owning
  // a listener/timer so a constructor failure cannot leak the caller's signal.
  const remaining = deadline.remaining();
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const onExternalAbort = () => controller.abort((external as AbortSignal & { reason?: unknown }).reason);
  if (external) {
    if (external.aborted) controller.abort((external as AbortSignal & { reason?: unknown }).reason);
    else external.addEventListener('abort', onExternalAbort, { once: true });
  }
  timer = setTimeout(() => controller.abort(new AppError('timeout', 'Reddit 请求超时')), remaining);
  return {
    signal: controller.signal,
    dispose: () => {
      if (timer) clearTimeout(timer);
      external?.removeEventListener('abort', onExternalAbort);
    },
  };
}

/**
 * One public feed GET. No cookie, no auth header, no retry, no redirect to another
 * origin. Redirects are refused: every delivered batch is one explicit feed GET.
 */
async function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  // The work promise exists before this function is entered. If cancellation won
  // that race, still observe its rejection (notably an already-errored reader).
  if (signal.aborted) {
    void work.catch(() => {});
    throw new AppError('timeout', 'Reddit 请求超时或已取消');
  }
  let onAbort: () => void = () => {};
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(new AppError('timeout', 'Reddit 请求超时或已取消'));
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try { return await Promise.race([work, aborted]); }
  finally { signal.removeEventListener('abort', onAbort); }
}

async function readFeedText(response: Response, signal: AbortSignal): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return '';
  let complete = false;
  try {
    const declared = Number(response.headers.get('content-length'));
    if (declared > REDDIT_MAX_FEED_BYTES) throw new AppError('unsupported', 'Reddit feed 超过 4 MiB 响应上限；不交付截断原料');
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    for (;;) {
      const chunk = await abortable(reader.read(), signal);
      if (chunk.done) { complete = true; break; }
      bytes += chunk.value.byteLength;
      if (bytes > REDDIT_MAX_FEED_BYTES) throw new AppError('unsupported', 'Reddit feed 超过 4 MiB 响应上限；不交付截断原料');
      chunks.push(chunk.value);
    }
    return Buffer.concat(chunks, bytes).toString('utf8');
  } finally {
    if (!complete) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export async function fetchRedditRss(
  url: string,
  deadline: Deadline,
  options: { fetch?: RedditFetch; signal?: AbortSignal } = {},
): Promise<RedditRssResponse> {
  let target: URL;
  try { target = new URL(url); } catch { throw new AppError('invalid_argument', 'Reddit feed URL 无效'); }
  if (target.protocol !== 'https:' || target.username || target.password || target.port || !target.pathname.endsWith('.rss') || (target.hostname !== 'www.reddit.com' && target.hostname !== 'reddit.com')) {
    throw new AppError('invalid_argument', 'Reddit feed 只允许不含凭据的 https Reddit .rss URL');
  }
  const combined = combineSignals(deadline, options.signal);
  const fetchImpl = options.fetch ?? (globalThis.fetch as RedditFetch);
  try {
    combined.signal.throwIfAborted();
    const response = await abortable(fetchImpl(target.href, {
      headers: {
        'user-agent': REDDIT_USER_AGENT,
        accept: 'application/atom+xml, application/xml;q=0.9, */*;q=0.8',
        'accept-language': 'en-US,en;q=0.9',
      },
      redirect: 'error',
      signal: combined.signal,
    }), combined.signal);
    const final = new URL(response.url || target.href);
    if (final.origin !== target.origin || final.username || final.password) {
      void response.body?.cancel().catch(() => {});
      throw new AppError('network_error', 'Reddit feed 响应来源越界；未消费业务原料');
    }
    const text = await readFeedText(response, combined.signal);
    combined.signal.throwIfAborted();
    deadline.remaining();
  const collectedAt = new Date().toISOString();
  const contentType = response.headers.get('content-type');
  const base = { requestedUrl: target.href, finalUrl: response.url || target.href, status: response.status, contentType, collectedAt };

  if (response.status === 200) {
    if (isRedditAtomDocument(text)) return { ...base, xml: text };
    if (isRedditBlockedDocument(text)) throw redditBlockedError();
    if (isRedditChallengeUrl(response.url || target.href) || isRedditHumanChallengePage(text) || isRedditJavaScriptChallengePage(response.url || target.href, text)) throw redditChallengeError();
    throw new AppError('parse_failed', 'Reddit 返回的不是完整 Atom 根文档', { hint: 'HTTP 200 不证明业务；不把未知页面或片段当作空结果' });
  }
  if (response.status === 429) {
    throw new AppError('rate_limited', 'Reddit 公开 feed 被限流；本次未重试', { retryAfterMs: retryAfterMs(response.headers), hint: 'Reddit 匿名 RSS 约每分钟一次；等待 retryAfterMs 后由调用方显式再请求' });
  }
  if (response.status === 403) {
    if (isRedditBlockedDocument(text)) throw redditBlockedError();
    if (isRedditChallengeUrl(response.url || target.href) || isRedditHumanChallengePage(text) || isRedditJavaScriptChallengePage(response.url || target.href, text)) throw redditChallengeError();
    throw new AppError('network_error', 'Reddit feed 返回 HTTP 403；未取得业务原料', { hint: '可能是网络出口封禁或权限限制；不自动换号、刷新或重试' });
  }
  if (response.status === 404) throw new AppError('not_found', 'Reddit feed 不存在或对象不可见');
  if (response.status >= 500) throw new AppError('network_error', 'Reddit feed 服务端错误 HTTP ' + response.status);
  throw new AppError('network_error', 'Reddit feed 返回 HTTP ' + response.status + '；未取得业务原料');
  } catch (error) {
    if (combined.signal.aborted) throw new AppError('timeout', options.signal?.aborted ? 'Reddit 调用已取消' : 'Reddit 请求超时');
    if (error instanceof AppError) throw error;
    throw new AppError('network_error', 'Reddit feed 请求或响应读取失败', { cause: error });
  } finally { combined.dispose(); }
}

/** One explicit official gallery representation, with the same body/deadline
 * protection as Atom. No scripts, cookies, redirects or retries. */
export async function fetchRedditEmbed(
  url: string,
  deadline: Deadline,
  options: { fetch?: RedditFetch; signal?: AbortSignal } = {},
): Promise<{ requestedUrl: string; finalUrl: string; status: number; contentType: string; html: string; collectedAt: string }> {
  let target: URL;
  try { target = new URL(url); } catch { throw new AppError('invalid_argument', 'Reddit embed URL 无效'); }
  if (target.origin !== 'https://embed.reddit.com' || target.username || target.password || target.hash
    || !/^\/r\/[A-Za-z0-9][A-Za-z0-9_]{1,20}\/comments\/[0-9a-z]{1,13}\/[A-Za-z0-9_-]+\/$/.test(target.pathname)
    || target.search !== '?embed=true&ref_source=embed&ref=share&utm_medium=widgets&utm_source=embedv2&utm_term=23&utm_name=post_embed') {
    throw new AppError('invalid_argument', 'Reddit embed 只允许已证的匿名帖子图集表示');
  }
  const combined = combineSignals(deadline, options.signal);
  try {
    combined.signal.throwIfAborted();
    const response = await abortable((options.fetch ?? globalThis.fetch as RedditFetch)(target.href, {
      headers: { 'user-agent': 'omni-fetch/0.1 (local single-user; public Reddit embed reader)', accept: 'text/html' },
      redirect: 'error', signal: combined.signal,
    }), combined.signal);
    if ((response.url || target.href) !== target.href) {
      void response.body?.cancel().catch(() => {});
      throw new AppError('network_error', 'Reddit embed 响应目标改变；未消费业务原料');
    }
    const html = await readFeedText(response, combined.signal);
    combined.signal.throwIfAborted();
    deadline.remaining();
    assertRedditPageUsable(target.href, html);
    if (response.status === 429) throw new AppError('rate_limited', 'Reddit embed 被限流；本次未重试', { retryAfterMs: retryAfterMs(response.headers) });
    if (response.status === 404) throw new AppError('not_found', 'Reddit embed 对象不存在或不可见');
    if (response.status !== 200) throw new AppError('network_error', 'Reddit embed 返回 HTTP ' + response.status);
    const contentType = response.headers.get('content-type') ?? '';
    if (!/^text\/html(?:;|$)/i.test(contentType)) throw new AppError('parse_failed', 'Reddit embed 未返回 HTML');
    return { requestedUrl: target.href, finalUrl: response.url || target.href, status: response.status, contentType, html, collectedAt: new Date().toISOString() };
  } catch (error) {
    if (combined.signal.aborted) throw new AppError('timeout', options.signal?.aborted ? 'Reddit 调用已取消' : 'Reddit embed 请求超时');
    if (error instanceof AppError) throw error;
    throw new AppError('network_error', 'Reddit embed 请求或响应读取失败', { cause: error });
  } finally { combined.dispose(); }
}

/** Base64url fingerprint for source/raw when a token is present, without retaining it. */
export function safeUrlForSource(value: string): string {
  try {
    const url = new URL(value);
    if (url.hostname === 'preview.redd.it' || url.hostname === 'external-preview.redd.it') {
      url.search = '';
    }
    return url.href;
  } catch { return value; }
}
