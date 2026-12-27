/** Fixed internal subprocess: inherits only the selected OMNI_DATA_DIR, never a daily profile. */
import '../core/env.js';
import { parseArgs } from 'node:util';
import { Deadline } from '../core/deadline.js';
import { AppError, toErrorPayload } from '../core/errors.js';
import { config } from '../core/config.js';
import { withAccountContext } from '../core/account-context.js';
import { withSessionLease, getPage, closeAll, discardBilibiliWorkingSession } from '../core/session.js';
import { loginStatus } from '../adapters/bilibili/index.js';
import { unwrap } from '../adapters/bilibili/parse.js';
import { withOpsTask } from '../core/ops-audit.js';
import { dispatchOperation } from '../core/admission.js';
import { fetchMedia } from './network.js';
import { extractPlayerResponse, object, get } from '../adapters/youtube/extract.js';
import { shouldRouteToResearchChrome } from '../research-browser/routing.js';
import { runResearchCapture } from '../research-browser/service.js';
import { parseCues } from './preview.js';
import type { Cue } from './preview.js';
export async function observeExisting(platform: string, id: string, cid: number | undefined, account: string, deadline: Deadline): Promise<{
    status: 'available' | 'missing';
    source: string;
    cues: Cue[];
    verification?: { scheme: 'bvid-cid-v1'; bvid: string; cid: number; account: string; identity: 'managed' };
    automatic?: boolean;
}> {
    return withOpsTask({ platform, operation: 'resolve_media', identity: platform === 'youtube' ? 'anonymous' : 'managed', account, dataDir: config.dataDir, budgetMs: deadline.remaining() }, () => dispatchOperation(platform, 'resolve_media', deadline, undefined, async () => {
        if (platform === 'bilibili') {
            if (!/^BV[a-zA-Z0-9]+$/.test(id) || !Number.isSafeInteger(cid) || cid! <= 0)
                return { status: 'missing', source: 'missing-cid', cues: [] };
            return withAccountContext(account, async () => {
                if (!(await loginStatus({ deadline })).loggedIn)
                    throw new AppError('login_required', '字幕主动探测需要当前有效 B 站绑定');
                let businessFailed = false, businessError: unknown;
                try {
                    return await withSessionLease('bilibili', async lease => {
                    try {
                        const page = await getPage('bilibili', deadline);
                        const response = await page.request.get('https://api.bilibili.com/x/player/v2?bvid=' + encodeURIComponent(id) + '&cid=' + cid, { timeout: deadline.remaining() });
                        if (response.status() !== 200)
                            throw new AppError(response.status() === 429 ? 'rate_limited' : 'network_error', '平台字幕目录读取失败');
                        const body = await response.body();
                        if (body.length > 2 * 1024 * 1024)
                            throw new AppError('unsupported', '字幕目录超过预算');
                        const json = JSON.parse(body.toString('utf8'));
                        const data = unwrap<Record<string, any>>(json, '字幕目录');
                        if (data.bvid !== id || data.cid !== cid)
                            throw new AppError('parse_failed', '字幕目录与请求视频或分 P 不符');
                        const verification = { scheme: 'bvid-cid-v1' as const, bvid: id, cid: cid!, account, identity: 'managed' as const };
                        const tracks = Array.isArray(data.subtitle?.subtitles) ? data.subtitle.subtitles : [];
                        const track = tracks.find((s: any) => typeof s?.subtitle_url === 'string' && s.subtitle_url.trim().length > 0);
                        if (!track)
                            return { status: 'missing' as const, source: 'platform-no-readable-subtitles', cues: [], verification };
                        const automatic = typeof track.lan === 'string' ? { automatic: track.lan.startsWith('ai-') } : {};
                        let url = track.subtitle_url.trim();
                        if (url.startsWith('//')) url = 'https:' + url;
                        const bytes = await fetchMedia(url, 'bilibili', deadline, undefined, 2 * 1024 * 1024) as Buffer;
                        const cues = parseCues(bytes.toString('utf8'), 'bilibili-json');
                        return { status: cues.length ? 'available' as const : 'missing' as const, source: 'bilibili-existing', cues, verification, ...automatic };
                    } catch (error) {
                        businessFailed = true;
                        businessError = error;
                        throw error;
                    } finally {
                        // Drain this working session before lease, admission and audit settle.
                        try { await discardBilibiliWorkingSession(lease); }
                        catch (error) { if (!businessFailed) throw error; }
                    }
                    }, deadline);
                } catch (error) {
                    if (businessFailed) throw businessError;
                    throw error;
                }
            });
        }
        if (platform === 'youtube') {
            if (!/^[a-zA-Z0-9_-]{11}$/.test(id))
                throw new AppError('invalid_argument', 'YouTube ID 无效');
            const route = shouldRouteToResearchChrome({ platform: 'youtube', operation: 'subtitles' });
            if (route.transport === 'research-chrome') {
                const sub = await runResearchCapture({
                    platform: 'youtube',
                    operation: 'subtitles',
                    target: id,
                    timeoutMs: deadline.remaining(),
                    root: config.dataDir,
                }) as { status: 'available' | 'missing'; source: string; cues: Cue[] };
                return { status: sub.status, source: sub.source, cues: sub.cues };
            }
            const bytes = await fetchMedia('https://www.youtube.com/watch?v=' + id, 'youtube', deadline, undefined, 16 * 1024 * 1024) as Buffer;
            const player = extractPlayerResponse(bytes.toString('utf8'));
            if (get(player, 'videoDetails.videoId') !== id)
                throw new AppError('parse_failed', '字幕页面与目标视频不符');
            const tracks = get(player, 'captions.playerCaptionsTracklistRenderer.captionTracks');
            const list = Array.isArray(tracks) ? tracks : [];
            const preferred = list.find((s: any) => /^zh/.test(s.languageCode)) ?? list.find((s: any) => /^en/.test(s.languageCode)) ?? list[0];
            const track = object(preferred);
            if (typeof track?.baseUrl !== 'string')
                return { status: 'missing', source: 'platform-no-subtitles', cues: [] };
            const url = new URL(track.baseUrl);
            url.searchParams.set('fmt', 'json3');
            const body = await fetchMedia(url.href, 'youtube', deadline, undefined, 2 * 1024 * 1024) as Buffer;
            const cues = parseCues(body.toString('utf8'), 'json3');
            return { status: cues.length ? 'available' : 'missing', source: 'youtube-existing', cues };
        }
        return { status: 'missing', source: 'not-observed', cues: [] };
    }));
}
if (process.argv[1]?.replace(/\\/g, '/').endsWith('/video/subtitle-probe.js')) {
    const { values } = parseArgs({ options: { platform: { type: 'string' }, id: { type: 'string' }, cid: { type: 'string' }, account: { type: 'string' }, timeout: { type: 'string' } }, strict: true });
    try {
        const result = await observeExisting(values.platform ?? '', values.id ?? '', values.cid ? Number(values.cid) : undefined, values.account ?? 'default', new Deadline(Number(values.timeout ?? 20000)));
        await closeAll();
        process.stdout.write(JSON.stringify(result) + '\n');
    }
    catch (e) {
        await closeAll().catch(() => { });
        process.stdout.write(JSON.stringify(toErrorPayload(e, 2)) + '\n');
        process.exitCode = 1;
    }
}
