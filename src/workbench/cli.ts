import { parseArgs } from 'node:util';
import { readFile } from 'node:fs/promises';
import { config } from '../core/config.js';
import { AppError } from '../core/errors.js';
import { startWorkbench, currentContext, closeWorkbenches } from './panel.js';
import { ingestClip } from './clip.js';
import { runResearchCapture } from '../research-browser/service.js';
import { prepareVideoPreview, videoFrame } from '../video/preview.js';
import { configureAsr, asrStatus, transcribe } from '../video/asr.js';
import { opsIdentity, opsBudget } from '../core/ops-audit.js';
import { normalizeVideoInput } from '../video/files.js';
export const WORKBENCH_COMMANDS = ['workbench', 'clip', 'research-capture', 'panel-current-context', 'video-overview', 'video-frames', 'video-subtitles', 'video-asr', 'video-asr-status', 'asr-configure'];
export async function runWorkbenchCLI(command: string, args: string[]) {
    opsIdentity('local');
    const { values: v, positionals } = parseArgs({ args, options: { platform: { type: 'string' }, id: { type: 'string' }, account: { type: 'string' }, identity: { type: 'string' }, file: { type: 'string' }, 'subtitle-file': { type: 'string' }, timeout: { type: 'string' }, count: { type: 'string' }, seconds: { type: 'string' }, start: { type: 'string' }, end: { type: 'string' }, enabled: { type: 'boolean' }, cpu: { type: 'boolean' }, language: { type: 'string' }, executable: { type: 'string' }, model: { type: 'string' }, gpu: { type: 'string' }, operation: { type: 'string' }, target: { type: 'string' }, slot: { type: 'string' }, 'attach-port': { type: 'string' }, headless: { type: 'boolean' } }, strict: true });
    if (positionals.length)
        throw new AppError('invalid_argument', '请使用显式命令选项');
    if (v.account && !/^[A-Za-z0-9_-]{1,64}$/.test(v.account) || v.identity && !['anonymous', 'managed'].includes(v.identity))
        throw new AppError('invalid_argument', '账号或来源身份无效');
    opsBudget(v.timeout ? Number(v.timeout) : command === 'video-asr' ? 300000 : 120000);
    const print = (x: unknown) => process.stdout.write(JSON.stringify(x, null, 2) + '\n');
    if (command === 'workbench') {
        const p = await startWorkbench();
        print({ url: p.url, port: p.port, dataDirectory: config.dataDir });
        process.once('SIGINT', () => void closeWorkbenches());
        process.once('SIGTERM', () => void closeWorkbenches());
        return;
    }
    if (command === 'clip') {
        if (!v.file)
            throw new AppError('invalid_argument', 'clip 需要 --file <JSON文件路径或->');
        const rawText = v.file === '-'
            ? await new Promise<string>((resolve, reject) => {
                const chunks: Buffer[] = [];
                process.stdin.on('data', (c) => chunks.push(Buffer.from(c)));
                process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
                process.stdin.on('error', reject);
            })
            : await readFile(v.file, 'utf8');
        print(await ingestClip(JSON.parse(rawText)));
        return;
    }
    if (command === 'research-capture') {
        if (!v.platform || !['xiaohongshu', 'douyin', 'zhihu', 'instagram', 'youtube'].includes(v.platform))
            throw new AppError('invalid_argument', 'research-capture 需要合法的 --platform');
        const op = (v.operation ?? 'list') as 'list' | 'detail' | 'search' | 'subtitles';
        print(await runResearchCapture({
            platform: v.platform as any,
            operation: op,
            target: v.target ?? v.id,
            slot: v.slot,
            attachPort: v['attach-port'] ? Number(v['attach-port']) : undefined,
            headless: v.headless,
            timeoutMs: v.timeout ? Number(v.timeout) : undefined,
        }));
        return;
    }
    if (command === 'panel-current-context') {
        print(await currentContext());
        return;
    }
    if (command === 'video-asr-status') {
        print(await asrStatus());
        return;
    }
    if (command === 'asr-configure') {
        if (!v.executable || !v.model || v.gpu && !['auto', 'cpu'].includes(v.gpu))
            throw new AppError('invalid_argument', 'asr-configure 需要 --executable、--model 与可选 --gpu auto|cpu');
        print(await configureAsr({ executable: v.executable, model: v.model, gpu: v.gpu as 'auto' | 'cpu' | undefined }));
        return;
    }
    if (command === 'video-asr' && !v.enabled) {
        print(await transcribe({ platform: v.platform ?? 'local', id: v.id ?? 'disabled', enabled: false }));
        return;
    }
    const controller = new AbortController(), abort = () => controller.abort();
    process.once('SIGINT', abort);
    process.once('SIGTERM', abort);
    try {
        const input = await normalizeVideoInput({ platform: v.platform, id: v.id, account: v.account, identity: v.identity, file: v.file, subtitleFile: v['subtitle-file'], timeoutMs: v.timeout ? Number(v.timeout) : undefined, count: v.count ? Number(v.count) : undefined, signal: controller.signal });
        if (command === 'video-asr') {
            print(await transcribe({ ...input, enabled: v.enabled === true, start: v.start ? Number(v.start) : undefined, end: v.end ? Number(v.end) : undefined, language: v.language, cpu: v.cpu }));
            return;
        }
        if (command === 'video-frames') {
            const p = await prepareVideoPreview(input);
            const frame = await videoFrame(p.ref, Number(v.seconds));
            print({ seconds: frame.seconds, imageBase64: frame.image.toString('base64'), mimeType: 'image/jpeg' });
            return;
        }
        const p = await prepareVideoPreview(input);
        print(command === 'video-subtitles' ? p.subtitles : p);
    }
    finally {
        process.removeListener('SIGINT', abort);
        process.removeListener('SIGTERM', abort);
    }
}
