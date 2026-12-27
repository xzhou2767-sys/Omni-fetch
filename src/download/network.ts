import { lookup } from 'node:dns/promises';
import { createWriteStream } from 'node:fs';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { AppError } from '../core/errors.js';
import { Deadline } from '../core/deadline.js';

const PLATFORM_MEDIA_HOSTS: Record<string, RegExp> = {
  bilibili: /(^|\.)(bilibili\.com|bilivideo\.(com|cn)|hdslb\.com|biliimg\.com)$/,
  youtube: /(^|\.)(youtube\.com|youtu\.be|googlevideo\.com|ytimg\.com)$/,
  douyin: /(^|\.)(douyin\.com|douyinvod\.com|bytecdn\.cn|byteimg\.com|douyinpic\.com|snssdk\.com|iesdouyin\.com)$/,
  xiaohongshu: /(^|\.)(xiaohongshu\.com|xhscdn\.com|xhslink\.com)$/,
  x: /(^|\.)(x\.com|twitter\.com|twimg\.com)$/,
  instagram: /(^|\.)(instagram\.com|cdninstagram\.com|fbcdn\.net)$/,
  reddit: /(^|\.)(reddit\.com|redd\.it|redditmedia\.com|redditstatic\.com)$/,
  zhihu: /(^|\.)(zhihu\.com|zhimg\.com|vzuu\.com)$/,
};

const SENSITIVE_QUERY_KEYS = /^(?:upsig|e|sign|auth_key|token|sig|cookie|authorization|x-amz-signature|x-oss-signature|key|expires)$/i;
const SENSITIVE_HEADER_KEYS = new Set(['cookie', 'authorization', 'proxy-authorization', 'x-csrf-token', 'x-xsrf-token']);

export type DnsLookupFn = (hostname: string) => Promise<{ address: string; family: number }[]>;

const defaultLookup: DnsLookupFn = (hostname) => lookup(hostname, { all: true });

export function isPrivateOrLoopbackIp(address: string, family: number): boolean {
  if (family === 4) {
    return /^(127\.|10\.|169\.254\.|192\.168\.|0\.|172\.(1[6-9]|2\d|3[01])\.)/.test(address);
  }
  const lower = address.toLowerCase();
  return lower === '::1' || lower === '::' || /^(::ffff:)?(127\.|10\.|169\.254\.|192\.168\.|0\.|172\.(1[6-9]|2\d|3[01])\.)/.test(lower) || /^(fc|fd|fe[89ab])/i.test(lower);
}

export function sanitizeUrlForLog(raw: string): string {
  try {
    const u = new URL(raw);
    const kept = new URLSearchParams();
    for (const [k, v] of u.searchParams.entries()) {
      if (SENSITIVE_QUERY_KEYS.test(k)) {
        kept.set(k, '[REDACTED]');
      } else {
        kept.set(k, v);
      }
    }
    const qs = kept.toString();
    return `${u.protocol}//${u.host}${u.pathname}${qs ? '?' + qs : ''}`;
  } catch {
    return '[invalid-url]';
  }
}

export function isAllowedDownloadUrlSync(raw: string, platform: string, allowXhsHttpImage = false): boolean {
  try {
    const u = new URL(raw);
    const hostPattern = PLATFORM_MEDIA_HOSTS[platform];
    if (!hostPattern) return false;
    const isObservedXhsHttp =
      allowXhsHttpImage &&
      platform === 'xiaohongshu' &&
      u.protocol === 'http:' &&
      /^sns-(?:webpic|video)-[a-z0-9-]+\.xhscdn\.com$/i.test(u.hostname) &&
      (!u.port || u.port === '80');
    if (
      (u.protocol !== 'https:' && !isObservedXhsHttp) ||
      u.username ||
      u.password ||
      (u.port && u.port !== '443' && !isObservedXhsHttp) ||
      !hostPattern.test(u.hostname)
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export async function validateDownloadUrl(
  raw: string,
  platform: string,
  options: { allowXhsHttpImage?: boolean; signal?: AbortSignal; dnsLookup?: DnsLookupFn } = {},
): Promise<URL> {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new AppError('invalid_argument', '媒体 URL 无效');
  }

  const hostPattern = PLATFORM_MEDIA_HOSTS[platform];
  if (!hostPattern) {
    throw new AppError('invalid_argument', `不支持的平台：${platform}`);
  }

  const isObservedXhsHttp =
    Boolean(options.allowXhsHttpImage) &&
    platform === 'xiaohongshu' &&
    u.protocol === 'http:' &&
    /^sns-(?:webpic|video)-[a-z0-9-]+\.xhscdn\.com$/i.test(u.hostname) &&
    (!u.port || u.port === '80');

  if (
    (u.protocol !== 'https:' && !isObservedXhsHttp) ||
    u.username ||
    u.password ||
    (u.port && u.port !== '443' && !isObservedXhsHttp) ||
    !hostPattern.test(u.hostname)
  ) {
    throw new AppError('unsupported', '媒体候选不在该平台已声明的 HTTPS 允许域或存在非法端口/凭据', {
      hint: `目标域=${u.hostname}`,
    });
  }

  if (options.signal?.aborted) {
    throw new AppError('timeout', '下载已取消或超时');
  }

  const lookupFn = options.dnsLookup ?? defaultLookup;
  let onAbort: (() => void) | undefined;
  try {
    const pending = lookupFn(u.hostname);
    const addresses = options.signal
      ? await Promise.race([
          pending,
          new Promise<never>((_, reject) => {
            onAbort = () => reject(new AppError('timeout', '下载已取消或超时'));
            options.signal!.addEventListener('abort', onAbort, { once: true });
            if (options.signal!.aborted) onAbort();
          }),
        ])
      : await pending;

    if (!addresses.length || addresses.some((a) => isPrivateOrLoopbackIp(a.address, a.family))) {
      throw new AppError('unsupported', '媒体候选指向本地回环或私有网络，已阻断（SSRF 防护）');
    }
    return u;
  } finally {
    if (onAbort) options.signal?.removeEventListener('abort', onAbort);
  }
}

export function normalizeHighQualityImageUrl(raw: string, platform: string): string {
  try {
    const u = new URL(raw);
    if (platform === 'x' && u.hostname === 'pbs.twimg.com' && u.pathname.startsWith('/media/')) {
      const extMatch = /\.([a-z0-9]+)$/i.exec(u.pathname);
      if (!u.searchParams.has('format') && extMatch?.[1]) {
        u.searchParams.set('format', extMatch[1].toLowerCase());
      }
      u.searchParams.set('name', 'orig');
      return u.toString();
    }
    if (platform === 'zhihu' && /(^|\.)zhimg\.com$/i.test(u.hostname)) {
      const rewritten = u.pathname.replace(
        /(\/v2-[a-z0-9]+)(?:_(?:720w|1440w|b|l|hd|qhd|s|xs|m|xl))?\.(jpg|jpeg|png|webp)$/i,
        '$1_r.$2',
      );
      if (rewritten !== u.pathname) {
        u.pathname = rewritten;
        return u.toString();
      }
    }
    return raw;
  } catch {
    return raw;
  }
}

export function sanitizeRequestHeaders(headers?: Record<string, string>): Record<string, string> {
  const clean: Record<string, string> = {};
  if (!headers) return clean;
  for (const [k, v] of Object.entries(headers)) {
    if (!SENSITIVE_HEADER_KEYS.has(k.toLowerCase())) {
      clean[k] = v;
    }
  }
  return clean;
}

export interface StreamDownloadOptions {
  platform: string;
  url: string;
  destFile: string;
  deadline: Deadline;
  signal?: AbortSignal;
  maxBytes?: number;
  rateLimitBytesPerSec?: number;
  maxRetries?: number;
  allowXhsHttpImage?: boolean;
  headers?: Record<string, string>;
  fetchImpl?: typeof fetch;
  dnsLookup?: DnsLookupFn;
  onBytes?: (downloaded: number, total?: number) => void;
}

export interface StreamDownloadOutcome {
  bytes: number;
  retries: number;
  finalUrl: string;
  contentType?: string;
}

function defaultReferer(platform: string, url: URL): string {
  if (platform === 'bilibili') return 'https://www.bilibili.com/';
  if (platform === 'douyin') return 'https://www.douyin.com/';
  if (platform === 'xiaohongshu') return 'https://www.xiaohongshu.com/';
  if (platform === 'zhihu') return 'https://www.zhihu.com/';
  return `${url.origin}/`;
}

function isRetryableStatus(status: number): boolean {
  return status === 500 || status === 502 || status === 503 || status === 504;
}

function isRetryableError(err: unknown): boolean {
  if (err instanceof AppError) {
    return err.code === 'network_error';
  }
  const code = (err as NodeJS.ErrnoException | undefined)?.code ?? '';
  return ['ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'EAI_AGAIN', 'ENOTFOUND'].includes(code);
}

async function sleepWithAbort(ms: number, deadline: Deadline, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return;
  const bounded = Math.min(ms, deadline.remaining());
  if (bounded <= 0) throw new AppError('timeout', '下载预算耗尽');
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, bounded);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new AppError('timeout', '下载已取消'));
    };
    if (signal?.aborted) {
      clearTimeout(timer);
      reject(new AppError('timeout', '下载已取消'));
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export async function downloadToFile(opts: StreamDownloadOptions): Promise<StreamDownloadOutcome> {
  const fetchFn = opts.fetchImpl ?? fetch;
  const maxBytes = opts.maxBytes ?? 2 * 1024 * 1024 * 1024; // 2 GiB safety ceiling
  const maxRetries = Math.max(0, Math.min(opts.maxRetries ?? 2, 5));
  const safeHeaders = sanitizeRequestHeaders(opts.headers);

  let retries = 0;
  for (let attempt = 0; ; attempt++) {
    const remaining = opts.deadline.remaining();
    const activeSignal = AbortSignal.any([
      AbortSignal.timeout(remaining),
      ...(opts.signal ? [opts.signal] : []),
    ]);

    try {
      let currentUrl = await validateDownloadUrl(opts.url, opts.platform, {
        allowXhsHttpImage: opts.allowXhsHttpImage,
        signal: activeSignal,
        dnsLookup: opts.dnsLookup,
      });

      let response: Response | undefined;
      for (let hop = 0; hop <= 5; hop++) {
        try {
          response = await fetchFn(currentUrl, {
            redirect: 'manual',
            credentials: 'omit',
            signal: activeSignal,
            headers: {
              'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
              'accept-encoding': 'identity',
              referer: defaultReferer(opts.platform, currentUrl),
              ...safeHeaders,
            },
          });
        } catch (err) {
          if (activeSignal.aborted) {
            throw new AppError('timeout', opts.signal?.aborted ? '下载已取消' : '下载超时');
          }
          throw new AppError('network_error', `媒体连接失败（${sanitizeUrlForLog(currentUrl.href)}）`, { cause: err });
        }

        if ([301, 302, 303, 307, 308].includes(response.status)) {
          await response.body?.cancel();
          const location = response.headers.get('location');
          if (!location || hop === 5) {
            throw new AppError('network_error', '媒体重定向次数超限或缺少 Location');
          }
          currentUrl = await validateDownloadUrl(new URL(location, currentUrl).href, opts.platform, {
            allowXhsHttpImage: false, // every redirect hop must pass strict HTTPS policy
            signal: activeSignal,
            dnsLookup: opts.dnsLookup,
          });
          continue;
        }
        break;
      }

      if (!response?.ok || !response.body) {
        const status = response?.status ?? 0;
        const rawRetry = response?.headers.get('retry-after');
        await response?.body?.cancel();
        if (status === 429) {
          const retryMs =
            rawRetry && /^\d+(?:\.\d+)?$/.test(rawRetry)
              ? Number(rawRetry) * 1000
              : rawRetry
                ? Math.max(0, Date.parse(rawRetry) - Date.now())
                : undefined;
          throw new AppError('rate_limited', '媒体下载触发平台限流（HTTP 429）', {
            ...(retryMs !== undefined && Number.isFinite(retryMs) ? { retryAfterMs: retryMs } : {}),
            hint: '请遵守冷却时间后重试',
          });
        }
        if (isRetryableStatus(status) && attempt < maxRetries) {
          retries++;
          await sleepWithAbort(Math.min(500 * 2 ** attempt, 3000), opts.deadline, opts.signal);
          continue;
        }
        throw new AppError(
          status === 401 || status === 403 ? 'unsupported' : status === 404 || status === 410 ? 'not_found' : 'network_error',
          `媒体下载失败（HTTP ${status}）`,
          {
            hint: status === 403 || status === 410 ? '媒体签名可能已过期或无访问权限，请重新解析后重试' : undefined,
          },
        );
      }

      const contentEncoding = response.headers.get('content-encoding')?.trim().toLowerCase();
      const isCompressedWire = Boolean(contentEncoding && contentEncoding !== 'identity');
      const contentLengthHeader = response.headers.get('content-length');
      const declaredLength =
        !isCompressedWire && contentLengthHeader && /^\d+$/.test(contentLengthHeader)
          ? Number(contentLengthHeader)
          : undefined;
      if (declaredLength !== undefined && declaredLength > maxBytes) {
        await response.body.cancel();
        throw new AppError('unsupported', '媒体文件大小超过本次下载上限');
      }

      let downloaded = 0;
      const startedAt = Date.now();
      const rateLimit = opts.rateLimitBytesPerSec && opts.rateLimitBytesPerSec > 0 ? opts.rateLimitBytesPerSec : undefined;

      const limiter = new Transform({
        async transform(chunk: Buffer, _encoding, callback) {
          try {
            downloaded += chunk.length;
            if (downloaded > maxBytes) {
              callback(new AppError('unsupported', '媒体流字节数超过本次下载上限'));
              return;
            }
            if (rateLimit) {
              const expectedElapsedMs = (downloaded / rateLimit) * 1000;
              const actualElapsedMs = Date.now() - startedAt;
              if (expectedElapsedMs > actualElapsedMs + 10) {
                await sleepWithAbort(expectedElapsedMs - actualElapsedMs, opts.deadline, activeSignal);
              }
            }
            opts.onBytes?.(downloaded, declaredLength);
            callback(null, chunk);
          } catch (err) {
            callback(err instanceof Error ? err : new Error(String(err)));
          }
        },
      });

      const webStream = Readable.fromWeb(response.body as any);
      await pipeline(webStream, limiter, createWriteStream(opts.destFile, { flags: 'w', mode: 0o600 }), {
        signal: activeSignal,
      });

      if (declaredLength !== undefined && downloaded !== declaredLength) {
        throw new AppError('network_error', `媒体下载不完整（预期 ${declaredLength} 字节，实收 ${downloaded} 字节）`);
      }

      return {
        bytes: downloaded,
        retries,
        finalUrl: currentUrl.href,
        ...(response.headers.get('content-type') ? { contentType: response.headers.get('content-type')! } : {}),
      };
    } catch (err) {
      await unlink(opts.destFile).catch(() => {});
      if (opts.signal?.aborted) {
        throw new AppError('timeout', '下载已取消');
      }
      if (attempt < maxRetries && isRetryableError(err)) {
        retries++;
        await sleepWithAbort(Math.min(500 * 2 ** attempt, 3000), opts.deadline, opts.signal);
        continue;
      }
      throw err;
    }
  }
}

export interface HlsDownloadOptions {
  platform: string;
  url: string;
  stagingHlsDir: string;
  deadline: Deadline;
  signal?: AbortSignal;
  maxBytes?: number;
  maxSegments?: number;
  rateLimitBytesPerSec?: number;
  maxRetries?: number;
  headers?: Record<string, string>;
  fetchImpl?: typeof fetch;
  dnsLookup?: DnsLookupFn;
  onProgress?: (downloadedSegments: number, totalSegments: number, bytesDownloaded: number) => void;
}

export interface HlsDownloadOutcome {
  localPlaylistPath: string;
  localAudioPlaylistPath?: string;
  segmentCount: number;
  bytes: number;
  retries: number;
}

const HLS_PLAYLIST_MAX_BYTES = 2 * 1024 * 1024;

function parseMasterSelection(text: string, baseUrl: string): { videoUrl: string | null; audioUrl: string | null } {
  const lines = text.split(/\r?\n/).map((l) => l.trim());
  const audioByGroup = new Map<string, string>();
  let fallbackAudio: string | null = null;
  for (const line of lines) {
    if (!line.startsWith('#EXT-X-MEDIA:') || !/TYPE=AUDIO(?:,|$)/i.test(line)) continue;
    const uriMatch = /URI="([^"]+)"/i.exec(line);
    if (!uriMatch?.[1]) continue;
    const abs = new URL(uriMatch[1], baseUrl).href;
    const groupMatch = /GROUP-ID="([^"]+)"/i.exec(line);
    if (groupMatch?.[1] && (!audioByGroup.has(groupMatch[1]) || /DEFAULT=YES/i.test(line))) {
      audioByGroup.set(groupMatch[1], abs);
    }
    if (!fallbackAudio || /DEFAULT=YES/i.test(line)) fallbackAudio = abs;
  }

  let bestUrl: string | null = null;
  let bestGroup: string | null = null;
  let bestBandwidth = -1;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line.startsWith('#EXT-X-STREAM-INF:')) continue;
    const bwMatch = /BANDWIDTH=(\d+)/i.exec(line);
    const bw = bwMatch ? Number(bwMatch[1]) : 0;
    const audioGroupMatch = /AUDIO="([^"]+)"/i.exec(line);
    for (let j = i + 1; j < lines.length; j++) {
      const next = lines[j]!;
      if (!next || next.startsWith('#')) continue;
      if (bw >= bestBandwidth) {
        bestBandwidth = bw;
        bestUrl = new URL(next, baseUrl).href;
        bestGroup = audioGroupMatch?.[1] ?? null;
      }
      i = j;
      break;
    }
  }
  const audioUrl = (bestGroup ? audioByGroup.get(bestGroup) : null) ?? fallbackAudio;
  return { videoUrl: bestUrl, audioUrl };
}

/**
 * Controlled Node-side HLS fetcher:
 * Validates master playlist, variant playlist, init map, and EVERY segment URL
 * against R3 platform domain allowlist + DNS SSRF checks + rate limit + budget,
 * writing a local-only playlist for offline `ffmpeg -protocol_whitelist file`.
 */
export async function downloadHlsToLocalPlaylist(opts: HlsDownloadOptions): Promise<HlsDownloadOutcome> {
  const maxBytes = opts.maxBytes ?? 2 * 1024 * 1024 * 1024;
  const maxSegments = opts.maxSegments ?? 2000;
  await mkdir(opts.stagingHlsDir, { recursive: true });

  let totalBytes = 0;
  let totalRetries = 0;

  const fetchPlaylistText = async (playlistUrl: string, tag: string): Promise<{ text: string; finalUrl: string }> => {
    const dest = path.join(opts.stagingHlsDir, `${tag}.m3u8`);
    const out = await downloadToFile({
      platform: opts.platform,
      url: playlistUrl,
      destFile: dest,
      deadline: opts.deadline,
      signal: opts.signal,
      maxBytes: Math.min(HLS_PLAYLIST_MAX_BYTES, Math.max(1024, maxBytes - totalBytes)),
      rateLimitBytesPerSec: opts.rateLimitBytesPerSec,
      maxRetries: opts.maxRetries,
      headers: opts.headers,
      fetchImpl: opts.fetchImpl,
      dnsLookup: opts.dnsLookup,
    });
    totalBytes += out.bytes;
    totalRetries += out.retries;
    const text = await readFile(dest, 'utf8');
    await unlink(dest).catch(() => {});
    if (!text.includes('#EXTM3U')) {
      throw new AppError('parse_failed', 'HLS 清单格式无效（缺少 #EXTM3U 头）');
    }
    return { text, finalUrl: out.finalUrl };
  };

  let mediaPlaylist = await fetchPlaylistText(opts.url, 'entry');
  let audioPlaylistUrl: string | null = null;
  if (mediaPlaylist.text.includes('#EXT-X-STREAM-INF:')) {
    const selected = parseMasterSelection(mediaPlaylist.text, mediaPlaylist.finalUrl);
    if (!selected.videoUrl) {
      throw new AppError('parse_failed', 'HLS 主清单未找到有效码率变体');
    }
    audioPlaylistUrl = selected.audioUrl;
    mediaPlaylist = await fetchPlaylistText(selected.videoUrl, 'variant');
  }

  const downloadMediaTrack = async (
    playlist: { text: string; finalUrl: string },
    trackDir: string,
    playlistFilename: string,
    reportProgress: boolean,
  ): Promise<{ localPath: string; segmentCount: number }> => {
    await mkdir(trackDir, { recursive: true });
    const lines = playlist.text.split(/\r?\n/);
    const segmentUrls: { lineIndex: number; url: string; ext: string }[] = [];
    const mapEntries: { lineIndex: number; url: string; rawLine: string }[] = [];

    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i]!.trim();
      if (!trimmed) continue;
      if (trimmed.startsWith('#EXT-X-KEY:')) {
        if (!/METHOD=NONE(?:,|$)/i.test(trimmed)) {
          throw new AppError('unsupported', '检测到加密或 DRM 保护的 HLS 流（#EXT-X-KEY），不在 F11 支持范围');
        }
        continue;
      }
      if (trimmed.startsWith('#EXT-X-MAP:')) {
        const uriMatch = /URI="([^"]+)"/i.exec(trimmed);
        if (!uriMatch?.[1]) {
          throw new AppError('parse_failed', 'HLS #EXT-X-MAP 缺少 URI');
        }
        const absUrl = new URL(uriMatch[1], playlist.finalUrl).href;
        await validateDownloadUrl(absUrl, opts.platform, { signal: opts.signal, dnsLookup: opts.dnsLookup });
        mapEntries.push({ lineIndex: i, url: absUrl, rawLine: trimmed });
        continue;
      }
      if (trimmed.startsWith('#')) continue;
      const absUrl = new URL(trimmed, playlist.finalUrl).href;
      await validateDownloadUrl(absUrl, opts.platform, { signal: opts.signal, dnsLookup: opts.dnsLookup });
      const pathname = new URL(absUrl).pathname;
      const extMatch = /\.([a-z0-9]{2,5})$/i.exec(pathname);
      const ext = extMatch?.[1]?.toLowerCase() ?? 'ts';
      segmentUrls.push({ lineIndex: i, url: absUrl, ext: ['ts', 'm4s', 'mp4', 'aac', 'm4a'].includes(ext) ? ext : 'ts' });
    }

    if (segmentUrls.length === 0) {
      throw new AppError('parse_failed', 'HLS 清单未包含可下载的媒体分片');
    }
    if (segmentUrls.length > maxSegments) {
      throw new AppError('unsupported', `HLS 分片数量（${segmentUrls.length}）超过安全上限（${maxSegments}）`);
    }

    const rewritten = [...lines];
    for (let i = 0; i < mapEntries.length; i++) {
      const entry = mapEntries[i]!;
      const localName = `init-${i}.mp4`;
      const dest = path.join(trackDir, localName);
      const out = await downloadToFile({
        platform: opts.platform,
        url: entry.url,
        destFile: dest,
        deadline: opts.deadline,
        signal: opts.signal,
        maxBytes: Math.max(1, maxBytes - totalBytes),
        rateLimitBytesPerSec: opts.rateLimitBytesPerSec,
        maxRetries: opts.maxRetries,
        headers: opts.headers,
        fetchImpl: opts.fetchImpl,
        dnsLookup: opts.dnsLookup,
      });
      totalBytes += out.bytes;
      totalRetries += out.retries;
      rewritten[entry.lineIndex] = entry.rawLine.replace(/URI="[^"]+"/i, `URI="${localName}"`);
    }

    for (let i = 0; i < segmentUrls.length; i++) {
      const seg = segmentUrls[i]!;
      const localName = `seg-${String(i + 1).padStart(5, '0')}.${seg.ext}`;
      const dest = path.join(trackDir, localName);
      const out = await downloadToFile({
        platform: opts.platform,
        url: seg.url,
        destFile: dest,
        deadline: opts.deadline,
        signal: opts.signal,
        maxBytes: Math.max(1, maxBytes - totalBytes),
        rateLimitBytesPerSec: opts.rateLimitBytesPerSec,
        maxRetries: opts.maxRetries,
        headers: opts.headers,
        fetchImpl: opts.fetchImpl,
        dnsLookup: opts.dnsLookup,
      });
      totalBytes += out.bytes;
      totalRetries += out.retries;
      rewritten[seg.lineIndex] = localName;
      if (reportProgress) opts.onProgress?.(i + 1, segmentUrls.length, totalBytes);
    }

    const localPath = path.join(trackDir, playlistFilename);
    await writeFile(localPath, rewritten.join('\n'), { flag: 'w', mode: 0o600 });
    return { localPath, segmentCount: segmentUrls.length };
  };

  const videoTrack = await downloadMediaTrack(mediaPlaylist, opts.stagingHlsDir, 'local.m3u8', true);
  let localAudioPlaylistPath: string | undefined;
  let totalSegments = videoTrack.segmentCount;
  if (audioPlaylistUrl) {
    const audioPlaylist = await fetchPlaylistText(audioPlaylistUrl, 'audio-variant');
    const audioTrack = await downloadMediaTrack(
      audioPlaylist,
      path.join(opts.stagingHlsDir, 'audio'),
      'local-audio.m3u8',
      false,
    );
    localAudioPlaylistPath = audioTrack.localPath;
    totalSegments += audioTrack.segmentCount;
  }

  return {
    localPlaylistPath: videoTrack.localPath,
    ...(localAudioPlaylistPath ? { localAudioPlaylistPath } : {}),
    segmentCount: totalSegments,
    bytes: totalBytes,
    retries: totalRetries,
  };
}
