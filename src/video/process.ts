import { spawn } from 'node:child_process';
import { AppError } from '../core/errors.js';
import { Deadline } from '../core/deadline.js';
/** Process-local capacity: no persistent admission holder or nested Job Object. */
export class LocalQueue {
    private active = 0;
    constructor(private readonly capacity: number) { }
    async run<T>(deadline: Deadline, signal: AbortSignal | undefined, work: () => Promise<T>): Promise<T> {
        while (this.active >= this.capacity) {
            deadline.remaining();
            if (signal?.aborted)
                throw new AppError('timeout', '本地处理已取消');
            await new Promise(r => setTimeout(r, 20));
        }
        deadline.remaining();
        if (signal?.aborted)
            throw new AppError('timeout', '本地处理已取消');
        this.active++;
        try {
            return await work();
        }
        finally {
            this.active--;
        }
    }
    get holders() { return this.active; }
}
export const decoders = new LocalQueue(2);
export const transcribers = new LocalQueue(1);
export function runProcess(command: string, args: string[], deadline: Deadline, signal?: AbortSignal, options: {
    cwd?: string;
    maxBytes?: number;
    env?: NodeJS.ProcessEnv;
    acceptExitCodes?: number[];
    watchDirectory?: string;
    maxDiskBytes?: number;
} = {}): Promise<{
    stdout: Buffer;
    stderr: string;
    exitCode: number;
}> {
    deadline.remaining();
    if (signal?.aborted)
        return Promise.reject(new AppError('timeout', '本地处理已取消'));
    return new Promise((resolve, reject) => {
        const child = spawn(command, args, { cwd: options.cwd, env: { ...process.env, ...options.env }, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], shell: false });
        const out: Buffer[] = [], err: Buffer[] = [];
        let bytes = 0, stderrBytes = 0, failure: AppError | undefined;
        const stop = (why: AppError) => { if (failure)
            return; failure = why; if (child.exitCode !== null || child.signalCode !== null)
            return; if (process.platform === 'win32' && child.pid) {
            const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
            killer.on('error', () => child.kill());
            killer.on('close', () => { if (child.exitCode === null && child.signalCode === null)
                child.kill(); });
        }
        else
            child.kill(); };
        const timer = setTimeout(() => stop(new AppError('timeout', '本地处理超时，已停止子进程')), deadline.remaining());
        let checking: Promise<void> | undefined;
        const diskTimer = options.watchDirectory ? setInterval(() => { if (checking)
            return; checking = (async () => { const fs = await import('node:fs/promises'), path = await import('node:path'); let bytes = 0; for (const entry of await fs.readdir(options.watchDirectory!, { withFileTypes: true })) {
            if (entry.isSymbolicLink())
                throw new AppError('unsupported', '临时取得目录出现联接');
            if (entry.isFile())
                try {
                    bytes += (await fs.lstat(path.join(options.watchDirectory!, entry.name))).size;
                }
                catch (e) {
                    if ((e as NodeJS.ErrnoException).code !== 'ENOENT')
                        throw e;
                }
        } if (bytes > (options.maxDiskBytes ?? 512 * 1024 * 1024))
            stop(new AppError('unsupported', '临时取得目录超过本次磁盘预算')); })().catch(() => stop(new AppError('unsupported', '临时取得目录无法安全计量'))).finally(() => { checking = undefined; }); }, 150) : undefined;
        const abort = () => stop(new AppError('timeout', '本地处理已取消'));
        signal?.addEventListener('abort', abort, { once: true });
        child.stdout.on('data', (chunk: Buffer) => { bytes += chunk.length; if (bytes > (options.maxBytes ?? 8 * 1024 * 1024))
            stop(new AppError('unsupported', '本地处理输出超出预算'));
        else
            out.push(chunk); });
        child.stderr.on('data', (chunk: Buffer) => { stderrBytes += chunk.length; if (stderrBytes <= 64 * 1024)
            err.push(chunk); });
        child.on('error', e => { failure = new AppError('unsupported', (e as NodeJS.ErrnoException).code === 'ENOENT' ? '未安装所需本机程序：' + command : '无法启动本机处理程序'); });
        child.on('close', async (code) => { clearTimeout(timer); if (diskTimer)
            clearInterval(diskTimer); await checking; signal?.removeEventListener('abort', abort); if (failure)
            return reject(failure); if (!(options.acceptExitCodes ?? [0]).includes(code ?? -1))
            return reject(new AppError('unsupported', '本机媒体处理失败（退出码 ' + code + '）', { hint: '检查媒体格式、FFmpeg 或本地模型；后续请求仍可运行', ...['ffmpeg', 'ffprobe'].includes(command) ? { cause: new Error(Buffer.concat(err).toString('utf8').slice(-5000)) } : {} })); resolve({ stdout: Buffer.concat(out), stderr: Buffer.concat(err).toString('utf8'), exitCode: code ?? -1 }); });
    });
}
