import { mkdir, mkdtemp, readdir, lstat, readFile, writeFile, rename, rm, copyFile, unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { config } from '../core/config.js';
import { Deadline } from '../core/deadline.js';
import { AppError } from '../core/errors.js';
import { safePath, atomicJson, readJson, opsLock, processAlive } from '../core/ops-storage.js';
import { mediaKey, sourceKey, readSource, recordWorkbench, readBatches } from '../workbench/store.js';
import type { WorkRef, MediaSourceRecord } from '../workbench/types.js';
import { runProcess, decoders } from './process.js';
import { fetchMedia, mediaURL } from './network.js';
import { withOpsTask } from '../core/ops-audit.js';
import { dispatchOperation } from '../core/admission.js';
import { localFile, localPath } from './files.js';
export const PREVIEW_TTL = 24 * 60 * 60 * 1000, PREVIEW_CAPACITY = 1024 * 1024 * 1024, PREVIEW_MAX_BYTES = 512 * 1024 * 1024;
export interface Cue {
    start: number;
    end: number;
    text: string;
    nativeEnd?: number;
    endClippedToInput?: true;
}
export interface BilibiliMediaBinding {
    bvid: string;
    cid: number;
    account: string;
    identity: 'managed';
}
export interface Preview {
    version: 1;
    owner: 'omni-video-preview-v2';
    key: string;
    ref: WorkRef;
    directory: string;
    localFileId?: string;
    mediaBinding?: BilibiliMediaBinding;
    media: string;
    bytes: number;
    duration: number;
    width: number;
    height: number;
    createdAt: string;
    lastAccess: number;
    expiresAt: number;
    overview: string;
    frames: {
        file: string;
        seconds: number;
    }[];
    subtitles: {
        status: 'available' | 'missing';
        source: string;
        cues: Cue[];
        verification?: { scheme: 'bvid-cid-v1'; bvid: string; cid: number; account: string; identity: 'managed' };
        automatic?: boolean;
        error?: {
            code: string;
            message: string;
        };
    };
    asr?: {
        backend: string;
        language: string;
        elapsedMs: number;
        cues: Cue[];
    };
}
export interface PreviewInput extends WorkRef {
    file?: string;
    subtitleFile?: string;
    account?: string;
    identity?: string;
    count?: number;
    timeoutMs?: number;
    maxBytes?: number;
    signal?: AbortSignal;
}
const pending = new Map<string, Promise<Preview>>(), active = new Set<string>();
export const videoCounters = { networkRequests: 0, decoderRuns: 0 };
const formats = 'mov,matroska,webm,avi,mpegts,wav,mp3,flac,ogg';
const localFlags = ['-protocol_whitelist', 'file,pipe', '-format_whitelist', formats];
const canonicalPage = (ref: WorkRef) => { const id = encodeURIComponent(ref.id); switch (ref.platform) {
    case 'bilibili': return /^BV[A-Za-z0-9]+$/.test(ref.id) ? 'https://www.bilibili.com/video/' + id : undefined;
    case 'youtube': return /^[A-Za-z0-9_-]{11}$/.test(ref.id) ? 'https://www.youtube.com/watch?v=' + id : undefined;
    case 'douyin': return /^\d+$/.test(ref.id) ? 'https://www.douyin.com/video/' + id : undefined;
    case 'x': return /^\d+$/.test(ref.id) ? 'https://x.com/i/status/' + id : undefined;
    case 'instagram': return /^[A-Za-z0-9_-]{5,40}$/.test(ref.id) ? 'https://www.instagram.com/p/' + id + '/' : undefined;
    case 'reddit': return /^(t3_)?[a-z0-9]+$/.test(ref.id) ? 'https://www.reddit.com/comments/' + id.replace(/^t3_/, '') : undefined;
    case 'xiaohongshu': return /^[a-f0-9]{24}$/.test(ref.id) ? 'https://www.xiaohongshu.com/explore/' + id : undefined;
    default: return undefined;
} };
async function rawPreviewStatus(ref: WorkRef, root = config.dataDir): Promise<Preview | null> {
    const key = mediaKey(ref), entry = await readJson<Preview | null>(root, path.join('cache/video-preview', key, 'manifest.json'), () => null);
    if (!entry || entry.owner !== 'omni-video-preview-v2' || entry.version !== 1 || entry.key !== key || entry.expiresAt <= Date.now())
        return null;
    if (entry.directory !== key || entry.ref.platform !== ref.platform || entry.ref.id !== ref.id || !Number.isFinite(entry.duration) || entry.duration <= 0 || !Number.isFinite(entry.bytes) || entry.bytes <= 0 || !/^preview\.(mp4|webm)$/.test(entry.media) || !/^overview\.jpg$/.test(entry.overview))
        throw new AppError('internal', '预览缓存记录无效');
    for (const file of [entry.media, entry.overview, ...entry.frames.map(f => f.file)]) {
        if (!/^(preview\.(mp4|webm)|overview\.jpg|frame-\d+\.jpg)$/.test(file))
            throw new AppError('internal', '预览缓存文件名无效');
        const p = await safePath(root, path.join('cache/video-preview', key, file));
        if (!(await lstat(p)).isFile())
            return null;
    }
    return entry;
}
// Read-only callers (including panel GET and ASR's initial check) must never
// receive legacy cues whose relation to the cached media cannot be proved.
export async function previewStatus(ref: WorkRef, root = config.dataDir): Promise<Preview | null> {
    const entry = await rawPreviewStatus(ref, root);
    if (entry?.ref.platform === 'bilibili' && entry.subtitles.source === 'bilibili-existing' && !verifiedBilibiliSubtitleBinding(entry))
        entry.subtitles = unverifiableBilibiliSubtitles();
    return entry;
}
async function decode(args: string[], deadline: Deadline, signal?: AbortSignal) { videoCounters.decoderRuns++; return runProcess('ffmpeg', ['-hide_banner', '-nostdin', '-y', '-threads', '4', ...args], deadline, signal); }
// A container may continue playing audio after its video track ends. Only
// the frame grid uses this bound; Preview.duration remains the full container.
function videoDurationBound(video: any, duration: number): number {
    const direct = Number(video.duration);
    const timeBase = typeof video.time_base === 'string' ? video.time_base.match(/^(\d+)\/(\d+)$/) : null;
    const ticks = Number(video.duration_ts);
    const tickDuration = timeBase && Number(timeBase[2]) > 0 ? ticks * Number(timeBase[1]) / Number(timeBase[2]) : NaN;
    const tag = typeof video.tags?.DURATION === 'string' ? video.tags.DURATION.trim().match(/^(\d{1,2}):([0-5]\d):([0-5]\d(?:\.\d{1,9})?)$/) : null;
    const tagDuration = tag ? Number(tag[1]) * 3600 + Number(tag[2]) * 60 + Number(tag[3]) : NaN;
    const videoDuration = [direct, tickDuration, tagDuration].find(value => Number.isFinite(value) && value > 0 && value <= 24 * 3600);
    return Math.min(duration, videoDuration ?? duration);
}
async function probe(file: string, deadline: Deadline, signal?: AbortSignal) {
    const result = await runProcess('ffprobe', ['-v', 'error', ...localFlags, '-show_streams', '-show_format', '-of', 'json', file], deadline, signal);
    let p: any;
    try { p = JSON.parse(result.stdout.toString()); }
    catch { throw new AppError('parse_failed', 'FFprobe 未返回有效媒体信息'); }
    const video = p.streams?.find((s: any) => s.codec_type === 'video');
    const duration = Number(p.format?.duration ?? video?.duration);
    if (!video || !Number.isFinite(duration) || duration <= 0 || duration > 24 * 3600)
        throw new AppError('unsupported', '媒体没有可解码视频或有效全片时长');
    const [num, den] = String(video.avg_frame_rate ?? video.r_frame_rate ?? '25/1').split('/').map(Number);
    const fps = num && den ? num / den : 25;
    return { duration, videoDuration: videoDurationBound(video, duration), fps, width: Number(video.width), height: Number(video.height), codec: String(video.codec_name), epoch: Number(video.start_time ?? p.format?.start_time ?? 0), streams: p.streams as any[] };
}
async function resolveSources(ref: PreviewInput, root: string, deadline: Deadline, signal?: AbortSignal): Promise<MediaSourceRecord | null> {
    const prior = await readSource(ref, root, ref.account ?? 'default', ref.identity);
    if (prior?.videos.length)
        return prior;
    if (ref.platform === 'local' || ref.platform === 'zhihu')
        return prior;
    const identity = ref.identity ?? prior?.identity, normalIdentity = ['youtube', 'douyin', 'instagram'].includes(ref.platform) ? 'anonymous' : 'managed';
    if (identity && identity !== 'unknown' && identity !== normalIdentity)
        throw new AppError('unsupported', '所选来源身份没有可复用的媒体候选', { hint: '请在同一原批次身份下重新取得媒体；不会静默切换到该平台默认身份' });
    // Use the same ordinary production CLI and root; its own platform admission and identity rules apply.
    const args = [path.join(config.repoRoot, 'dist/cli/index.js'), 'sources', ref.id, '--platform', ref.platform, '--contract-version', '2', '--timeout', String(Math.min(30000, deadline.remaining()))];
    if (ref.account && ref.account !== 'default')
        args.push('--account', ref.account);
    const result = await runProcess(process.execPath, args, deadline, signal, { maxBytes: 8 * 1024 * 1024, env: { OMNI_DATA_DIR: root }, acceptExitCodes: [0, 1, 2] });
    let value: any;
    try {
        value = JSON.parse(result.stdout.toString());
    }
    catch {
        throw new AppError('parse_failed', '媒体解析入口未返回 JSON');
    }
    if (value?.code)
        throw new AppError(value.code, value.message ?? '平台媒体解析失败');
    if (!await readSource(ref, root, ref.account ?? 'default', identity && identity !== 'unknown' ? identity : undefined))
        await recordWorkbench(value, { operation: 'resolve_media', platform: ref.platform, account: ref.account, identity: normalIdentity }, root);
    return readSource(ref, root, ref.account ?? 'default', identity && identity !== 'unknown' ? identity : undefined);
}
async function download(raw: string, platform: string, file: string, deadline: Deadline, signal: AbortSignal | undefined, maxBytes: number, root: string, account = 'default', identity = 'unknown') { videoCounters.networkRequests++; await withOpsTask({ platform, operation: 'resolve_media', dataDir: root, account, identity, budgetMs: deadline.remaining(), signal, independent: true }, () => dispatchOperation(platform, 'resolve_media', deadline, signal, () => fetchMedia(raw, platform, deadline, signal, maxBytes, file))); }
export function parseCues(body: string, format: string): Cue[] {
    if (format === 'json3') {
        const j = JSON.parse(body);
        return (j.events ?? []).filter((e: any) => Number.isFinite(e.tStartMs) && Array.isArray(e.segs)).map((e: any) => ({ start: e.tStartMs / 1000, end: (e.tStartMs + (e.dDurationMs ?? 0)) / 1000, text: e.segs.map((s: any) => s.utf8 ?? '').join('') })).filter((c: Cue) => c.end > c.start);
    }
    if (format === 'bilibili-json') {
        const j = JSON.parse(body);
        return (j.body ?? []).filter((c: any) => Number.isFinite(c.from) && Number.isFinite(c.to) && c.to > c.from && typeof c.content === 'string').map((c: any) => ({ start: c.from, end: c.to, text: c.content }));
    }
    const clock = (s: string) => s.split(':').reduce((n, v) => n * 60 + Number(v.replace(',', '.')), 0), cues: Cue[] = [];
    for (const block of body.replace(/\r/g, '').trimEnd().split(/\n\s*\n/)) {
        const lines = block.split('\n'), i = lines.findIndex(l => l.includes('-->'));
        if (i < 0)
            continue;
        const m = lines[i]!.match(/(\d{1,3}:\d\d(?::\d\d)?[.,]\d{3})\s+-->\s+(\d{1,3}:\d\d(?::\d\d)?[.,]\d{3})/);
        if (!m)
            throw new AppError('parse_failed', '字幕时间记录无效');
        const start = clock(m[1]!), end = clock(m[2]!);
        if (end <= start)
            throw new AppError('parse_failed', '字幕时间范围无效');
        cues.push({ start, end, text: lines.slice(i + 1).join('\n').replace(/<[^>]*>/g, '') });
    }
    return cues.slice(0, 10000);
}
async function externalSubtitles(file: string): Promise<Preview['subtitles']> { const f = await localFile(file, 2 * 1024 * 1024), format = path.extname(f.path).slice(1).toLowerCase(); if (!['srt', 'vtt', 'json3'].includes(format))
    throw new AppError('invalid_argument', '外部字幕须为本机 SRT/VTT/JSON3 普通文件'); const cues = parseCues(await readFile(f.path, 'utf8'), format); if (!cues.length)
    throw new AppError('parse_failed', '外部字幕没有有效时间句段'); return { status: 'available', source: 'caller-external-' + format, cues }; }
async function subtitles(file: string, streams: any[], source: MediaSourceRecord | null, dir: string, deadline: Deadline, signal: AbortSignal | undefined, root: string, platformDirectoryOnly = false): Promise<Preview['subtitles']> {
    const embedded = platformDirectoryOnly ? undefined : streams.find(s => s.codec_type === 'subtitle' && ['subrip', 'webvtt', 'ass', 'ssa', 'mov_text'].includes(s.codec_name));
    if (embedded) {
        const f = path.join(dir, 'existing.vtt');
        await decode([...localFlags, '-i', file, '-map', '0:' + embedded.index, '-c:s', 'webvtt', f], deadline, signal);
        if ((await lstat(f)).size > 2 * 1024 * 1024)
            throw new AppError('unsupported', '内嵌字幕超过读取预算');
        const cues = parseCues(await readFile(f, 'utf8'), 'vtt');
        return { status: cues.length ? 'available' : 'missing', source: 'embedded', cues };
    }
    const names = platformDirectoryOnly ? [] : await readdir(dir);
    const external = names.find(n => /\.(srt|vtt|json3)$/.test(n));
    if (external) {
        if ((await lstat(path.join(dir, external))).size > 2 * 1024 * 1024)
            throw new AppError('unsupported', '平台已有字幕超过读取预算');
        const cues = parseCues(await readFile(path.join(dir, external), 'utf8'), external.split('.').pop()!);
        return { status: cues.length ? 'available' : 'missing', source: 'existing-platform-subtitle', cues };
    }
    for (const track of platformDirectoryOnly || source?.ref.platform === 'bilibili' ? [] : source?.subtitles.slice(0, 1) ?? []) {
        videoCounters.networkRequests++;
        const b = await withOpsTask({ platform: source!.ref.platform, operation: 'resolve_media', dataDir: root, account: source!.account, identity: source!.identity, budgetMs: deadline.remaining(), signal, independent: true }, () => dispatchOperation(source!.ref.platform, 'resolve_media', deadline, signal, () => fetchMedia(track.url, source!.ref.platform, deadline, signal, 2 * 1024 * 1024))) as Buffer;
        const cues = parseCues(b.toString('utf8'), track.format);
        return { status: cues.length ? 'available' : 'missing', source: 'platform', cues };
    }
    if (source && ['bilibili', 'youtube'].includes(source.ref.platform))
        try {
            const binding = bilibiliMediaBinding(source);
            if (source.ref.platform === 'bilibili' && !binding)
                return unverifiableBilibiliSubtitles();
            const args = [path.join(config.repoRoot, 'dist/video/subtitle-probe.js'), '--platform', source.ref.platform, '--id', source.ref.id, '--account', source.account, '--timeout', String(Math.min(20000, deadline.remaining())), ...(source.cid ? ['--cid', String(source.cid)] : [])];
            videoCounters.networkRequests++;
            const response = await runProcess(process.execPath, args, deadline, signal, { env: { OMNI_DATA_DIR: root }, acceptExitCodes: [0, 1], maxBytes: 2 * 1024 * 1024 });
            const result = JSON.parse(response.stdout.toString());
            if (result.code)
                return { status: 'missing', source: 'platform-subtitles-unavailable', cues: [], error: { code: result.code, message: result.message } };
            if (source.ref.platform === 'bilibili' && !verificationMatches(result.verification, binding))
                return unverifiableBilibiliSubtitles();
            return result;
        }
        catch (e) {
            if (signal?.aborted)
                throw e;
            return { status: 'missing', source: 'platform-subtitles-unavailable', cues: [], error: { code: e instanceof AppError ? e.code : 'parse_failed', message: '已有字幕未能在本次预算内核验' } };
        }
    return { status: 'missing', source: 'not-observed', cues: [] };
}
function manifestCandidate(raw: string): boolean {
    try { return /\.(m3u8|mpd)$/i.test(new URL(raw).pathname); }
    catch { return false; } // Malformed URLs still go through mediaURL admission.
}
async function admissibleMediaCandidate(raw: string, platform: string, deadline: Deadline, signal?: AbortSignal): Promise<boolean> {
    deadline.remaining();
    if (signal?.aborted)
        throw new AppError('timeout', '预览媒体准入已取消');
    const active = AbortSignal.any([AbortSignal.timeout(deadline.remaining()), ...(signal ? [signal] : [])]);
    let abort!: () => void;
    const aborted = new Promise<never>((_, reject) => {
        abort = () => reject(new AppError('timeout', signal?.aborted ? '预览媒体准入已取消' : '预览媒体准入超时'));
        active.addEventListener('abort', abort, { once: true });
        if (active.aborted)
            abort();
    });
    try {
        await Promise.race([mediaURL(raw, platform), aborted]);
        deadline.remaining();
        if (signal?.aborted)
            throw new AppError('timeout', '预览媒体准入已取消');
        return true;
    }
    catch (error) {
        if (active.aborted)
            throw new AppError('timeout', signal?.aborted ? '预览媒体准入已取消' : '预览媒体准入超时');
        deadline.remaining();
        if (error instanceof AppError && ['invalid_argument', 'unsupported'].includes(error.code))
            return false;
        throw error;
    }
    finally {
        active.removeEventListener('abort', abort);
    }
}
async function acquire(input: PreviewInput, root: string, dir: string, deadline: Deadline, maxBytes: number): Promise<{ file: string; source: MediaSourceRecord | null }> {
    if (input.file) {
        const before = await localFile(input.file, maxBytes), to = path.join(dir, 'input.media');
        await copyFile(before.path, to);
        if ((await localFile(input.file, maxBytes)).id !== before.id)
            throw new AppError('unsupported', '本地源文件在复制中发生变化，请在文件稳定后重试');
        return { file: to, source: null };
    }
    let source: MediaSourceRecord | null;
    try {
        source = await resolveSources(input, root, deadline, input.signal);
    }
    catch (e) {
        if (input.platform !== 'youtube' || input.identity === 'managed' || !(e instanceof AppError) || !['unsupported', 'parse_failed', 'network_error'].includes(e.code))
            throw e;
        source = await readSource(input, root, input.account ?? 'default', 'anonymous');
    }
    // Inspect the saved candidates only; no HTTP is sent until one complete
    // video/audio combination passes the existing URL and DNS admission.
    // Direct 480p candidates may be portrait. Use the same variant's short
    // side when both dimensions are known; retain the old height-only rule.
    const resolution = (v: MediaSourceRecord['videos'][number]) => typeof v.width === 'number' && Number.isFinite(v.width) && v.width > 0 && typeof v.height === 'number' && Number.isFinite(v.height) && v.height > 0 ? Math.min(v.width, v.height) : v.height;
    const choices = (source?.videos ?? []).slice(0, 32).filter(v => resolution(v) === undefined || resolution(v)! <= 480).sort((a, b) => (resolution(b) ?? 0) - (resolution(a) ?? 0));
    let selected: { video: MediaSourceRecord['videos'][number]; audio?: string } | undefined;
    let audioChecked = false, missingAudio = false, skippedManifest = false;
    let admittedAudio: string | undefined;
    for (const candidate of choices) {
        if (manifestCandidate(candidate.url)) {
            skippedManifest = true;
            continue;
        }
        if (!await admissibleMediaCandidate(candidate.url, input.platform, deadline, input.signal))
            continue;
        if (candidate.kind === 'dash') {
            if (!audioChecked) {
                audioChecked = true;
                for (const raw of (source?.audios ?? []).slice(0, 16)) {
                    if (await admissibleMediaCandidate(raw, input.platform, deadline, input.signal)) {
                        admittedAudio = raw;
                        break;
                    }
                }
            }
            if (!admittedAudio) {
                missingAudio = true;
                continue;
            }
        }
        selected = { video: candidate, ...(candidate.kind === 'dash' ? { audio: admittedAudio! } : {}) };
        break;
    }
    if (selected) {
        try {
            const to = path.join(dir, 'input.media');
            // fetchMedia still rechecks the initial URL and every redirect.
            await download(selected.video.url, input.platform, to, deadline, input.signal, maxBytes, root, source?.account, source?.identity);
            if (selected.audio) {
                const audio = path.join(dir, 'audio.media');
                await download(selected.audio, input.platform, audio, deadline, input.signal, Math.min(maxBytes, 64 * 1024 * 1024), root, source?.account, source?.identity);
                const merged = path.join(dir, 'merged.mp4');
                await decode([...localFlags, '-i', to, ...localFlags, '-i', audio, '-map', '0:v:0', '-map', '1:a:0', '-c', 'copy', merged], deadline, input.signal);
                return { file: merged, source };
            }
            return { file: to, source };
        }
        catch (error) {
            // R2 already allows one controlled same-anonymous YouTube route
            // when its direct URL returns 403. No other native candidate retry.
            const http403 = error instanceof AppError && error.code === 'unsupported' && error.cause && typeof error.cause === 'object' && 'httpStatus' in error.cause && error.cause.httpStatus === 403;
            if (!(input.platform === 'youtube' && source?.identity === 'anonymous' && (!input.identity || input.identity === 'anonymous') && http403))
                throw error;
            for (const name of ['input.media', 'audio.media', 'merged.mp4'])
                await rm(path.join(dir, name), { force: true });
        }
    }
    if (!selected && missingAudio)
        throw new AppError('unsupported', '该条目的 DASH 视频没有同来源可准入的音轨', { hint: '原来源音轨均未通过现有媒体准入；请在同一账号和身份下重新调用 resolve_media，本次未下载视频或改用其他来源' });
    if (skippedManifest && source && source.identity !== 'anonymous')
        throw new AppError('unsupported', '该条目未提供可准入的原生单文件', { hint: '仅有流清单，当前轻量取得器不取分片；请在同平台同账号调用 resolve_media 取得原生单文件；保留图文与其他视频' });
    if (source && source.identity !== 'anonymous')
        throw new AppError('unsupported', '该受管条目未提供可读取的预览候选', { hint: '请使用原平台和原账号重新调用 resolve_media；不会改用匿名身份获取另一份媒体' });
    const page = canonicalPage(input);
    if (!page)
        throw new AppError('unsupported', '该平台没有可用的低清预览候选', { hint: '重新运行常规 resolve_media；使用返回的原生内容引用，保留封面和正文，其他视频仍可预览' });
    await mediaURL(page, input.platform);
    const tool = path.join(config.repoRoot, '.tools', process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp');
    const executable = await lstat(tool).then(() => tool, () => process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp');
    const args = ['--ignore-config', '--no-plugin-dirs', '--no-remote-components', '--no-js-runtimes', '--js-runtimes', 'node:' + process.execPath, '--no-playlist', '--no-cache-dir', '--no-progress', '--no-warnings', '--no-write-info-json', '--no-write-thumbnail', '--no-exec', '--retries', '0', '--fragment-retries', '0', '--socket-timeout', String(Math.max(1, Math.min(20, Math.floor(deadline.remaining() / 1000)))), '--max-filesize', String(maxBytes), '--format', 'b[height<=480]/bv[height<=480]+ba', '--merge-output-format', 'mp4', '--write-subs', '--sub-langs', 'zh.*,en.*', '--sub-format', 'vtt', '--paths', dir, '--output', 'input.%(ext)s', '--', page];
    try {
        videoCounters.networkRequests++;
        await withOpsTask({ platform: input.platform, operation: 'resolve_media', dataDir: root, account: source?.account, identity: 'anonymous', budgetMs: deadline.remaining(), signal: input.signal, independent: true }, () => dispatchOperation(input.platform, 'resolve_media', deadline, input.signal, async () => { const result = await runProcess(executable, args, deadline, input.signal, { cwd: dir, maxBytes: 1024 * 1024, acceptExitCodes: [0, 1], watchDirectory: dir, maxDiskBytes: maxBytes + 16 * 1024 * 1024 }); if (result.exitCode !== 0)
            throw new AppError(/HTTP Error 429\b/i.test(result.stderr) ? 'rate_limited' : 'unsupported', '受控低清取得器未完成预览', { hint: '重新取得平台候选，或使用已有封面/字幕；本次没有改用受管身份' }); }));
    }
    catch (e) {
        if (e instanceof AppError && ['rate_limited', 'timeout'].includes(e.code))
            throw e;
        throw e;
    }
    const name = (await readdir(dir)).find(n => /^input\.(mp4|webm|mkv)$/.test(n));
    if (!name)
        throw new AppError('unsupported', '低清取得器未产出可解码单文件');
    const file = path.join(dir, name);
    if ((await lstat(file)).size > maxBytes)
        throw new AppError('unsupported', '低清预览超过字节预算');
    return { file, source };
}
async function makeFrame(file: string, target: string, seconds: number, epoch: number, deadline: Deadline, signal?: AbortSignal, maxEdge = 1280): Promise<number> {
    const result = await decode(['-copyts', '-ss', String(seconds), ...localFlags, '-i', file, '-frames:v', '1', '-vf', `scale=w='min(${maxEdge},iw)':h='min(${maxEdge},ih)':force_original_aspect_ratio=decrease,showinfo`, '-pix_fmt', 'yuvj420p', '-threads', '1', '-q:v', '3', target], deadline, signal);
    const m = /pts_time:([\d.e+-]+)/.exec(result.stderr);
    if (!m || !(await lstat(target)).size)
        throw new AppError('parse_failed', '未取得真实视频帧与时间戳');
    return Math.max(0, Number(m[1]) - epoch);
}
function bilibiliMediaBinding(source: MediaSourceRecord | null): BilibiliMediaBinding | undefined {
    if (source?.ref.platform !== 'bilibili' || !/^BV[A-Za-z0-9]+$/.test(source.ref.id) || !Number.isSafeInteger(source.cid) || source.cid! <= 0 || !/^[A-Za-z0-9_-]{1,64}$/.test(source.account) || source.identity !== 'managed')
        return undefined;
    return { bvid: source.ref.id, cid: source.cid!, account: source.account, identity: 'managed' };
}
function validMediaBinding(preview: Preview): BilibiliMediaBinding | undefined {
    const binding = preview.mediaBinding;
    if (!binding || preview.ref.platform !== 'bilibili' || binding.bvid !== preview.ref.id || !Number.isSafeInteger(binding.cid) || binding.cid <= 0 || !/^[A-Za-z0-9_-]{1,64}$/.test(binding.account) || binding.identity !== 'managed')
        return undefined;
    return binding;
}
function verificationMatches(value: Preview['subtitles']['verification'], binding: BilibiliMediaBinding | undefined): boolean {
    return !!binding && !!value && value.scheme === 'bvid-cid-v1' && value.bvid === binding.bvid && value.cid === binding.cid && value.account === binding.account && value.identity === binding.identity;
}
function verifiedBilibiliSubtitleBinding(preview: Preview): boolean {
    return verificationMatches(preview.subtitles.verification, validMediaBinding(preview));
}
function unverifiableBilibiliSubtitles(): Preview['subtitles'] {
    return { status: 'missing', source: 'local-media-binding-unverifiable', cues: [], error: { code: 'parse_failed', message: '缓存视频与已有字幕的来源绑定无法核验；可按需转写' } };
}
async function refreshLegacyBilibiliSubtitles(preview: Preview, input: PreviewInput, root: string, deadline: Deadline): Promise<boolean> {
    if (preview.ref.platform !== 'bilibili' || preview.subtitles.source !== 'bilibili-existing' || verifiedBilibiliSubtitleBinding(preview))
        return false;
    const binding = validMediaBinding(preview);
    // Old manifests have no evidence of which CID/account/identity supplied
    // their media. A current source record cannot retroactively supply it.
    if (!binding || (input.account ?? 'default') !== binding.account || input.identity !== undefined && input.identity !== binding.identity) {
        preview.subtitles = unverifiableBilibiliSubtitles();
        return true;
    }
    try {
        const source = await readSource(preview.ref, root, binding.account, binding.identity);
        const current = bilibiliMediaBinding(source);
        if (!current || current.bvid !== binding.bvid || current.cid !== binding.cid || current.account !== binding.account || current.identity !== binding.identity) {
            preview.subtitles = unverifiableBilibiliSubtitles();
            return true;
        }
        const dir = path.join(root, 'cache/video-preview', preview.key);
        preview.subtitles = await subtitles(path.join(dir, preview.media), [], source, dir, deadline, input.signal, root, true);
    } catch (error) {
        if (input.signal?.aborted)
            throw error;
        preview.subtitles = { status: 'missing', source: 'platform-subtitles-unavailable', cues: [], error: { code: error instanceof AppError ? error.code : 'parse_failed', message: '已有字幕未能在本次预算内核验' } };
    }
    return true;
}
export async function prepareVideoPreview(input: PreviewInput, root = config.dataDir): Promise<Preview> {
    if (!input.platform || !input.id || input.id.length > 2048)
        throw new AppError('invalid_argument', '需要平台与视频条目 ID');
    if (input.signal?.aborted)
        throw new AppError('timeout', '预览准备已取消');
    const key = mediaKey(input), jobKey = root + '|' + key;
    const count = input.count ?? 9, maxBytes = Math.min(PREVIEW_MAX_BYTES, input.maxBytes ?? PREVIEW_MAX_BYTES);
    if (!Number.isSafeInteger(count) || count < 6 || count > 9 || !Number.isSafeInteger(maxBytes) || maxBytes < 1024)
        throw new AppError('invalid_argument', '全片分镜需要 6–9 格和有限字节预算');
    const deadline = new Deadline(Math.min(600000, input.timeoutMs ?? 120000)), local = input.file ? await localFile(input.file, maxBytes) : undefined;
    const cached = await rawPreviewStatus(input, root);
    if (cached)
        return opsLock(root, 'preview-' + key, async () => { const latest = await rawPreviewStatus(input, root); if (!latest)
            throw new AppError('not_found', '预览状态已改变，请重试'); if (local && latest.localFileId !== local.id)
            throw new AppError('invalid_argument', '该条目 ID 已对应另一版本的本地文件', { hint: '请只提供 file 自动生成版本标识，或为新的本地文件选择不同 id' }); latest.lastAccess = Date.now(); if (input.subtitleFile)
            latest.subtitles = await externalSubtitles(input.subtitleFile);
            else await refreshLegacyBilibiliSubtitles(latest, input, root, deadline);
            await atomicJson(root, path.join('cache/video-preview', key, 'manifest.json'), latest); return latest; });
    const existing = pending.get(jobKey);
    if (existing) {
        const result = await existing;
        if (local && result.localFileId !== local.id)
            throw new AppError('invalid_argument', '同一条目 ID 正在准备另一版本本地文件，请使用不同 id');
        return result;
    }
    const run = decoders.run(deadline, input.signal, () => opsLock(root, 'preview-' + key, async () => {
        const ready = await rawPreviewStatus(input, root);
        if (ready) {
            if (local && ready.localFileId !== local.id)
                throw new AppError('invalid_argument', '同一条目 ID 已对应另一版本本地文件，请使用不同 id');
            if (input.subtitleFile)
                ready.subtitles = await externalSubtitles(input.subtitleFile);
            else await refreshLegacyBilibiliSubtitles(ready, input, root, deadline);
            await atomicJson(root, path.join('cache/video-preview', key, 'manifest.json'), ready);
            return ready;
        }
        active.add(jobKey);
        let temp: string | undefined;
        try {
            const cache = await safePath(root, 'cache/video-preview');
            await mkdir(cache, { recursive: true });
            await safePath(root, 'cache/video-preview');
            await cleanupPreviews(root, true);
            const prior = await readJson<Preview | null>(root, path.join('cache/video-preview', key, 'manifest.json'), () => null);
            if (prior?.owner === 'omni-video-preview-v2' && prior.key === key && prior.expiresAt <= Date.now())
                await removeOwnedPreview(root, key);
            temp = await mkdtemp(path.join(cache, 'pending-'));
            await writeFile(path.join(temp, 'owner.json'), JSON.stringify({ owner: 'omni-preview-temp-v1', pid: process.pid, createdAt: Date.now() }), { mode: 0o600 });
            const acquisition = await acquire(input, root, temp, deadline, maxBytes);
            const acquired = acquisition.file, source = acquisition.source;
            let facts = await probe(acquired, deadline, input.signal);
            const mediaBinding = bilibiliMediaBinding(source);
            const subtitle = input.subtitleFile ? await externalSubtitles(input.subtitleFile) : await subtitles(acquired, facts.streams, source, temp, deadline, input.signal, root);
            let media = 'preview.mp4';
            if (facts.height <= 480 && facts.codec === 'h264') {
                await decode([...localFlags, '-i', acquired, '-map', '0:v:0', '-map', '0:a:0?', '-c', 'copy', '-movflags', '+faststart', path.join(temp, media)], deadline, input.signal);
            }
            else {
                media = 'preview.webm';
                await decode([...localFlags, '-i', acquired, '-map', '0:v:0', '-map', '0:a:0?', '-vf', 'scale=-2:min(480\\,ih)', '-c:v', 'libvpx-vp9', '-deadline', 'realtime', '-cpu-used', '6', '-b:v', '800k', '-c:a', 'libopus', '-b:a', '64k', path.join(temp, media)], deadline, input.signal);
                facts = await probe(path.join(temp, media), deadline, input.signal);
            }
            const frames: Preview['frames'] = [];
            const last = Math.max(0, facts.videoDuration - Math.min(facts.videoDuration / 2, Math.max(.1, 2 / facts.fps)));
            for (let i = 0; i < count; i++) {
                const requested = last * i / (count - 1);
                const filename = 'frame-' + i + '.jpg';
                const seconds = await makeFrame(path.join(temp, media), path.join(temp, filename), requested, facts.epoch, deadline, input.signal, 640);
                frames.push({ file: filename, seconds });
            }
            await decode(['-framerate', '1', '-i', path.join(temp, 'frame-%d.jpg'), '-vf', `scale=320:-1,tile=3x${Math.ceil(count / 3)}`, '-frames:v', '1', '-pix_fmt', 'yuvj420p', '-threads', '1', '-q:v', '3', path.join(temp, 'overview.jpg')], deadline, input.signal);
            for (const name of await readdir(temp))
                if (![media, 'overview.jpg', ...frames.map(f => f.file)].includes(name))
                    await rm(path.join(temp, name), { force: true, recursive: false });
            let bytes = 0;
            for (const n of await readdir(temp))
                bytes += (await lstat(path.join(temp, n))).size;
            if (bytes > maxBytes)
                throw new AppError('unsupported', '预览缓存超过本次字节预算');
            const entry: Preview = { version: 1, owner: 'omni-video-preview-v2', key, ref: { platform: input.platform, id: input.id }, directory: key, ...local ? { localFileId: local.id } : {}, ...mediaBinding ? { mediaBinding } : {}, media, bytes, duration: facts.duration, width: facts.width, height: facts.height, createdAt: new Date().toISOString(), lastAccess: Date.now(), expiresAt: Date.now() + PREVIEW_TTL, overview: 'overview.jpg', frames, subtitles: subtitle };
            await writeFile(path.join(temp, 'manifest.json'), JSON.stringify(entry), { mode: 0o600 });
            const destination = await safePath(root, path.join('cache/video-preview', key));
            try {
                await lstat(destination);
                throw new AppError('unsupported', '旧预览目录仍存在；请运行 cleanup 后重试');
            }
            catch (e) {
                if ((e as NodeJS.ErrnoException).code !== 'ENOENT')
                    throw e;
            }
            await rename(temp, destination);
            temp = undefined;
            return entry;
        }
        finally {
            active.delete(jobKey);
            if (temp) {
                await safePath(root, path.relative(root, temp));
                await rm(temp, { recursive: true, force: true });
            }
        }
    }, deadline.remaining(), input.signal));
    pending.set(jobKey, run);
    try {
        return await run;
    }
    finally {
        pending.delete(jobKey);
    }
}
export async function videoFrame(ref: WorkRef & {
    account?: string;
    identity?: string;
}, seconds: number, root = config.dataDir, signal?: AbortSignal) {
    const preview = await prepareVideoPreview({ ...ref, signal }, root);
    if (!Number.isFinite(seconds) || seconds < 0 || seconds >= preview.duration)
        throw new AppError('invalid_argument', '精读时间必须位于视频有效时长内');
    return withPreviewRead(ref, root, async (p) => {
        const directory = await safePath(root, path.join('cache/video-preview', p.key)), filename = 'frame-' + (100000 + Math.round(seconds * 1000)) + '.jpg', file = await safePath(root, path.join('cache/video-preview', p.key, filename));
        try {
            return { file, seconds: JSON.parse(await readFile(file + '.json', 'utf8')).seconds as number, image: await readFile(file) };
        }
        catch (e) {
            if ((e as NodeJS.ErrnoException).code !== 'ENOENT')
                throw e;
        }
        const deadline = new Deadline(30000);
        return decoders.run(deadline, signal, () => opsLock(root, 'frame-' + p.key + '-' + Math.round(seconds * 1000), async () => {
            try {
                return { file, seconds: JSON.parse(await readFile(file + '.json', 'utf8')).seconds as number, image: await readFile(file) };
            }
            catch (e) {
                if ((e as NodeJS.ErrnoException).code !== 'ENOENT')
                    throw e;
            }
            const facts = await probe(path.join(directory, p.media), deadline, signal), actual = await makeFrame(path.join(directory, p.media), file, seconds, facts.epoch, deadline, signal);
            await writeFile(file + '.json', JSON.stringify({ seconds: actual }), { mode: 0o600 });
            const precision = (await readdir(directory)).filter(n => /^frame-\d{6,}\.jpg$/.test(n));
            if (precision.length > 128) {
                const ordered = await Promise.all(precision.filter(n => n !== filename).map(async (n) => ({ name: n, time: (await lstat(await safePath(root, path.join('cache/video-preview', p.key, n)))).mtimeMs })));
                ordered.sort((a, b) => a.time - b.time);
                for (const old of ordered.slice(0, precision.length - 128)) {
                    await unlink(await safePath(root, path.join('cache/video-preview', p.key, old.name)));
                    await unlink(await safePath(root, path.join('cache/video-preview', p.key, old.name + '.json')));
                }
            }
            await opsLock(root, 'preview-' + p.key, async () => { const latest = await readJson<Preview | null>(root, path.join('cache/video-preview', p.key, 'manifest.json'), () => null); if (!latest || latest.owner !== 'omni-video-preview-v2')
                throw new AppError('internal', '预览归属发生变化'); let bytes = 0; for (const n of (await readdir(directory)).filter(n => /^(preview\.(mp4|webm)|overview\.jpg|frame-\d+\.jpg(\.json)?|asr\.json|manifest\.json)$/.test(n)))
                bytes += (await lstat(await safePath(root, path.join('cache/video-preview', p.key, n)))).size; latest.bytes = bytes; latest.lastAccess = Date.now(); await atomicJson(root, path.join('cache/video-preview', p.key, 'manifest.json'), latest); });
            return { file, seconds: actual, image: await readFile(file) };
        }, deadline.remaining(), signal));
    });
}
export async function previewFile(ref: WorkRef, name: string, root = config.dataDir) { const p = await previewStatus(ref, root); if (!p || ![p.media, p.overview, ...p.frames.map(f => f.file)].includes(name))
    throw new AppError('not_found', '预览文件不可用；请生成或刷新分镜'); return safePath(root, path.join('cache/video-preview', p.key, name)); }
async function liveReaders(root: string, key: string): Promise<boolean> { const rel = path.join('cache/video-preview', key); for (const n of await readdir(await safePath(root, rel))) {
    if (!/^read\.[a-f0-9-]{36}\.json$/.test(n))
        continue;
    const lease = await readJson<any>(root, path.join(rel, n), () => null);
    if (lease?.owner !== 'omni-preview-read-v1' || !Number.isSafeInteger(lease.pid) || lease.pid < 1)
        throw new AppError('internal', '预览读取记录归属不明');
    if (processAlive(lease.pid) !== false)
        return true;
} return false; }
/** Short-lived read leases protect streamed files across CLI/MCP processes; no decoder admission slot. */
export async function withPreviewRead<T>(ref: WorkRef, root: string, work: (p: Preview) => Promise<T>): Promise<T> { const key = mediaKey(ref), rel = path.join('cache/video-preview', key, 'read.' + randomUUID() + '.json'); const p = await opsLock(root, 'preview-' + key, async () => { const p = await previewStatus(ref, root); if (!p)
    throw new AppError('not_found', '预览已过期，请重新生成'); await writeFile(await safePath(root, rel), JSON.stringify({ owner: 'omni-preview-read-v1', pid: process.pid, createdAt: Date.now() }), { flag: 'wx', mode: 0o600 }); return p; }); try {
    return await work(p);
}
finally {
    await unlink(await safePath(root, rel)).catch(e => { if ((e as NodeJS.ErrnoException).code !== 'ENOENT')
        throw e; });
} }
async function removeOwnedPreview(root: string, key: string) { if (await liveReaders(root, key))
    throw new AppError('unsupported', '预览正在读取，请在播放或精读结束后清理'); const directory = await safePath(root, path.join('cache/video-preview', key)); for (const n of await readdir(directory)) {
    const file = await safePath(root, path.join('cache/video-preview', key, n));
    if (!(await lstat(file)).isFile() || !(/^(manifest\.json|preview\.(mp4|webm)|overview\.jpg|frame-\d+\.jpg(\.json)?|asr\.json|read\.[a-f0-9-]{36}\.json)$/.test(n)))
        throw new AppError('internal', '预览目录包含未知文件，拒绝清理');
} await rm(directory, { recursive: true }); }
export async function cleanupPreviews(root = config.dataDir, apply = false, now = Date.now()) {
    const cache = await safePath(root, 'cache/video-preview');
    let names: string[];
    try {
        names = await readdir(cache);
    }
    catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT')
            return [];
        throw e;
    }
    const entries: Preview[] = [];
    for (const key of names.filter(n => /^[a-f0-9]{64}$/.test(n))) {
        const p = await readJson<Preview | null>(root, path.join('cache/video-preview', key, 'manifest.json'), () => null);
        if (p?.owner === 'omni-video-preview-v2' && p.key === key && p.directory === key)
            entries.push(p);
    }
    entries.sort((a, b) => b.lastAccess - a.lastAccess);
    let bytes = 0;
    const items = [];
    for (const p of entries) {
        bytes += p.bytes;
        if (p.expiresAt > now && bytes <= PREVIEW_CAPACITY)
            continue;
        const directory = await safePath(root, path.join('cache/video-preview', p.key));
        if (active.has(root + '|' + p.key)) {
            items.push({ path: directory, kind: 'video-preview', status: 'in-use', removed: 0 });
            continue;
        }
        await opsLock(root, 'preview-' + p.key, async () => { if (await liveReaders(root, p.key)) {
            items.push({ path: directory, kind: 'video-preview', status: 'in-use', removed: 0 });
            return;
        } for (const n of await readdir(directory)) {
            const file = await safePath(root, path.join('cache/video-preview', p.key, n));
            if (!(await lstat(file)).isFile() || !(/^(manifest\.json|preview\.(mp4|webm)|overview\.jpg|frame-\d+\.jpg(\.json)?|asr\.json|read\.[a-f0-9-]{36}\.json)$/.test(n)))
                throw new AppError('internal', '预览目录包含未知文件，拒绝清理');
        } if (apply)
            await removeOwnedPreview(root, p.key); items.push({ path: directory, kind: 'video-preview', status: 'cleaned', removed: apply ? 1 : 0 }); }, 100);
    }
    const sources = await safePath(root, 'cache/video-preview/sources');
    let sourceNames: string[] = [];
    try {
        sourceNames = await readdir(sources);
    }
    catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT')
            throw e;
    }
    let sourceBytes = 0, sourceCount = 0;
    const owned = [];
    for (const name of sourceNames.filter(n => /^[a-f0-9]{64}\.json$/.test(n))) {
        const s = await readJson<MediaSourceRecord | null>(root, path.join('cache/video-preview/sources', name), () => null);
        if (s?.owner === 'omni-preview-source-v1' && [mediaKey(s.ref) + '.json', sourceKey(s.ref, s.account, s.identity) + '.json'].includes(name)) {
            const file = await safePath(root, path.join('cache/video-preview/sources', name));
            owned.push({ file, s, info: await lstat(file) });
        }
    }
    owned.sort((a, b) => b.info.mtimeMs - a.info.mtimeMs);
    for (const s of owned) {
        sourceBytes += s.info.size;
        sourceCount++;
        if (s.s.expiresAt <= now || sourceBytes > 64 * 1024 * 1024 || sourceCount > 2048) {
            if (apply)
                await unlink(s.file);
            items.push({ path: s.file, kind: 'video-preview-source', status: 'cleaned', removed: apply ? 1 : 0 });
        }
    }
    for (const name of names.filter(n => /^(pending-|asr-pending-)[A-Za-z0-9_-]+$/.test(n))) {
        const rel = path.join('cache/video-preview', name), dir = await safePath(root, rel), owner = await readJson<any>(root, path.join(rel, 'owner.json'), () => null);
        if (!owner || !['omni-preview-temp-v1', 'omni-asr-temp-v2'].includes(owner.owner) || !Number.isSafeInteger(owner.pid) || owner.pid < 1 || !Number.isFinite(owner.createdAt))
            continue;
        if (processAlive(owner.pid) !== false || owner.createdAt > now - 600000) {
            items.push({ path: dir, kind: 'video-preview-temp', status: 'in-use', removed: 0 });
            continue;
        }
        const allowed = /^(owner\.json|audio\.(wav|media)|transcription\.json|input\.media|merged\.mp4|preview\.(mp4|webm)|existing\.vtt|overview\.jpg|frame-\d+\.jpg|input\.(mp4|webm|mkv)(\.(part|ytdl)|\.part-Frag\d+)?|input\.[A-Za-z0-9_-]+\.(srt|vtt))$/;
        let safe = true;
        for (const f of await readdir(dir)) {
            if (!allowed.test(f) || !(await lstat(await safePath(root, path.join(rel, f)))).isFile()) {
                safe = false;
                break;
            }
        }
        if (!safe)
            continue;
        if (apply)
            await rm(dir, { recursive: true });
        items.push({ path: dir, kind: 'video-preview-temp', status: 'cleaned', removed: apply ? 1 : 0 });
    }
    return items;
}
