import http from 'node:http';
import { createReadStream } from 'node:fs';
import { readFile, lstat, mkdir } from 'node:fs/promises';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import path from 'node:path';
import { config } from '../core/config.js';
import { safePath, atomicJson, readJson } from '../core/ops-storage.js';
import { AppError, toErrorPayload } from '../core/errors.js';
import { readBatches, mediaKey, readSource } from './store.js';
import { ingestClip, CLIP_MAX_BODY_BYTES } from './clip.js';
import type { WorkContext, WorkRef } from './types.js';
import { prepareVideoPreview, previewStatus, previewFile, videoFrame, withPreviewRead } from '../video/preview.js';
import { asrStatus, transcribe } from '../video/asr.js';
import { downloadMedia } from '../download/service.js';
import type { DownloadCandidateInput, DownloadTargetKind } from '../download/types.js';
const initial = (): WorkContext => ({ batchId: null, itemKey: null, position: null, ref: null, playbackSeconds: 0, window: null, overview: null, subtitleRef: null, updatedAt: new Date().toISOString() });
export async function currentContext(root = config.dataDir) { const context = await readJson<WorkContext>(root, 'workbench/current-context.json', initial); if (context.batchId) {
    if (!/^batch\.[a-f0-9-]{36}$/.test(context.batchId))
        return { ...initial(), networkRequests: 0 };
    const batch = await readJson<any>(root, path.join('workbench', context.batchId + '.json'), () => null);
    if (batch?.owner !== 'omni-workbench-v1' || batch.expiresAt <= Date.now() || !batch.items?.some((i: any) => i.key === context.itemKey && i.ref.platform === context.ref?.platform && i.ref.id === context.ref?.id))
        return { ...initial(), networkRequests: 0 };
} return { ...context, networkRequests: 0 }; }
export function byteRange(header: string | undefined, size: number): {
    start: number;
    end: number;
} | null | false {
    if (!header)
        return null;
    const m = /^bytes=(\d*)-(\d*)$/.exec(header);
    if (!m || !m[1] && !m[2])
        return false;
    let start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2])), end = m[1] && m[2] ? Number(m[2]) : size - 1;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= size || end < start)
        return false;
    end = Math.min(end, size - 1);
    return { start, end };
}
const panels = new Map<string, Promise<Panel>>();
export interface Panel {
    url: string;
    port: number;
    close(): Promise<void>;
}
export interface PanelOptions {
    prepare?: typeof prepareVideoPreview;
    download?: typeof downloadMedia;
    allowedClipOrigins?: string[];
}
export function startWorkbench(root = config.dataDir, options: PanelOptions = {}): Promise<Panel> { const existing = panels.get(root); if (existing)
    return existing; const opening = openPanel(root, options); panels.set(root, opening); opening.catch(() => panels.delete(root)); return opening; }
export async function closeWorkbenches() { await Promise.all([...panels.values()].map(async (p) => (await p).close())); }
async function openPanel(root: string, options: PanelOptions): Promise<Panel> {
    const token = randomBytes(32).toString('base64url');
    let port = 0;
    const jobs = new Set<AbortController>();
    const downloadTasks = new Map<string, {
        taskId: string;
        status: 'running' | 'completed' | 'failed' | 'cancelled';
        stage: string;
        progress: number;
        message: string;
        outputPath?: string;
        files?: { path: string; bytes: number; sha256: string; format: string }[];
        error?: { code: string; message: string; hint?: string };
        controller: AbortController;
    }>();
    const cookie = () => `omni_workbench_${port}`;
    const equal = (candidate: string) => candidate.length === token.length && timingSafeEqual(Buffer.from(candidate), Buffer.from(token));
    const allowedExtensions = new Set(
        [...(options.allowedClipOrigins ?? []), ...(process.env.OMNI_CLIP_ALLOWED_ORIGINS ?? '').split(',').map(s => s.trim()).filter(Boolean)]
            .filter(o => /^chrome-extension:\/\/[a-p]{32}$/i.test(o))
    );
    const server = http.createServer(async (req, res) => {
        const origin = `http://127.0.0.1:${port}`;
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Referrer-Policy', 'no-referrer');
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' blob:; media-src 'self'; connect-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'");
        const json = (value: unknown, status = 200) => { if (res.destroyed || res.writableEnded)
            return; if (res.headersSent) {
            res.destroy();
            return;
        } res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(value)); };
        try {
            if (req.headers.host !== `127.0.0.1:${port}`) {
                json({ code: 'invalid_argument', message: '回环来源不符' }, 403);
                return;
            }
            const u = new URL(req.url ?? '/', origin), pathname = u.pathname;
            if (pathname === '/api/clip') {
                if (req.method !== 'POST') {
                    res.setHeader('Allow', 'POST');
                    json({ code: 'invalid_argument', message: '剪藏接口仅支持 POST' }, 405);
                    return;
                }
                const reqOrigin = req.headers.origin;
                if (reqOrigin && reqOrigin !== origin && !allowedExtensions.has(reqOrigin)) {
                    json({ code: 'invalid_argument', message: '剪藏来源不在白名单内' }, 403);
                    return;
                }
                const authHeader = req.headers.authorization ?? '';
                const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
                if (!equal(bearer)) {
                    json({ code: 'login_required', message: '缺少或无效的剪藏 Bearer 令牌' }, 401);
                    return;
                }
                if (!reqOrigin || (reqOrigin !== origin && !allowedExtensions.has(reqOrigin))) {
                    json({ code: 'invalid_argument', message: '剪藏请求缺少合法 Origin' }, 403);
                    return;
                }
                const declaredLen = Number(req.headers['content-length']);
                if (Number.isFinite(declaredLen) && declaredLen > CLIP_MAX_BODY_BYTES) {
                    json({ code: 'invalid_argument', message: '剪藏请求体超过 4 MiB 上限' }, 413);
                    return;
                }
                let clipBytes = 0;
                const clipParts: Buffer[] = [];
                for await (const chunk of req) {
                    clipBytes += chunk.length;
                    if (clipBytes > CLIP_MAX_BODY_BYTES) {
                        json({ code: 'invalid_argument', message: '剪藏请求体超过 4 MiB 上限' }, 413);
                        return;
                    }
                    clipParts.push(Buffer.from(chunk));
                }
                let parsedClip: unknown;
                try {
                    parsedClip = JSON.parse(Buffer.concat(clipParts).toString('utf8'));
                }
                catch {
                    json({ code: 'invalid_argument', message: '剪藏请求体不是有效 JSON' }, 400);
                    return;
                }
                json(await ingestClip(parsedClip, root), 200);
                return;
            }
            if (req.headers.origin && req.headers.origin !== origin) {
                json({ code: 'invalid_argument', message: '回环来源不符' }, 403);
                return;
            }
            if (req.method === 'GET' && pathname === '/favicon.ico') {
                res.writeHead(204);
                res.end();
                return;
            }
            if (req.method === 'GET' && ['/', '/app.js', '/panel.css'].includes(pathname)) {
                const filename = pathname === '/' ? 'index.html' : pathname.slice(1);
                const file = path.join(config.repoRoot, 'panel/public', filename);
                res.setHeader('content-type', filename.endsWith('.html') ? 'text/html; charset=utf-8' : filename.endsWith('.js') ? 'text/javascript; charset=utf-8' : 'text/css; charset=utf-8');
                res.end(await readFile(file));
                return;
            }
            const supplied = req.headers.authorization?.replace(/^Bearer /, '') ?? (req.headers.cookie ?? '').split(';').map(s => s.trim()).find(s => s.startsWith(cookie() + '='))?.slice(cookie().length + 1) ?? '';
            if (!equal(supplied)) {
                json({ code: 'login_required', message: '缺少本地工作台令牌' }, 401);
                return;
            }
            if (pathname === '/api/session' && req.method === 'POST') {
                res.setHeader('Set-Cookie', `${cookie()}=${token}; HttpOnly; SameSite=Strict; Path=/`);
                json({ ready: true });
                return;
            }
            if (req.method === 'GET' && pathname === '/api/batches') {
                const batches = await readBatches(root);
                const { imageFile } = await import('./posters.js');
                const projection = await Promise.all(batches.map(async (b) => ({ ...b, items: await Promise.all(b.items.map(async (i) => { const ready = await Promise.all(i.images.map(async (url, n) => await imageFile(url, root) ? `/api/image/${b.id}/${i.key}/${n}` : null)); return { ...i, images: ready.filter((x): x is string => !!x), missingImages: ready.filter(x => !x).length }; })) })));
                json({ batches: projection, context: await currentContext(root), asr: await asrStatus(root) });
                return;
            }
            if (req.method === 'GET' && pathname === '/api/context') {
                json(await currentContext(root));
                return;
            }
            const ref: WorkRef = { platform: u.searchParams.get('platform') ?? '', id: u.searchParams.get('id') ?? '' };
            if (req.method === 'GET' && pathname === '/api/preview') {
                const p = await previewStatus(ref, root);
                json({ preview: p ? publicPreview(p) : null });
                return;
            }
            if (req.method === 'GET' && pathname === '/api/media') {
                await withPreviewRead(ref, root, async (p) => {
                    const file = await previewFile(ref, p.media, root), size = (await lstat(file)).size, range = byteRange(req.headers.range, size);
                    if (range === false) {
                        res.writeHead(416, { 'content-range': `bytes */${size}` });
                        res.end();
                        return;
                    }
                    const start = range?.start ?? 0, end = range?.end ?? size - 1;
                    res.writeHead(range ? 206 : 200, { 'content-type': p.media.endsWith('.webm') ? 'video/webm' : 'video/mp4', 'accept-ranges': 'bytes', 'content-length': end - start + 1, ...range ? { 'content-range': `bytes ${start}-${end}/${size}` } : {} });
                    const stream = createReadStream(file, { start, end });
                    await new Promise<void>((resolve, reject) => { res.once('close', () => { stream.destroy(); resolve(); }); stream.once('error', e => { res.destroy(); reject(e); }); stream.pipe(res); });
                });
                return;
            }
            if (req.method === 'GET' && pathname === '/api/asset') {
                const file = await previewFile(ref, u.searchParams.get('file') ?? '', root);
                res.setHeader('content-type', 'image/jpeg');
                res.end(await readFile(file));
                return;
            }
            if (req.method === 'GET' && pathname.startsWith('/api/image/')) {
                const [, batchId, key, n] = pathname.slice('/api/image'.length).split('/');
                const batch = (await readBatches(root)).find(b => b.id === batchId), item = batch?.items.find(i => i.key === key);
                if (!item || !/^\d{1,2}$/.test(n ?? '') || !item.images[Number(n)])
                    throw new AppError('not_found', '没有已缓存图片');
                const { imageFile } = await import('./posters.js');
                const cached = await imageFile(item.images[Number(n)]!, root);
                if (!cached)
                    throw new AppError('not_found', '图片未在抓取时缓存，当前浏览不会补抓');
                res.setHeader('content-type', cached.mime);
                res.end(await readFile(cached.file));
                return;
            }
            if (req.method === 'GET' && pathname === '/api/download/status') {
                const taskId = u.searchParams.get('taskId') ?? '';
                const task = downloadTasks.get(taskId);
                if (!task) {
                    json({ code: 'not_found', message: '下载任务不存在' }, 404);
                    return;
                }
                const { controller: _c, ...publicTask } = task;
                json(publicTask);
                return;
            }
            if (req.method !== 'POST') {
                json({ code: 'not_found', message: '工作台路由不存在' }, 404);
                return;
            }
            if (req.headers.origin !== origin) {
                json({ code: 'invalid_argument', message: '写入请求缺少回环 Origin' }, 403);
                return;
            }
            let bytes = 0;
            const parts: Buffer[] = [];
            for await (const chunk of req) {
                bytes += chunk.length;
                if (bytes > 32 * 1024)
                    throw new AppError('invalid_argument', '面板请求过大');
                parts.push(Buffer.from(chunk));
            }
            const body = JSON.parse(Buffer.concat(parts).toString('utf8'));
            if (pathname === '/api/context') {
                if (body && typeof body === 'object' && Object.hasOwn(body, 'clear')) {
                    if (Array.isArray(body) || body.clear !== true || Object.keys(body).length !== 1)
                        throw new AppError('invalid_argument', '清空上下文只接受单一 clear:true');
                    const context = initial(), dir = await safePath(root, 'workbench');
                    await mkdir(dir, { recursive: true });
                    await atomicJson(root, 'workbench/current-context.json', context);
                    json(context);
                    return;
                }
                const batches = await readBatches(root), batch = batches.find(b => b.id === body.batchId), item = batch?.items.find(i => i.key === body.itemKey);
                if (!item)
                    throw new AppError('invalid_argument', '当前条目不属于已有批次');
                const seconds = Number(body.playbackSeconds ?? 0);
                if (!Number.isFinite(seconds) || seconds < 0)
                    throw new AppError('invalid_argument', '播放时间无效');
                const p = await previewStatus(item.ref, root);
                const context: WorkContext = { batchId: batch!.id, itemKey: item.key, position: item.position ?? batch!.items.indexOf(item), ref: item.ref, playbackSeconds: p ? Math.min(seconds, p.duration) : 0, window: p && body.window && Number.isFinite(body.window.start) && Number.isFinite(body.window.end) && body.window.start >= 0 && body.window.end > body.window.start && body.window.end <= p.duration ? body.window : null, overview: p ? p.key : null, subtitleRef: p?.subtitles.status === 'available' ? p.key : null, updatedAt: new Date().toISOString() };
                const dir = await safePath(root, 'workbench');
                await mkdir(dir, { recursive: true });
                await atomicJson(root, 'workbench/current-context.json', context);
                json(context);
                return;
            }
            if (pathname === '/api/download/cancel') {
                const taskId = typeof body?.taskId === 'string' ? body.taskId : '';
                const task = downloadTasks.get(taskId);
                if (!task)
                    throw new AppError('not_found', '下载任务不存在');
                task.controller.abort();
                if (task.status === 'running') {
                    task.status = 'cancelled';
                    task.stage = 'cancelled';
                    task.message = '已请求取消下载';
                }
                const { controller: _c, ...publicTask } = task;
                json(publicTask);
                return;
            }
            const selectedBatch = (await readBatches(root)).find(b => b.id === body.batchId), selected = selectedBatch?.items.find(i => i.key === body.itemKey && i.ref.platform === body.platform && i.ref.id === body.id);
            if (pathname === '/api/download') {
                if (!selected || !selectedBatch)
                    throw new AppError('invalid_argument', '需要原批次中的具体条目才能发起下载');
                const target = body.target as DownloadTargetKind;
                if (!['video', 'image', 'images', 'live_photo', 'cover', 'comment_image'].includes(target))
                    throw new AppError('invalid_argument', '不支持的下载目标类型');
                const taskId = `wb-dl.${randomBytes(8).toString('hex')}`;
                const controller = new AbortController();
                jobs.add(controller);
                const record = {
                    taskId,
                    status: 'running' as 'running' | 'completed' | 'failed' | 'cancelled',
                    stage: 'preparing',
                    progress: 0,
                    message: '正在准备下载任务…',
                    controller,
                };
                downloadTasks.set(taskId, record);
                const dlIdentity = selectedBatch.identity === 'managed' ? 'managed' as const : 'anonymous' as const;
                const dlRunner = options.download ?? downloadMedia;
                const resolvedId = target === 'comment_image' && selected.type === 'comment'
                    ? (selected.contentRef?.id ?? selected.ref.id)
                    : selected.ref.id;
                const resolvedCommentId = typeof body.commentId === 'string' && body.commentId
                    ? body.commentId
                    : selected.type === 'comment'
                        ? selected.ref.id
                        : undefined;
                let batchCandidates: DownloadCandidateInput[] | undefined;
                if ((target === 'image' || target === 'images' || target === 'comment_image') && selected.images?.length) {
                    batchCandidates = selected.images.map((url) => ({ kind: 'image' as const, url }));
                }
                else if (target === 'cover' && selected.images?.length) {
                    batchCandidates = [{ kind: 'image' as const, url: selected.images[0]! }];
                }
                else if (target === 'video') {
                    const cachedSource = await readSource(selected.ref, root).catch(() => null);
                    if (cachedSource?.videos?.length) {
                        const mapped: DownloadCandidateInput[] = [];
                        for (const v of cachedSource.videos) {
                            if (v.kind === 'sabr-endpoint') continue;
                            const isHls = v.kind === 'hls-manifest' || /\.m3u8(?:\?|$)/i.test(v.url);
                            mapped.push({ kind: isHls ? 'hls' : 'video', url: v.url, width: v.width, height: v.height });
                        }
                        for (const a of cachedSource.audios ?? []) {
                            mapped.push({ kind: 'audio', url: a });
                        }
                        if (mapped.length) batchCandidates = mapped;
                    }
                }
                void dlRunner({
                    platform: selected.ref.platform,
                    id: resolvedId,
                    target,
                    commentId: resolvedCommentId,
                    imageIndex: typeof body.imageIndex === 'number' ? body.imageIndex : undefined,
                    identity: dlIdentity,
                    account: selectedBatch.account,
                    slug: selected.title?.slice(0, 60),
                    ...(batchCandidates ? { candidates: batchCandidates } : {}),
                    dataDir: root,
                    signal: controller.signal,
                    onProgress: (ev) => {
                        if (record.status === 'running') {
                            record.stage = ev.stage;
                            record.progress = ev.progress ?? record.progress;
                            record.message = ev.message;
                        }
                    },
                })
                    .then((res) => {
                        record.status = 'completed';
                        record.stage = 'completed';
                        record.progress = 100;
                        record.message = '下载并核验完成';
                        (record as any).outputPath = res.outputPath;
                        (record as any).files = res.files.map((f) => ({ path: f.path, bytes: f.bytes, sha256: f.sha256, format: f.format }));
                    })
                    .catch((err) => {
                        const payload = toErrorPayload(err, 2);
                        record.status = controller.signal.aborted ? 'cancelled' : 'failed';
                        record.stage = record.status;
                        record.message = payload.message;
                        (record as any).error = { code: payload.code, message: payload.message, ...(payload.hint ? { hint: payload.hint } : {}) };
                    })
                    .finally(() => {
                        jobs.delete(controller);
                    });
                const { controller: _c, ...publicTask } = record;
                json(publicTask, 202);
                return;
            }
            if (!selected?.video)
                throw new AppError('invalid_argument', '需要原批次中的具体视频候选条目');
            const selection = { ...selected.ref, account: selectedBatch!.account, identity: selectedBatch!.identity };
            const controller = new AbortController();
            jobs.add(controller);
            res.on('close', () => { if (!res.writableEnded)
                controller.abort(); });
            try {
                if (pathname === '/api/prepare') {
                    const p = await (options.prepare ?? prepareVideoPreview)({ ...selection, signal: controller.signal }, root);
                    json({ preview: publicPreview(p) });
                    return;
                }
                if (pathname === '/api/frame') {
                    const frame = await videoFrame(selection, Number(body.seconds), root, controller.signal);
                    json({ seconds: frame.seconds, image: frame.image.toString('base64') });
                    return;
                }
                if (pathname === '/api/asr') {
                    json(await transcribe({ ...selection, enabled: body.enabled === true, language: body.language ?? 'auto', signal: controller.signal }, root));
                    return;
                }
                json({ code: 'not_found', message: '工作台操作不存在' }, 404);
            }
            finally {
                jobs.delete(controller);
            }
        }
        catch (e) {
            const payload = toErrorPayload(e, 2);
            json({ ...payload, ok: false }, payload.code === 'invalid_argument' ? 400 : 200);
        }
    });
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', () => { port = (server.address() as import('node:net').AddressInfo).port; resolve(); }); });
    const dir = await safePath(root, 'workbench');
    await mkdir(dir, { recursive: true });
    let closing: Promise<void> | undefined;
    return { url: `http://127.0.0.1:${port}/#token=${token}`, port, close: () => closing ??= (async () => { for (const job of jobs)
            job.abort(); server.closeIdleConnections(); await new Promise<void>(resolve => server.close(() => resolve())); panels.delete(root); })() };
}
function publicPreview(p: Awaited<ReturnType<typeof prepareVideoPreview>>) { return { ref: p.ref, key: p.key, duration: p.duration, width: p.width, height: p.height, createdAt: p.createdAt, expiresAt: p.expiresAt, overview: p.overview, frames: p.frames, subtitles: p.subtitles, asr: p.asr }; }
