import https from 'node:https';
import { Readable } from 'node:stream';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import { AppError } from '../../core/errors.js';
import type { Deadline } from '../../core/deadline.js';
import { isConsentUrl, readYouTubeText, type YouTubePage } from './web.js';
import { cancelYouTubeResource } from './cleanup.js';

export const MEDIA_USER_AGENT = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
export const MEDIA_MAX_HEADER_BYTES = 64 * 1024;
const MAX_PAGE_BYTES = 16 * 1024 * 1024;
const MAX_REDIRECTS = 3;

function publicPage(value: string): URL {
  let url: URL;
  try { url = new URL(value); } catch { throw new AppError('invalid_argument', 'YouTube 媒体页面 URL 无效'); }
  if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443') || !['www.youtube.com', 'm.youtube.com', 'youtube.com', 'consent.youtube.com'].includes(url.hostname)) {
    throw new AppError('unsupported', 'YouTube 媒体页面重定向超出官方公开页面范围');
  }
  return url;
}

/** Native HTTPS supplies a finite 64 KiB header limit. The real Safari page exceeded Node
 * fetch's default 16 KiB header limit; no caller-wide flags or third-party dependency needed. */
async function requestPage(url: URL, active: AbortSignal): Promise<{ response: Response; cleanup: { cancel(): Promise<void> } }> {
  return new Promise((resolve, reject) => {
    const request = https.request(url, {
      method: 'GET', maxHeaderSize: MEDIA_MAX_HEADER_BYTES, signal: active,
      headers: { 'user-agent': MEDIA_USER_AGENT, 'accept-language': 'en-US,en;q=0.9', accept: 'text/html,application/xhtml+xml', 'accept-encoding': 'identity' },
    }, response => {
      // Readable.toWeb().cancel() may resolve BEFORE native _destroy/close completes.
      const closed = response.closed ? Promise.resolve() : new Promise<void>(done => response.once('close', done));
      const nativeClose = { cancel: () => { response.destroy(); return closed; } };
      try {
        const status = response.statusCode ?? 0;
        const headers = new Headers();
        for (const key of ['content-type', 'content-length', 'content-encoding', 'location', 'retry-after']) {
          const value = response.headers[key]; if (typeof value === 'string') headers.set(key, value);
        }
        let body: Readable = response;
        const encoding = response.headers['content-encoding'];
        if (encoding && encoding !== 'identity') {
          const decoder = encoding === 'gzip' ? createGunzip() : encoding === 'br' ? createBrotliDecompress() : encoding === 'deflate' ? createInflate() : undefined;
          if (!decoder) { cancelYouTubeResource(nativeClose).then(() => reject(new AppError('parse_failed', 'YouTube 媒体页面编码不受支持')), reject); return; }
          response.once('error', error => decoder.destroy(error));
          decoder.once('close', () => response.destroy());
          body = response.pipe(decoder);
        }
        const web = new Response([204, 205, 304].includes(status) ? null : Readable.toWeb(body) as ReadableStream<Uint8Array>, { status, headers });
        resolve({ response: web, cleanup: { cancel: async () => {
          try { await cancelYouTubeResource(web.body); }
          finally { await cancelYouTubeResource(nativeClose); }
        } } });
      } catch (error) { cancelYouTubeResource(nativeClose).then(() => reject(error), reject); }
    });
    request.once('error', error => {
      const closed = request.closed ? Promise.resolve() : new Promise<void>(done => request.once('close', done));
      cancelYouTubeResource({ cancel: () => { request.destroy(); return closed; } }).then(() => reject(error), reject);
    });
    request.end();
  });
}

/** One explicit anonymous Safari representation. No retry, cookie jar, login or browser.
 * It only reads the watch HTML; media manifests/segments are not fetched by resolve_media. */
export async function fetchYouTubeMediaPage(url: string, deadline: Deadline, signal?: AbortSignal): Promise<YouTubePage> {
  const requestedUrl = url;
  try {
    for (let redirects = 0; ; redirects++) {
      if (signal?.aborted) throw new AppError('timeout', 'YouTube 媒体页面读取已取消');
      const target = publicPage(url);
      if (isConsentUrl(target.href)) throw new AppError('unsupported', 'YouTube 返回同意页；不执行同意交互或切换身份');
      const timer = AbortSignal.timeout(Math.min(deadline.remaining(), 2_147_483_647));
      const active = signal ? AbortSignal.any([signal, timer]) : timer;
      const native = await requestPage(target, active);
      const response = native.response;
      try {
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get('location');
        if (!location || redirects >= MAX_REDIRECTS) throw new AppError('network_error', 'YouTube 媒体页面重定向缺少地址或超过3次上限');
        url = publicPage(new URL(location, target).href).href;
        continue;
      }
      if (!response.ok) {
        if (response.status === 429) {
          const raw = response.headers.get('retry-after'); const seconds = raw === null ? NaN : Number(raw);
          throw new AppError('rate_limited', 'YouTube 媒体页面受到限流（HTTP 429）', Number.isFinite(seconds) && seconds >= 0 ? { retryAfterMs: seconds * 1000 } : {});
        }
        if (response.status === 404) throw new AppError('not_found', 'YouTube 媒体页面不存在（HTTP 404）');
        throw new AppError('network_error', 'YouTube 媒体页面未成功（HTTP ' + response.status + '）');
      }
      const html = await readYouTubeText(response, MAX_PAGE_BYTES, deadline, active);
      deadline.remaining();
      return { requestedUrl, url: target.href, status: response.status, html, collectedAt: new Date().toISOString() };
      } finally { await cancelYouTubeResource(native.cleanup); }
    }
  } catch (error) {
    if (error instanceof AppError) throw error;
    if (signal?.aborted || ['AbortError', 'TimeoutError'].includes((error as Error)?.name)) throw new AppError('timeout', 'YouTube 媒体页面请求超时或已取消');
    throw new AppError('network_error', 'YouTube 媒体页面请求失败', { cause: error });
  }
}
