import { lookup } from 'node:dns/promises';
import { createWriteStream } from 'node:fs';
import { Transform, Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { AppError } from '../core/errors.js';
import type { Deadline } from '../core/deadline.js';
const hosts: Record<string, RegExp> = { bilibili: /(^|\.)(bilibili\.com|bilivideo\.(com|cn)|hdslb\.com|biliimg\.com)$/, youtube: /(^|\.)(youtube\.com|youtu\.be|googlevideo\.com|ytimg\.com)$/, douyin: /(^|\.)(douyin\.com|douyinvod\.com|bytecdn\.cn|byteimg\.com|douyinpic\.com|snssdk\.com|iesdouyin\.com)$/, xiaohongshu: /(^|\.)(xiaohongshu\.com|xhscdn\.com|xhslink\.com)$/, x: /(^|\.)(x\.com|twitter\.com|twimg\.com)$/, instagram: /(^|\.)(instagram\.com|cdninstagram\.com|fbcdn\.net)$/, reddit: /(^|\.)(reddit\.com|redd\.it|redditmedia\.com|redditstatic\.com)$/, zhihu: /(^|\.)(zhihu\.com|zhimg\.com)$/, local: /$a/ };
async function resourceURL(raw: string, platform: string, originalHttpPoster = false, signal?: AbortSignal): Promise<URL> {
    let u: URL;
    try {
        u = new URL(raw);
    }
    catch {
        throw new AppError('invalid_argument', '媒体 URL 无效');
    }
    const observedHttpPoster = originalHttpPoster && platform === 'xiaohongshu' && u.protocol === 'http:' && u.hostname === 'sns-webpic-qc.xhscdn.com' && !u.port;
    if (u.protocol !== 'https:' && !observedHttpPoster || u.username || u.password || u.port && u.port !== '443' || !hosts[platform]?.test(u.hostname))
        throw new AppError('unsupported', '媒体候选不在该平台已声明的 HTTPS 媒体域');
    if (signal?.aborted)
        throw new AppError('timeout', '图片读取已取消或超时');
    let abort: (() => void) | undefined;
    try {
        const pending = lookup(u.hostname, { all: true });
        // The poster budget stops waiting; the OS resolver may still finish later.
        const addresses = signal ? await Promise.race([pending, new Promise<never>((_, reject) => {
            abort = () => reject(new AppError('timeout', '图片读取已取消或超时'));
            signal.addEventListener('abort', abort, { once: true });
            if (signal.aborted) abort();
        })]) : await pending;
        if (!addresses.length || addresses.some(a => a.family === 4 ? /^(127\.|10\.|169\.254\.|192\.168\.|0\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a.address) : /^(::|fc|fd|fe[89ab])/i.test(a.address)))
            throw new AppError('unsupported', '媒体候选指向本地或私有网络');
        return u;
    } finally {
        if (abort) signal?.removeEventListener('abort', abort);
    }
}
export async function mediaURL(raw: string, platform: string): Promise<URL> {
    return resourceURL(raw, platform);
}
async function fetchResource(raw: string, platform: string, deadline: Deadline, signal: AbortSignal | undefined, maxBytes: number, filename?: string, poster = false): Promise<Buffer | number> {
    const active = AbortSignal.any([AbortSignal.timeout(poster ? Math.min(3000, deadline.remaining()) : deadline.remaining()), ...(signal ? [signal] : [])]);
    let url = await resourceURL(raw, platform, poster, poster ? active : undefined), response: Response | undefined;
    // Keep the one observed XHS source method; never retry with another header shape.
    const rangePoster = poster && url.protocol === 'http:';
    for (let hop = 0; hop <= 3; hop++) {
        try {
            response = await fetch(url, { redirect: 'manual', signal: active, ...poster ? { credentials: 'omit' as const } : {}, headers: rangePoster ? { Range: 'bytes=0-' + (maxBytes - 1) } : { 'user-agent': 'Mozilla/5.0', 'referer': platform === 'bilibili' ? 'https://www.bilibili.com/' : !poster && platform === 'douyin' ? 'https://www.douyin.com/' : url.origin + '/' } });
        }
        catch {
            throw new AppError(active.aborted ? 'timeout' : 'network_error', '预览流连接失败', { hint: '核对宿主代理或重新取得媒体候选' });
        }
        if ([301, 302, 303, 307, 308].includes(response.status)) {
            await response.body?.cancel();
            const next = response.headers.get('location');
            if (!next || hop === 3)
                throw new AppError('network_error', '媒体跳转超出预算');
            // The observed HTTP source is an initial-poster exception only.
            // Every redirect must pass the ordinary HTTPS platform policy.
            url = await resourceURL(new URL(next, url).href, platform, false, poster ? active : undefined);
            continue;
        }
        break;
    }
    if (!response?.ok || !response.body) {
        await response?.body?.cancel();
        const rawRetry = response?.headers.get('retry-after'), retry = rawRetry && /^\d+(?:\.\d+)?$/.test(rawRetry) ? Number(rawRetry) * 1000 : rawRetry ? Date.parse(rawRetry) - Date.now() : NaN;
        throw new AppError(response?.status === 429 ? 'rate_limited' : 'unsupported', '平台预览流不可读取（HTTP ' + response?.status + '）', { hint: '候选可能过期或有防盗链限制；重新抓取该条目后重试；媒体拒绝不表示账号失效', cause: { httpStatus: response?.status }, ...response?.status === 429 && Number.isFinite(retry) && retry >= 0 ? { retryAfterMs: retry } : {} });
    }
    const length = response.headers.get('content-length'), size = Number(length);
    if (size > maxBytes) {
        await response.body.cancel();
        throw new AppError('unsupported', '预览流超过本次字节预算');
    }
    let expectedPosterBytes: number | undefined;
    if (poster) {
        const encoding = response.headers.get('content-encoding');
        const identityEncoding = !encoding || encoding.trim().toLowerCase() === 'identity';
        if (!identityEncoding && (rangePoster || response.status === 206)) {
            await response.body.cancel();
            throw new AppError('unsupported', '图片响应编码无法按资源长度核验');
        }
        if (length !== null && (!/^\d+$/.test(length.trim()) || !Number.isSafeInteger(size) || size <= 0)) {
            await response.body.cancel();
            throw new AppError('parse_failed', '图片响应长度无效');
        }
        if (response.status === 206) {
            const range = response.headers.get('content-range')?.trim().match(/^bytes (\d+)-(\d+)\/(\d+)$/i);
            const start = Number(range?.[1]), end = Number(range?.[2]), total = Number(range?.[3]);
            if (!range || start !== 0 || !Number.isSafeInteger(end) || !Number.isSafeInteger(total) || total <= 0 || total > maxBytes || end !== total - 1 || length !== null && size !== total) {
                await response.body.cancel();
                throw new AppError('parse_failed', '图片部分响应未覆盖完整资源');
            }
            expectedPosterBytes = total;
        } else if (response.status === 200) {
            // Without Content-Length, normal EOF proves HTTP completion only;
            // format recognition stays in posters, and browser decoding is separate.
            expectedPosterBytes = identityEncoding && length !== null ? size : undefined;
        } else {
            await response.body.cancel();
            throw new AppError('unsupported', '图片响应不是完整主体或可核验的完整范围');
        }
    }
    let bytes = 0;
    const chunks: Buffer[] = [];
    const bound = new Transform({ transform(chunk: Buffer, _encoding, callback) { bytes += chunk.length; if (bytes > maxBytes)
            callback(new AppError('unsupported', '预览流超过本次字节预算'));
        else
            callback(null, chunk); } });
    const stream = Readable.fromWeb(response.body as any);
    if (filename) {
        await pipeline(stream, bound, createWriteStream(filename, { flags: 'wx', mode: 0o600 }), { signal: active });
        return bytes;
    }
    for await (const chunk of stream) {
        bytes += chunk.length;
        if (bytes > maxBytes) {
            stream.destroy();
            throw new AppError('unsupported', '媒体响应超过本次字节预算');
        }
        chunks.push(Buffer.from(chunk));
    }
    if (expectedPosterBytes !== undefined && bytes !== expectedPosterBytes)
        throw new AppError('parse_failed', '图片实际字节与完整资源长度不符');
    return Buffer.concat(chunks);
}
export async function fetchMedia(raw: string, platform: string, deadline: Deadline, signal: AbortSignal | undefined, maxBytes: number, filename?: string): Promise<Buffer | number> {
    return fetchResource(raw, platform, deadline, signal, maxBytes, filename);
}
/** Acquisition-time images only: the original XHS HTTP source is not a video/subtitle capability. */
export async function fetchPosterImage(raw: string, platform: string, deadline: Deadline, signal?: AbortSignal): Promise<Buffer> {
    return await fetchResource(raw, platform, deadline, signal, 4 * 1024 * 1024, undefined, true) as Buffer;
}
