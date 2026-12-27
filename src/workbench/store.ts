import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readdir, lstat, readFile, unlink } from 'node:fs/promises';
import path from 'node:path';
import { config } from '../core/config.js';
import { safePath, atomicJson, readJson } from '../core/ops-storage.js';
import { publicOutput } from '../core/public-output.js';
import { currentOpsTask } from '../core/ops-audit.js';
import { AppError } from '../core/errors.js';
import { parseDouyinMedia } from '../adapters/douyin/model.js';
import type { WorkBatch, WorkItem, WorkRef, MediaSourceRecord } from './types.js';
export const INDEX_TTL = 24 * 60 * 60 * 1000, INDEX_MAX_BYTES = 16 * 1024 * 1024, INDEX_MAX_BATCHES = 64;
export const mediaKey = (ref: WorkRef) => createHash('sha256').update(JSON.stringify([ref.platform, ref.id])).digest('hex');
export const sourceKey = (ref: WorkRef, account: string, identity: string) => createHash('sha256').update(JSON.stringify([ref.platform, ref.id, account, identity])).digest('hex');
const text = (x: unknown, max = 20000) => typeof x === 'string' ? (publicOutput(x.slice(0, max)) as string) : undefined;
const web = (x: unknown) => { if (typeof x !== 'string' || publicOutput(x) !== x)
    return undefined; try {
    const u = new URL(x);
    return /^https?:$/.test(u.protocol) && !u.username && !u.password ? u.href : undefined;
}
catch {
    return undefined;
} };
const pageURL = (x: unknown) => { const s = web(x); if (!s)
    return; const u = new URL(s); for (const k of [...u.searchParams.keys()])
    if (!['v', 'p'].includes(k))
        u.searchParams.delete(k); u.hash = ''; return u.href; };
function item(raw: any, platform: string, index: number): WorkItem {
    const r = raw?.ref ?? { platform: raw?.platform ?? platform, id: String(raw?.id ?? raw?.bvid ?? 'position-' + index) }, ref = { platform: String(r.platform ?? platform), id: String(r.id ?? 'position-' + index) };
    const attachments = Array.isArray(raw?.attachments) ? raw.attachments : [], body = text(raw?.text ?? raw?.description);
    return { key: mediaKey(ref) + '.' + index, position: index, ref, type: text(raw?.type, 40) ?? (raw?.video || raw?.durationSec !== undefined ? 'video' : raw?.text ? 'text' : 'unknown'), title: text(raw?.title, 1000), text: body, textTruncated: typeof (raw?.text ?? raw?.description) === 'string' && (raw.text ?? raw.description).length > 20000, author: text(raw?.author, 500), publishedAt: text(raw?.publishedAt, 100), url: pageURL(raw?.url), stats: raw?.stats ? publicOutput(raw.stats) : undefined, durationSec: Number.isFinite(raw?.video?.durationSec ?? raw?.durationSec) ? Number(raw?.video?.durationSec ?? raw.durationSec) : undefined, images: [raw?.coverUrl, ...attachments.filter((a: any) => a.type === 'image').map((a: any) => a.url)].map(web).filter((v): v is string => !!v).slice(0, 12), video: raw?.type === 'video' || !!raw?.video || raw?.durationSec !== undefined || attachments.some((a: any) => a.type === 'video'), ...(raw?.ref?.parent?.id ? { parentId: String(raw.ref.parent.id) } : {}), bodyState: body !== undefined ? 'body' : 'summary' };
}
export async function readBatches(root = config.dataDir): Promise<WorkBatch[]> {
    const dir = await safePath(root, 'workbench');
    let names: string[];
    try {
        names = await readdir(dir);
    }
    catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT')
            return [];
        throw e;
    }
    const batches: WorkBatch[] = [];
    for (const name of names.filter(n => /^batch[.][a-f0-9-]{36}[.]json$/.test(n))) {
        const b = await readJson<WorkBatch | null>(root, path.join('workbench', name), () => null);
        if (b?.owner === 'omni-workbench-v1' && b.version === 1 && b.expiresAt > Date.now() && Array.isArray(b.items))
            batches.push(b);
    }
    return batches.sort((a, b) => b.collectedAt.localeCompare(a.collectedAt));
}
export async function readSource(ref: WorkRef, root = config.dataDir, account = 'default', identity?: string): Promise<MediaSourceRecord | null> {
    const keys = identity ? [sourceKey(ref, account, identity)] : ['managed', 'anonymous', 'caller-declared', 'local', 'unknown'].map(i => sourceKey(ref, account, i));
    const found: MediaSourceRecord[] = [];
    for (const key of [...keys, mediaKey(ref)]) {
        const r = await readJson<MediaSourceRecord | null>(root, path.join('cache/video-preview/sources', key + '.json'), () => null);
        if (r?.owner === 'omni-preview-source-v1' && r.version === 1 && r.ref.platform === ref.platform && r.ref.id === ref.id && r.account === account && (!identity || r.identity === identity) && r.expiresAt > Date.now() && !found.some(x => x.identity === r.identity))
            found.push(r);
    }
    if (found.length > 1)
        throw new AppError('invalid_argument', '该条目有多种来源身份，请显式选择 identity', { hint: '面板会自动使用所选原批次的账号与身份；不会借用最近一次的其他来源' });
    return found[0] ?? null;
}
function extractSources(value: any, ref: WorkRef, ctx: Record<string, any>): MediaSourceRecord {
    const videos: {
        url: string;
        width?: number;
        height?: number;
        kind?: string;
    }[] = [], audios: string[] = [], subtitles: {
        url: string;
        format: string;
        language?: string;
    }[] = [], images: string[] = [];
    const visit = (x: any, depth = 0) => {
        if (!x || depth > 9 || typeof x !== 'object')
            return;
        if (Array.isArray(x)) {
            for (const v of x.slice(0, 200))
                visit(v, depth + 1);
            return;
        }
        const url = web(x.url ?? x.baseUrl ?? x.base_url);
        if (url) {
            if (x.type === 'image' || x.kind === 'image')
                images.push(url);
            else if (x.kind === 'audio' || x.type === 'audio' || String(x.mime ?? x.mimeType ?? '').startsWith('audio/'))
                audios.push(url);
            else if (/subtitle|caption|timedtext/.test(String(x.kind ?? x.type ?? '')) || /timedtext/.test(url))
                subtitles.push({ url, format: String(x.format ?? 'json3'), language: text(x.language ?? x.languageCode, 20) });
            else if (x.kind === 'video' || x.type === 'video' || String(x.mime ?? x.mimeType ?? '').startsWith('video/') || x.height)
                videos.push({ url, width: Number.isFinite(x.width) && x.width > 0 ? x.width : undefined, height: Number.isFinite(x.height) ? x.height : undefined, kind: String(x.source ?? x.kind ?? 'candidate') });
        }
        for (const [k, v] of Object.entries(x))
            if (!/raw|relations|comments|cookie|authorization|csrf|password|token|storage/i.test(k))
                visit(v, depth + 1);
    };
    visit({ attachments: (value?.attachments ?? value?.item?.attachments ?? []).filter((a: any) => !a.ref?.content || a.ref.content.platform === ref.platform && a.ref.content.id === ref.id), streams: value?.streams, audios: value?.audios, subtitles: value?.subtitles });
    // Ordinary Douyin content exposes its native video as raw-only attachment.
    // Map only this item's proven native video, never recursively visit raw.
    const native = value?.raw, nativeVideo = native?.video;
    if (ctx.platform === 'douyin' && ['search', 'list', 'detail'].includes(ctx.operation) && ref.platform === 'douyin' && value?.type === 'video' && value.ref?.platform === ref.platform && value.ref?.id === ref.id && native?.aweme_id === ref.id && nativeVideo && typeof nativeVideo === 'object' && !Array.isArray(nativeVideo) && (value.attachments ?? []).some((a: any) => a.type === 'video' && a.url === undefined && a.raw && typeof a.raw === 'object' && !Array.isArray(a.raw) && a.ref?.content?.platform === ref.platform && a.ref.content.id === ref.id)) {
        try {
            // The existing platform mapper owns play_addr / bit_rate order.
            // Omit other native fields such as images, comments and relations.
            const mapped = parseDouyinMedia({ aweme_id: native.aweme_id, video: nativeVideo }, { platform: 'douyin', id: ref.id });
            for (const attachment of mapped.attachments) {
                const url = web(attachment.url), raw: any = attachment.raw;
                if (attachment.type !== 'video' || !url)
                    continue;
                const dimensions = raw?.play_addr && typeof raw.play_addr === 'object' && !Array.isArray(raw.play_addr) ? raw.play_addr : raw;
                const width = typeof dimensions?.width === 'number' && Number.isFinite(dimensions.width) && dimensions.width > 0 ? dimensions.width : undefined;
                const height = typeof dimensions?.height === 'number' && Number.isFinite(dimensions.height) && dimensions.height > 0 ? dimensions.height : undefined;
                videos.push({ url, width, height, kind: 'native' });
            }
        } catch (error) {
            if (!(error instanceof AppError) || !['invalid_argument', 'parse_failed', 'unsupported'].includes(error.code))
                throw error;
        }
    }
    for (const s of value?.streams ?? [])
        if (web(s.url) && !videos.some(v => v.url === s.url))
            videos.push({ url: s.url, width: Number.isFinite(s.width) && s.width > 0 ? s.width : undefined, height: s.height, kind: s.source });
    for (const s of value?.audios ?? [])
        if (web(s.url))
            audios.push(s.url);
    return { version: 1, owner: 'omni-preview-source-v1', ref, pageUrl: pageURL(value?.item?.url ?? value?.url ?? value?.source?.pageUrl), cid: Number.isSafeInteger(value?.cid) ? value.cid : undefined, account: ctx.account ?? 'default', identity: ctx.identity ?? 'unknown', expiresAt: Date.now() + INDEX_TTL, videos: videos.slice(0, 32), audios: audios.slice(0, 16), subtitles: subtitles.slice(0, 16), images: images.slice(0, 16) };
}
/** Positive projection only. The acquisition result and its source ordering stay untouched. */
export async function recordWorkbench(value: unknown, ctx: {
    operation: string;
    platform?: string;
    account?: string;
    identity?: string;
    id?: string;
    capturePosters?: boolean;
}, root = config.dataDir): Promise<string | undefined> {
    if (!['search', 'list', 'detail', 'comments', 'sources', 'resolve_media', 'clip', 'messages-analyze', 'messages_analyze'].includes(ctx.operation))
        return undefined;
    const v: any = value;
    if (!v || typeof v !== 'object' || v.code || v.ok === false)
        return undefined;
    const platform = ctx.operation.startsWith('messages') ? 'multiple' : ctx.platform ?? v.platform ?? v.item?.ref?.platform ?? v.ref?.platform ?? 'bilibili';
    let raw: any[] = [];
    if (Array.isArray(v.positions))
        raw = v.positions.map((p: any) => p.kind === 'content' ? p.item : { type: 'other' });
    else if (Array.isArray(v.comments))
        raw = v.comments.map((c: any) => ({ ...c, type: 'comment' }));
    else if (Array.isArray(v.items) && !ctx.operation.startsWith('messages'))
        raw = v.items;
    else if (v.item)
        raw = [{ ...v.item, ...v.item.text === undefined && v.item.description === undefined && typeof v.description === 'string' ? { description: v.description } : {} }];
    else if (v.ref || v.id || v.bvid)
        raw = [v];
    const items = raw.map((x, i) => { const mapped = item(x, platform, i); if (ctx.operation === 'comments') {
        const c = x?.ref?.content ?? v.content ?? (ctx.id ? { platform, id: ctx.id } : undefined);
        if (c?.id)
            mapped.contentRef = { platform: String(c.platform ?? platform), id: String(c.id) };
    } return mapped; });
    const actualIdentity = currentOpsTask()?.identity;
    const observed = v.source?.collectedAt ?? v.fetchedAt;
    const batch: WorkBatch = { version: 1, owner: 'omni-workbench-v1', id: 'batch.' + randomUUID(), operation: ctx.operation, platform, account: ctx.account ?? 'default', identity: actualIdentity && actualIdentity !== 'unknown' ? actualIdentity : ctx.identity ?? 'unknown', collectedAt: typeof observed === 'string' && Number.isFinite(Date.parse(observed)) ? observed : new Date().toISOString(), expiresAt: Date.now() + INDEX_TTL, items, ...ctx.operation.startsWith('messages') ? { analysis: publicOutput(v) } : {} };
    // Retain every native position. Bound long bodies explicitly instead of
    // silently dropping the second half of a legitimate 1000-item batch.
    while (Buffer.byteLength(JSON.stringify(batch)) > 8 * 1024 * 1024) {
        let changed = false;
        for (const it of items)
            if (it.text && it.text.length > 1) {
                it.text = it.text.slice(0, Math.ceil(it.text.length / 2));
                it.textTruncated = true;
                changed = true;
            }
        if (!changed)
            throw new AppError('unsupported', '本批元数据超过工作台摘要预算，请缩小单批读取量');
    }
    const dir = await safePath(root, 'workbench');
    await mkdir(dir, { recursive: true });
    await safePath(root, 'workbench');
    await atomicJson(root, path.join('workbench', batch.id + '.json'), batch);
    const sourceDir = await safePath(root, 'cache/video-preview/sources');
    await mkdir(sourceDir, { recursive: true });
    await safePath(root, 'cache/video-preview/sources');
    for (let i = 0; i < items.length; i++) {
        const it = items[i]!;
        if (it.type === 'other')
            continue;
        const source = extractSources(raw[i], it.ref, ctx);
        if (['sources', 'resolve_media'].includes(ctx.operation)) {
            const all = extractSources(v, it.ref, ctx);
            source.videos = all.videos;
            source.audios = all.audios;
            source.subtitles = all.subtitles;
            source.pageUrl ??= all.pageUrl;
        }
        if (!it.video && !source.videos.length && !source.subtitles.length)
            continue;
        const prior = await readSource(it.ref, root, batch.account, batch.identity);
        await atomicJson(root, path.join('cache/video-preview/sources', sourceKey(it.ref, batch.account, batch.identity) + '.json'), { ...source, identity: batch.identity, cid: source.cid ?? prior?.cid, pageUrl: source.pageUrl ?? prior?.pageUrl, videos: source.videos.length ? source.videos : prior?.videos ?? [], audios: source.audios.length ? source.audios : prior?.audios ?? [], subtitles: source.subtitles.length ? source.subtitles : prior?.subtitles ?? [] });
    }
    if (ctx.capturePosters && v.cached !== true && v.fromSnapshot !== true)
        await import('./posters.js').then(m => m.cachePosters(batch, root));
    await cleanupWorkbench(root, true);
    return batch.id;
}
export async function cleanupWorkbench(root = config.dataDir, apply = false, now = Date.now()) {
    const dir = await safePath(root, 'workbench');
    let names: string[];
    try {
        names = await readdir(dir);
    }
    catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT')
            return [];
        throw e;
    }
    const owned: {
        name: string;
        bytes: number;
        time: number;
        expired: boolean;
    }[] = [];
    for (const name of names.filter(n => /^batch[.][a-f0-9-]{36}[.]json$/.test(n))) {
        const p = await safePath(root, path.join('workbench', name)), b = await readJson<WorkBatch | null>(root, path.join('workbench', name), () => null);
        if (b?.owner !== 'omni-workbench-v1' || b.version !== 1 || b.id + '.json' !== name)
            continue;
        owned.push({ name, bytes: (await lstat(p)).size, time: Date.parse(b.collectedAt), expired: b.expiresAt <= now });
    }
    owned.sort((a, b) => b.time - a.time);
    let bytes = 0, count = 0;
    const result = [];
    for (const entry of owned) {
        bytes += entry.bytes;
        count++;
        if (entry.expired || count > INDEX_MAX_BATCHES || bytes > INDEX_MAX_BYTES) {
            if (apply)
                await unlink(await safePath(root, path.join('workbench', entry.name)));
            result.push({ path: 'workbench/' + entry.name, kind: 'workbench', status: 'cleaned', removed: apply ? 1 : 0 });
        }
    }
    return result;
}
