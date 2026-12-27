import { availableParallelism } from 'node:os';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { config } from '../core/config.js';
import { safePath, atomicJson, readJson, opsLock } from '../core/ops-storage.js';
import { AppError } from '../core/errors.js';
import { Deadline } from '../core/deadline.js';
import { prepareVideoPreview, previewStatus, previewFile, withPreviewRead, type Cue, type PreviewInput } from './preview.js';
import { transcribers, decoders, runProcess } from './process.js';
import { localFile } from './files.js';
interface Asset {
    path: string;
    sha256: string;
}
interface AsrConfig {
    version: 1;
    owner: 'omni-local-asr-v2';
    executable: Asset;
    model: Asset;
    modelName: string;
    gpu: 'auto' | 'cpu';
}
async function asset(file: string, deadline?: Deadline, signal?: AbortSignal): Promise<Asset> { const fileInfo = await localFile(file, 4 * 1024 * 1024 * 1024), absolute = fileInfo.path; const hash = createHash('sha256'); for await (const b of createReadStream(absolute)) {
    deadline?.remaining();
    if (signal?.aborted)
        throw new AppError('timeout', '本地转写已取消');
    hash.update(b);
} return { path: absolute, sha256: hash.digest('hex') }; }
export async function configureAsr(input: {
    executable: string;
    model: string;
    gpu?: 'auto' | 'cpu';
}, root = config.dataDir) {
    const registration: AsrConfig = { version: 1, owner: 'omni-local-asr-v2', executable: await asset(input.executable), model: await asset(input.model), modelName: path.basename(input.model), gpu: input.gpu ?? 'auto' };
    const dir = await safePath(root, 'models');
    await mkdir(dir, { recursive: true });
    await atomicJson(root, 'models/asr.json', registration);
    return { configured: true, model: registration.modelName, gpu: registration.gpu, default: 'off' };
}
export async function asrStatus(root = config.dataDir) { const c = await readJson<AsrConfig | null>(root, 'models/asr.json', () => null); return { configured: c?.owner === 'omni-local-asr-v2', model: c?.modelName ?? null, gpu: c?.gpu ?? 'auto', default: 'off', activeProcesses: transcribers.holders, threads: Math.max(1, Math.min(12, availableParallelism())) }; }
export async function transcribe(input: PreviewInput & {
    enabled: boolean;
    start?: number;
    end?: number;
    language?: string;
    cpu?: boolean;
}, root = config.dataDir) {
    if (!input.enabled)
        return { enabled: false, default: 'off', activeProcesses: transcribers.holders };
    const deadline = new Deadline(Math.min(600000, input.timeoutMs ?? 300000));
    const existing = await previewStatus(input, root);
    if (existing?.subtitles.status === 'available')
        return { enabled: false, skipped: 'existing-subtitles', source: existing.subtitles.source, cues: existing.subtitles.cues, activeProcesses: transcribers.holders };
    const registration = await readJson<AsrConfig | null>(root, 'models/asr.json', () => null);
    if (registration?.owner !== 'omni-local-asr-v2')
        throw new AppError('unsupported', '未配置本机 ASR 模型', { hint: '使用 asr-configure 指定已有 whisper-cli 与中文/多语模型；不会自动下载权重' });
    for (const a of [registration.executable, registration.model])
        if ((await asset(a.path, deadline, input.signal)).sha256 !== a.sha256)
            throw new AppError('unsupported', 'ASR 已登记资产已改变，请重新配置');
    const p = await prepareVideoPreview({ ...input, timeoutMs: deadline.remaining() }, root);
    if (p.subtitles.status === 'available')
        return { enabled: false, skipped: 'existing-subtitles', source: p.subtitles.source, cues: p.subtitles.cues, activeProcesses: transcribers.holders };
    const start = input.start ?? 0, end = input.end ?? p.duration;
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start || end > p.duration + .001)
        throw new AppError('invalid_argument', 'ASR 时间窗不在视频内');
    const language = input.language ?? 'auto';
    if (!/^(auto|[a-z]{2,3})$/.test(language))
        throw new AppError('invalid_argument', 'ASR 语言须为 auto 或语言代码');
    return transcribers.run(deadline, input.signal, async () => {
        const base = await safePath(root, 'cache/video-preview');
        const directory = await mkdtemp(path.join(base, 'asr-pending-'));
        const began = Date.now();
        try {
            await writeFile(path.join(directory, 'owner.json'), JSON.stringify({ owner: 'omni-asr-temp-v2', pid: process.pid, createdAt: Date.now() }), { mode: 0o600 });
            const wav = path.join(directory, 'audio.wav'), output = path.join(directory, 'transcription');
            await withPreviewRead(p.ref, root, () => decoders.run(deadline, input.signal, () => runProcess('ffmpeg', ['-hide_banner', '-nostdin', '-y', '-protocol_whitelist', 'file,pipe', '-ss', String(start), '-i', path.join(base, p.key, p.media), '-t', String(end - start), '-vn', '-ar', '16000', '-ac', '1', '-c:a', 'pcm_s16le', wav], deadline, input.signal)));
            if ((await lstat(wav)).size > 128 * 1024 * 1024)
                throw new AppError('unsupported', '本次 ASR 音频超过 128 MiB 预算，请缩小时间窗');
            const args = ['-m', registration.model.path, '-f', wav, '-l', language, '-t', String(Math.max(1, Math.min(12, availableParallelism()))), '-oj', '-of', output];
            let cpu = input.cpu || registration.gpu === 'cpu', native;
            try {
                native = await runProcess(registration.executable.path, [...args, ...cpu ? ['--no-gpu'] : []], deadline, input.signal, { cwd: directory, maxBytes: 1024 * 1024 });
            }
            catch (e) {
                if (cpu || e instanceof AppError && e.code === 'timeout')
                    throw e;
                cpu = true;
                native = await runProcess(registration.executable.path, [...args, '--no-gpu'], deadline, input.signal, { cwd: directory, maxBytes: 1024 * 1024 });
            }
            const file = output + '.json';
            if ((await lstat(file)).size > 2 * 1024 * 1024)
                throw new AppError('unsupported', 'ASR 输出超过预算');
            const raw = JSON.parse(await readFile(file, 'utf8'));
            if (!Array.isArray(raw.transcription))
                throw new AppError('parse_failed', 'ASR 未提供带时间戳的句段');
            const cues: Cue[] = raw.transcription.map((s: any) => { const nativeEnd = start + Number(s.offsets?.to) / 1000; return { start: start + Number(s.offsets?.from) / 1000, end: Math.min(end, nativeEnd), text: String(s.text ?? '').trim(), ...nativeEnd > end ? { nativeEnd, endClippedToInput: true as const } : {} }; });
            let last = 0;
            for (const c of cues) {
                if (!Number.isFinite(c.start) || !Number.isFinite(c.end) || c.start < start || c.end < c.start || c.start >= end || c.start < last || c.nativeEnd !== undefined && c.nativeEnd > end + 30)
                    throw new AppError('parse_failed', 'ASR 句段时间戳不在本次实际音频范围内');
                last = c.start;
            }
            const backend = !cpu && /using CUDA|CUDA0|Vulkan.*buffer|Metal.*buffer/i.test(native.stderr) ? 'whisper.cpp-gpu' : 'whisper.cpp-cpu', result = { backend, language: String(raw.result?.language ?? language), elapsedMs: Date.now() - began, cues };
            let cached = false;
            await opsLock(root, 'preview-' + p.key, async () => { const latest = await readJson<typeof p | null>(root, path.join('cache/video-preview', p.key, 'manifest.json'), () => null); if (latest?.owner === 'omni-video-preview-v2' && latest.expiresAt > Date.now()) {
                latest.asr = result;
                await atomicJson(root, path.join('cache/video-preview', p.key, 'manifest.json'), latest);
                cached = true;
            } });
            return { enabled: true, model: registration.modelName, ...result, processClosed: true, cached };
        }
        finally {
            await safePath(root, path.relative(root, directory));
            await rm(directory, { recursive: true, force: true });
        }
    });
}
