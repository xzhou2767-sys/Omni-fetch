import path from 'node:path';
import { createHash } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { safePath } from '../core/ops-storage.js';
import { AppError } from '../core/errors.js';
export function localPath(file: string): string {
    if (/^(?:\\\\|\/\/)/.test(file))
        throw new AppError('invalid_argument', '只接受本机普通文件，不接受 UNC 或设备路径');
    const absolute = path.resolve(file);
    if (process.platform === 'win32' && absolute.split(/[\\/]/).some(p => /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\..*)?$/i.test(p)))
        throw new AppError('invalid_argument', '不接受 Windows 设备文件');
    return absolute;
}
export async function localFile(file: string, maxBytes = 512 * 1024 * 1024) { const absolute = localPath(file); await safePath(path.dirname(absolute), path.basename(absolute)); let info; try {
    info = await lstat(absolute, { bigint: true });
}
catch (e) {
    throw new AppError('invalid_argument', '本地文件不存在或不可读', { hint: '请检查明确提供的本机文件路径', cause: e });
} if (!info.isFile() || info.size > BigInt(maxBytes))
    throw new AppError('unsupported', '本机输入不是普通文件或超过本次字节预算'); return { path: absolute, bytes: Number(info.size), id: createHash('sha256').update(JSON.stringify([absolute, info.dev.toString(), info.ino.toString(), info.size.toString(), info.mtimeNs.toString()])).digest('hex') }; }
export async function normalizeVideoInput<T extends {
    platform?: string;
    id?: string;
    file?: string;
}>(input: T): Promise<T & {
    platform: string;
    id: string;
}> { if (input.file) {
    const f = await localFile(input.file);
    return { ...input, platform: input.platform ?? 'local', id: input.id ?? f.id };
} if (!input.platform || !input.id)
    throw new AppError('invalid_argument', '需要 platform/id 或一个明确的本地 file'); return { ...input, platform: input.platform, id: input.id }; }
