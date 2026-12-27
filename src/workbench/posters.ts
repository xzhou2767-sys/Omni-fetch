import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, writeFile, open, readdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { config } from '../core/config.js';
import { safePath, readJson, atomicJson } from '../core/ops-storage.js';
import { Deadline } from '../core/deadline.js';
import { AppError } from '../core/errors.js';
import { fetchPosterImage } from '../video/network.js';
import type { WorkBatch } from './types.js';
import { withOpsTask, currentOpsTask } from '../core/ops-audit.js';
import { dispatchOperation } from '../core/admission.js';
const name = (url: string) => createHash('sha256').update(url).digest('hex') + '.img';
const POSTER_MAX_BYTES = 4 * 1024 * 1024;
const mime = (b: Buffer) => b[0] === 0xff && b[1] === 0xd8 ? 'image/jpeg' : b.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ? 'image/png' : b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP' ? 'image/webp' : b.toString('ascii', 0, 3) === 'GIF' ? 'image/gif' : null;
export async function imageFile(url: string, root = config.dataDir) { const rel = path.join('workbench/posters', name(url)), file = await safePath(root, rel); try {
    const meta = await readJson<any>(root, rel + '.json', () => null);
    if (meta?.owner !== 'omni-poster-v1' || meta.expiresAt <= Date.now())
        return null;
    const info = await lstat(file);
    if (!info.isFile() || info.size > POSTER_MAX_BYTES || info.mtimeMs < Date.now() - 86400000)
        return null;
    const fd = await open(file, 'r');
    let bytes: Buffer;
    try {
        bytes = Buffer.alloc(12);
        await fd.read(bytes, 0, 12, 0);
    }
    finally {
        await fd.close();
    }
    const type = mime(bytes);
    return type ? { file, mime: type } : null;
}
catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT')
        return null;
    throw e;
} }
/** Acquire a bounded image snapshot once, during the acquisition hook, never on panel reads. */
export async function cachePosters(batch: WorkBatch, root = config.dataDir) {
    const task = currentOpsTask();
    if (task?.signal?.aborted || Date.parse(batch.collectedAt) < Date.now() - 86400000)
        return;
    const dir = await safePath(root, 'workbench/posters');
    await mkdir(dir, { recursive: true });
    await cleanupPosters(root, true);
    const urls = (await Promise.all([...new Set(batch.items.flatMap(i => i.images))].slice(0, 12).map(async (url) => await imageFile(url, root) ? null : url))).filter((v): v is string => !!v), remaining = task?.budgetMs ? task.budgetMs - (Date.now() - Date.parse(task.startedAt)) : 3000;
    if (remaining <= 0 || !urls.length)
        return;
    const deadline = new Deadline(Math.min(3000, remaining));
    await withOpsTask({ platform: batch.platform, operation: 'workbench_images', dataDir: root, account: batch.account, identity: batch.identity, budgetMs: deadline.remaining(), signal: task?.signal, independent: true }, () => dispatchOperation(batch.platform, 'workbench_images', deadline, task?.signal, async () => {
        const outcomes = await Promise.allSettled(urls.map(async (url) => { try {
            if (task?.signal?.aborted || await imageFile(url, root))
                return;
            const bytes = await fetchPosterImage(url, batch.platform, deadline, task?.signal);
            if (task?.signal?.aborted || !mime(bytes))
                return;
            const rel = path.join('workbench/posters', name(url));
            await writeFile(await safePath(root, rel), bytes, { flag: 'wx', mode: 0o600 });
            await atomicJson(root, rel + '.json', { owner: 'omni-poster-v1', expiresAt: Date.now() + 86400000, bytes: bytes.length });
        }
        catch (e) {
            if (e instanceof AppError && e.code === 'rate_limited')
                throw e; /* Missing poster stays explicit; business output is preserved. */
        } }));
        const limited = outcomes.find(o => o.status === 'rejected');
        if (limited?.status === 'rejected')
            throw limited.reason;
        if (task?.signal?.aborted)
            throw new AppError('timeout', '图片取得已取消');
    })).catch(() => { });
    await cleanupPosters(root, true);
}
export async function cleanupPosters(root = config.dataDir, apply = false, now = Date.now()) { let names: string[]; try {
    names = await readdir(await safePath(root, 'workbench/posters'));
}
catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT')
        return [];
    throw e;
} const owned = []; for (const n of names.filter(n => /^[a-f0-9]{64}\.img\.json$/.test(n))) {
    const rel = path.join('workbench/posters', n), meta = await readJson<any>(root, rel, () => null);
    if (meta?.owner !== 'omni-poster-v1' || !Number.isFinite(meta.bytes) || !Number.isFinite(meta.expiresAt))
        continue;
    owned.push({ rel, meta });
} owned.sort((a, b) => b.meta.expiresAt - a.meta.expiresAt); let bytes = 0; const items = []; for (const o of owned) {
    bytes += o.meta.bytes;
    if (o.meta.expiresAt > now && bytes <= 64 * 1024 * 1024)
        continue;
    const image = await safePath(root, o.rel.slice(0, -5));
    if (apply) {
        await unlink(image).catch(e => { if ((e as NodeJS.ErrnoException).code !== 'ENOENT')
            throw e; });
        await unlink(await safePath(root, o.rel));
    }
    items.push({ path: o.rel, kind: 'workbench-poster', status: 'cleaned', removed: apply ? 1 : 0 });
} return items; }
