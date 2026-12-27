import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, rename } from 'node:fs/promises';
import path from 'node:path';
import { contentAdapterFor } from '../adapters/index.js';
import { dispatchOperation } from '../core/admission.js';
import { config } from '../core/config.js';
import { Deadline } from '../core/deadline.js';
import { AppError } from '../core/errors.js';
import { resolveAccount } from '../core/accounts.js';
import { readPrincipalEpochRecord } from '../core/session.js';
import { runProcess } from '../video/process.js';
import { DOWNLOAD_PLATFORMS, resolveYtdlpExecutable } from './capabilities.js';
import {
  downloadHlsToLocalPlaylist,
  downloadToFile,
  isAllowedDownloadUrlSync,
  normalizeHighQualityImageUrl,
  sanitizeUrlForLog,
  type DnsLookupFn,
} from './network.js';
import {
  buildDownloadRelativeTarget,
  cleanupStagingDir,
  createStagingDir,
  publishBundleDirAtomically,
  publishSingleFileAtomically,
} from './storage.js';
import type {
  DownloadCandidateInput,
  DownloadProgressEvent,
  MediaDownloadRequest,
  MediaDownloadResult,
  VerifiedFileResult,
} from './types.js';
import { verifyImageFile, verifyVideoFile } from './verify.js';

export interface DownloadServiceDeps {
  fetchImpl?: typeof fetch;
  dnsLookup?: DnsLookupFn;
  skipAdmission?: boolean;
}

function emitProgress(
  req: MediaDownloadRequest,
  taskId: string,
  stage: DownloadProgressEvent['stage'],
  message: string,
  extra: Partial<Omit<DownloadProgressEvent, 'taskId' | 'stage' | 'message' | 'timestamp'>> = {},
): void {
  try {
    req.onProgress?.({
      taskId,
      stage,
      message,
      timestamp: new Date().toISOString(),
      ...extra,
    });
  } catch {
    // Progress channel failure must never break honest download delivery (R6).
  }
}

async function assertManagedAccountValid(
  platform: string,
  account: string,
  dataDir: string,
  initialEpoch?: string,
): Promise<string | undefined> {
  const base = path.join(path.resolve(dataDir), 'browser', platform);
  const resolved = resolveAccount(platform, account, { [platform]: base });
  let revoked = false;
  try {
    await lstat(path.join(resolved.profileDir, 'omni-session-revoked'));
    revoked = true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  if (revoked) {
    throw new AppError('login_required', `账号 ${platform}/${account} 已撤销，停止下载`, {
      hint: '请重新人工登录后再试',
    });
  }
  const epochRecord = await readPrincipalEpochRecord(resolved.profileDir);
  if (initialEpoch !== undefined && epochRecord?.principalEpoch !== initialEpoch) {
    throw new AppError('login_required', `账号 ${platform}/${account} 代次已变更，已中止下载`, {
      hint: '请使用新授权上下文重新发起下载',
    });
  }
  return epochRecord?.principalEpoch;
}

function biliMirrorBonus(raw: string, platform: string): number {
  if (platform !== 'bilibili') return 0;
  try {
    const h = new URL(raw).hostname.toLowerCase();
    if (/^upos-sz-(?:mirrorcos|estgoss|mirrorali).*\.bilivideo\.com$/.test(h)) return 600_000_000;
    if (/^upos-.*\.bilivideo\.com$/.test(h)) return 400_000_000;
    if (h.endsWith('.bilivideo.com') && !h.includes('mcdn')) return 200_000_000;
    return 0;
  } catch {
    return 0;
  }
}

function scoreVideoCandidate(c: DownloadCandidateInput, platform: string): number {
  const allowedScore = isAllowedDownloadUrlSync(c.url, platform, platform === 'xiaohongshu') ? 1_000_000_000 : 0;
  const mirrorScore = biliMirrorBonus(c.url, platform);
  const resScore = (c.height ?? 0) * 10_000;
  const bwScore = Math.min(c.bandwidth ?? 0, 9_999);
  return allowedScore + mirrorScore + resScore + bwScore;
}

function scoreAudioCandidate(c: DownloadCandidateInput, platform: string): number {
  const allowedScore = isAllowedDownloadUrlSync(c.url, platform) ? 1_000_000_000 : 0;
  const mirrorScore = biliMirrorBonus(c.url, platform);
  return allowedScore + mirrorScore + (c.bandwidth ?? 0);
}

function extractBilibiliDashBackups(raw: any, expectedDurationSec?: number): DownloadCandidateInput[] {
  const dash = raw?.dash ?? raw?.raw?.dash ?? raw?.playurl?.dash ?? raw?.data?.dash;
  if (!dash || typeof dash !== 'object') return [];
  const out: DownloadCandidateInput[] = [];
  const pushList = (entries: unknown, kind: 'video' | 'audio') => {
    if (!Array.isArray(entries)) return;
    for (const s of entries) {
      if (!s || typeof s !== 'object') continue;
      const urls = [
        ...(Array.isArray((s as any).backupUrl) ? (s as any).backupUrl : []),
        ...(Array.isArray((s as any).backup_url) ? (s as any).backup_url : []),
      ];
      for (const u of urls) {
        if (typeof u !== 'string' || !u) continue;
        const candidateBase = {
          kind,
          ...(typeof (s as any).mimeType === 'string' ? { mime: (s as any).mimeType } : {}),
          ...(typeof (s as any).width === 'number' ? { width: (s as any).width } : {}),
          ...(typeof (s as any).height === 'number' ? { height: (s as any).height } : {}),
          ...(typeof (s as any).bandwidth === 'number' ? { bandwidth: (s as any).bandwidth } : {}),
          ...(typeof (s as any).id === 'number' ? { qualityId: (s as any).id } : {}),
          ...(typeof (s as any).codecs === 'string' ? { codec: (s as any).codecs } : {}),
          ...(expectedDurationSec !== undefined ? { durationSec: expectedDurationSec } : {}),
        };
        out.push({ ...candidateBase, url: u });
        try {
          const parsed = new URL(u);
          if (/^upos-sz-mirrorhwo\d*\.bilivideo\.com$/i.test(parsed.hostname) && parsed.pathname.includes('/upgcxcode/')) {
            parsed.hostname = 'upos-sz-mirrorcos.bilivideo.com';
            out.push({ ...candidateBase, url: parsed.href });
          }
        } catch {
          // ignore malformed backup URL
        }
      }
    }
  };
  pushList((dash as any).video, 'video');
  pushList((dash as any).audio, 'audio');
  return out;
}

function mapAttachmentsToCandidates(attachments: readonly any[], expectedDurationSec?: number): DownloadCandidateInput[] {
  const out: DownloadCandidateInput[] = [];
  for (const a of attachments) {
    if (!a?.url || typeof a.url !== 'string') continue;
    if (a.raw?.kind === 'sabr-endpoint' || a.ref?.id === 'serverAbrStreamingUrl') continue;
    const isHls = a.mime === 'application/vnd.apple.mpegurl' || a.raw?.kind === 'hls-manifest' || /\.m3u8(?:\?|$)/i.test(a.url);
    const kind: DownloadCandidateInput['kind'] = isHls
      ? 'hls'
      : a.kind === 'audio' || a.type === 'audio'
        ? 'audio'
        : a.type === 'image'
          ? 'image'
          : 'video';
    out.push({
      kind,
      url: a.url,
      ...(a.mime ? { mime: a.mime } : {}),
      ...(typeof a.width === 'number' ? { width: a.width } : typeof a.raw?.width === 'number' ? { width: a.raw.width } : {}),
      ...(typeof a.height === 'number' ? { height: a.height } : typeof a.raw?.height === 'number' ? { height: a.raw.height } : {}),
      ...(typeof a.bandwidth === 'number' ? { bandwidth: a.bandwidth } : {}),
      ...(typeof a.qualityId === 'number' ? { qualityId: a.qualityId } : {}),
      ...(typeof a.codec === 'string' ? { codec: a.codec } : {}),
      ...(expectedDurationSec !== undefined ? { durationSec: expectedDurationSec } : {}),
    });
  }
  return out;
}

export async function downloadMedia(
  req: MediaDownloadRequest,
  deps: DownloadServiceDeps = {},
): Promise<MediaDownloadResult> {
  const startedMs = Date.now();
  const taskId = `dl.${randomUUID()}`;
  const dataDir = req.dataDir ? path.resolve(req.dataDir) : config.dataDir;
  const deadline = new Deadline(req.timeoutMs ?? 120_000);

  if (!DOWNLOAD_PLATFORMS.includes(req.platform as any)) {
    throw new AppError('invalid_argument', `不支持的平台：${req.platform}`);
  }
  if (!req.id || typeof req.id !== 'string' || !req.id.trim()) {
    throw new AppError('invalid_argument', '必须显式指定内容 id');
  }
  if (req.id.startsWith('group.') || req.id.startsWith('r8.')) {
    throw new AppError('invalid_argument', '输入源自 F09 R8 派生分组，请先定位明确原始成员再下载');
  }
  if (req.target === 'comment_image' && !req.commentId && !req.candidates?.length) {
    throw new AppError('invalid_argument', '下载评论配图必须显式指定 commentId');
  }

  const account = req.account ?? 'default';
  let initialEpoch: string | undefined;
  if (req.identity === 'managed') {
    initialEpoch = await assertManagedAccountValid(req.platform, account, dataDir);
  }

  emitProgress(req, taskId, 'preparing', `正在准备 ${req.platform}/${req.id} (${req.target})`, { progress: 0 });

  let candidates: DownloadCandidateInput[] = req.candidates ?? [];
  let expectedDurationSec: number | undefined;
  let coverUrl: string | undefined;

  if (candidates.length === 0) {
    const adapter = contentAdapterFor(req.platform);
    const ref = { platform: req.platform, id: req.id };
    const callOpts = {
      timeoutMs: deadline.remaining(),
      signal: req.signal,
      ...(req.identity ? { identity: req.identity } : {}),
    };

    if (req.target === 'cover') {
      const detail = await adapter.detail(ref, callOpts as any);
      coverUrl = detail.item.coverUrl ?? detail.item.attachments?.find((a) => a.type === 'image')?.url;
      if (!coverUrl) {
        throw new AppError('not_found', '该内容未提供可用封面图候选');
      }
      candidates = [{ kind: 'image', url: coverUrl }];
    } else if (req.target === 'comment_image') {
      const commentsRes = await adapter.comments(ref, callOpts as any);
      const comment = commentsRes.comments.find((c) => c.ref.id === req.commentId);
      if (!comment) {
        throw new AppError('not_found', `未找到指定评论：${req.commentId}`);
      }
      candidates = mapAttachmentsToCandidates(comment.attachments ?? []).filter((c) => c.kind === 'image');
      if (candidates.length === 0) {
        throw new AppError('not_found', `评论 ${req.commentId} 未包含可下载的图片附件`);
      }
    } else {
      let media: any;
      try {
        media = await adapter.resolveMedia(ref, callOpts as any);
      } catch (mediaErr) {
        if (req.platform !== 'x' && req.platform !== 'youtube') throw mediaErr;
      }
      const detail = await adapter.detail(ref, callOpts as any).catch(() => undefined);
      expectedDurationSec = detail?.item.video?.durationSec;
      candidates = [
        ...mapAttachmentsToCandidates(media?.attachments ?? [], expectedDurationSec),
        ...(req.platform === 'bilibili' ? extractBilibiliDashBackups(media?.raw, expectedDurationSec) : []),
      ];
      if (candidates.length === 0 && detail?.item.attachments?.length) {
        candidates = mapAttachmentsToCandidates(detail.item.attachments, expectedDurationSec);
      }
    }
  }

  const canTryControlledYouTubeYtdlp =
    req.platform === 'youtube' &&
    req.target === 'video' &&
    (!req.identity || req.identity === 'anonymous') &&
    /^[A-Za-z0-9_-]{11}$/.test(req.id) &&
    !deps.fetchImpl;

  if (candidates.length === 0 && !canTryControlledYouTubeYtdlp) {
    throw new AppError('not_found', `未解析到 ${req.platform}/${req.id} 的可用媒体候选`, {
      hint: '请重新解析该条目或确认内容未被删除/设为私密',
    });
  }

  const stagingDir = await createStagingDir(dataDir, taskId);
  let committed = false;
  let totalRetries = 0;
  let totalBytesDownloaded = 0;

  try {
    const runWithAdmission = async <T>(work: () => Promise<T>): Promise<T> => {
      if (deps.skipAdmission) return work();
      return dispatchOperation(req.platform, 'media_download', deadline, req.signal, work);
    };

    const recheckAuth = async () => {
      if (req.identity === 'managed') {
        await assertManagedAccountValid(req.platform, account, dataDir, initialEpoch);
      }
    };

    // === IMAGE / COVER / COMMENT_IMAGE (Single Image) ===
    if (req.target === 'image' || req.target === 'cover' || req.target === 'comment_image') {
      const imgCandidates = candidates.filter((c) => c.kind === 'image');
      if (imgCandidates.length === 0) {
        throw new AppError('not_found', `未找到 ${req.target} 图片候选`);
      }
      if (imgCandidates.length > 1 && req.imageIndex === undefined) {
        throw new AppError('invalid_argument', `存在 ${imgCandidates.length} 张候选图片，请显式指定 imageIndex（0..${imgCandidates.length - 1}）`, {
          hint: JSON.stringify(imgCandidates.map((c, idx) => ({ index: idx, url: sanitizeUrlForLog(c.url) }))),
        });
      }
      const chosenIdx = req.imageIndex ?? 0;
      const chosen = imgCandidates[chosenIdx];
      if (!chosen) {
        throw new AppError('invalid_argument', `imageIndex=${chosenIdx} 越界（共 ${imgCandidates.length} 张）`);
      }

      const normalizedUrl = normalizeHighQualityImageUrl(chosen.url, req.platform);
      const stageRaw = path.join(stagingDir, 'raw.img');

      emitProgress(req, taskId, 'transferring', `正在下载图片 (${req.target})`, { progress: 10, currentItem: 1, totalItems: 1 });
      await recheckAuth();
      const dlOutcome = await runWithAdmission(() =>
        downloadToFile({
          platform: req.platform,
          url: normalizedUrl,
          destFile: stageRaw,
          deadline,
          signal: req.signal,
          rateLimitBytesPerSec: req.rateLimitBytesPerSec,
          maxRetries: req.maxRetries,
          allowXhsHttpImage: req.platform === 'xiaohongshu',
          headers: chosen.headers,
          fetchImpl: deps.fetchImpl,
          dnsLookup: deps.dnsLookup,
          onBytes: (bytes, total) => {
            emitProgress(req, taskId, 'transferring', '图片传输中', {
              bytesDownloaded: bytes,
              ...(total ? { totalBytes: total, progress: Math.min(85, Math.round((bytes / total) * 80) + 10) } : {}),
            });
          },
        }),
      );
      totalRetries += dlOutcome.retries;
      totalBytesDownloaded += dlOutcome.bytes;

      emitProgress(req, taskId, 'verifying', '正在校验图片魔数与真实解码', { progress: 90 });
      const verified = await verifyImageFile(stageRaw, deadline, req.signal);
      const ext = verified.format === 'jpeg' ? 'jpg' : verified.format;
      const relativeTarget = buildDownloadRelativeTarget({
        platform: req.platform,
        id: req.id,
        slug: req.slug,
        target: req.target,
        ext,
        ...(req.target === 'image' && imgCandidates.length > 1 ? { imageIndex: chosenIdx } : {}),
        ...(req.target === 'comment_image' ? { commentId: req.commentId, imageIndex: imgCandidates.length > 1 ? chosenIdx : undefined } : {}),
      });

      const published = await publishSingleFileAtomically({
        dataDir,
        stagingFile: stageRaw,
        relativeTarget,
        budgetMs: deadline.remaining(),
        signal: req.signal,
      });
      committed = published.committed;

      const fileResult: VerifiedFileResult = {
        path: published.finalPath,
        bytes: verified.bytes,
        sha256: verified.sha256,
        format: verified.format,
        width: verified.width,
        height: verified.height,
        sourceRef: {
          platform: req.platform,
          id: req.id,
          target: req.target,
          ...(req.imageIndex !== undefined ? { index: chosenIdx } : {}),
          ...(req.commentId ? { commentId: req.commentId } : {}),
        },
      };

      emitProgress(req, taskId, 'completed', '下载并核验完成', { progress: 100 });
      return {
        ok: true,
        taskId,
        platform: req.platform,
        id: req.id,
        target: req.target,
        outputPath: published.finalPath,
        files: [fileResult],
        stats: { elapsedMs: Date.now() - startedMs, retries: totalRetries, bytesDownloaded: totalBytesDownloaded },
      };
    }

    // === IMAGES / LIVE_PHOTO (Multi-file Bundle + manifest.json) ===
    if (req.target === 'images' || req.target === 'live_photo') {
      const imgCandidates = candidates.filter((c) => c.kind === 'image');
      const videoCandidates = candidates.filter((c) => c.kind === 'video');
      if (imgCandidates.length === 0) {
        throw new AppError('not_found', '未找到可下载的图片列表');
      }
      if (req.target === 'live_photo' && videoCandidates.length === 0) {
        throw new AppError('not_found', '未找到实况图配对视频轨');
      }

      const bundleStage = path.join(stagingDir, 'bundle');
      await mkdir(bundleStage, { recursive: true });
      const files: VerifiedFileResult[] = [];
      const manifestItems: Record<string, unknown>[] = [];

      for (let i = 0; i < imgCandidates.length; i++) {
        await recheckAuth();
        const item = imgCandidates[i]!;
        const num = String(i + 1).padStart(2, '0');
        const rawImg = path.join(bundleStage, `${num}.tmp`);
        emitProgress(req, taskId, 'transferring', `正在下载第 ${i + 1}/${imgCandidates.length} 张原图`, {
          currentItem: i + 1,
          totalItems: imgCandidates.length,
          progress: Math.round(((i + 0.3) / imgCandidates.length) * 85),
        });

        const dlOutcome = await runWithAdmission(() =>
          downloadToFile({
            platform: req.platform,
            url: normalizeHighQualityImageUrl(item.url, req.platform),
            destFile: rawImg,
            deadline,
            signal: req.signal,
            rateLimitBytesPerSec: req.rateLimitBytesPerSec,
            maxRetries: req.maxRetries,
            allowXhsHttpImage: req.platform === 'xiaohongshu',
            headers: item.headers,
            fetchImpl: deps.fetchImpl,
            dnsLookup: deps.dnsLookup,
          }),
        );
        totalRetries += dlOutcome.retries;
        totalBytesDownloaded += dlOutcome.bytes;

        const verified = await verifyImageFile(rawImg, deadline, req.signal);
        const ext = verified.format === 'jpeg' ? 'jpg' : verified.format;
        const finalName = `${num}.${ext}`;
        await rename(rawImg, path.join(bundleStage, finalName));

        manifestItems.push({
          index: i,
          kind: 'image',
          filename: finalName,
          sha256: verified.sha256,
          bytes: verified.bytes,
          format: verified.format,
          width: verified.width,
          height: verified.height,
          status: 'verified',
          sourceUrl: sanitizeUrlForLog(item.url),
        });
        files.push({
          path: finalName,
          bytes: verified.bytes,
          sha256: verified.sha256,
          format: verified.format,
          width: verified.width,
          height: verified.height,
          sourceRef: { platform: req.platform, id: req.id, target: req.target, index: i },
        });

        if (req.target === 'live_photo') {
          const pairedVid = videoCandidates.find((v) => v.pairIndex === i) ?? videoCandidates[i];
          if (pairedVid) {
            const rawVid = path.join(bundleStage, `${num}-live.tmp.mp4`);
            const vOutcome = await runWithAdmission(() =>
              downloadToFile({
                platform: req.platform,
                url: pairedVid.url,
                destFile: rawVid,
                deadline,
                signal: req.signal,
                rateLimitBytesPerSec: req.rateLimitBytesPerSec,
                maxRetries: req.maxRetries,
                headers: pairedVid.headers,
                fetchImpl: deps.fetchImpl,
                dnsLookup: deps.dnsLookup,
              }),
            );
            totalRetries += vOutcome.retries;
            totalBytesDownloaded += vOutcome.bytes;
            const vVerified = await verifyVideoFile(rawVid, deadline, req.signal, { fullDecode: true });
            const vName = `${num}-live.mp4`;
            await rename(rawVid, path.join(bundleStage, vName));
            manifestItems.push({
              index: i,
              kind: 'live_video',
              filename: vName,
              sha256: vVerified.sha256,
              bytes: vVerified.bytes,
              format: vVerified.format,
              width: vVerified.width,
              height: vVerified.height,
              durationSec: vVerified.durationSec,
              status: 'verified',
              sourceUrl: sanitizeUrlForLog(pairedVid.url),
            });
            files.push({
              path: vName,
              bytes: vVerified.bytes,
              sha256: vVerified.sha256,
              format: vVerified.format,
              width: vVerified.width,
              height: vVerified.height,
              durationSec: vVerified.durationSec,
              streams: vVerified.streams,
              sourceRef: { platform: req.platform, id: req.id, target: 'live_photo', index: i },
            });
          }
        }
      }

      const relativeTargetDir = buildDownloadRelativeTarget({
        platform: req.platform,
        id: req.id,
        slug: req.slug,
        target: req.target,
      });

      const manifest = {
        version: 1,
        taskId,
        platform: req.platform,
        id: req.id,
        target: req.target,
        collectedAt: new Date().toISOString(),
        items: manifestItems,
      };

      emitProgress(req, taskId, 'verifying', '正在原子发布图集与清单', { progress: 95 });
      const published = await publishBundleDirAtomically({
        dataDir,
        stagingBundleDir: bundleStage,
        relativeTargetDir,
        manifest,
        budgetMs: deadline.remaining(),
        signal: req.signal,
      });
      committed = published.committed;

      const resolvedFiles = files.map((f) => ({
        ...f,
        path: path.join(published.finalDir, f.path),
      }));

      emitProgress(req, taskId, 'completed', '图集下载并核验完成', { progress: 100 });
      return {
        ok: true,
        taskId,
        platform: req.platform,
        id: req.id,
        target: req.target,
        outputPath: published.finalDir,
        manifestPath: published.manifestPath,
        files: resolvedFiles,
        stats: { elapsedMs: Date.now() - startedMs, retries: totalRetries, bytesDownloaded: totalBytesDownloaded },
      };
    }

    // === VIDEO (Single MP4, DASH Video+Audio Merge, or HLS) ===
    const videoCandidates = candidates.filter((c) => c.kind === 'video');
    const audioCandidates = candidates.filter((c) => c.kind === 'audio');
    const hlsCandidates = candidates.filter((c) => c.kind === 'hls');

    let selectedVideo: DownloadCandidateInput | undefined;
    if (req.videoIndex !== undefined) {
      selectedVideo = videoCandidates[req.videoIndex];
      if (!selectedVideo) throw new AppError('invalid_argument', `videoIndex=${req.videoIndex} 不存在`);
    } else if (req.qualityId !== undefined) {
      const matching = videoCandidates.filter((c) => c.qualityId === req.qualityId).sort((a, b) => scoreVideoCandidate(b, req.platform) - scoreVideoCandidate(a, req.platform));
      selectedVideo = matching[0];
      if (!selectedVideo) throw new AppError('invalid_argument', `未找到 qualityId=${req.qualityId} 的视频流`);
    } else if (videoCandidates.length > 0) {
      selectedVideo = [...videoCandidates].sort((a, b) => scoreVideoCandidate(b, req.platform) - scoreVideoCandidate(a, req.platform))[0];
    }

    const stageFinal = path.join(stagingDir, 'final.mp4');
    let expectAudio = false;
    let degraded: string | undefined;

    const runControlledYouTubeYtdlp = async (): Promise<void> => {
      const ytdlpBin = await resolveYtdlpExecutable();
      const canonicalUrl = `https://www.youtube.com/watch?v=${req.id}`;
      const ytdlpDir = path.join(stagingDir, 'ytdlp');
      await mkdir(ytdlpDir, { recursive: true });
      const retriesArg = String(Math.max(0, Math.min(req.maxRetries ?? 2, 5)));
      const ytdlpArgs = [
        '--ignore-config',
        '--no-plugin-dirs',
        '--no-remote-components',
        '--no-js-runtimes',
        '--js-runtimes',
        `node:${process.execPath}`,
        '--no-playlist',
        '--no-cache-dir',
        '--no-progress',
        '--no-warnings',
        '--no-write-info-json',
        '--no-write-thumbnail',
        '--no-exec',
        '--retries',
        retriesArg,
        '--fragment-retries',
        retriesArg,
        '--socket-timeout',
        String(Math.max(5, Math.min(30, Math.floor(deadline.remaining() / 1000)))),
        '--max-filesize',
        String(2 * 1024 * 1024 * 1024),
        ...(req.rateLimitBytesPerSec && req.rateLimitBytesPerSec > 0 ? ['--limit-rate', String(req.rateLimitBytesPerSec)] : []),
        '--format',
        'bv*[ext=mp4]+ba[ext=m4a]/bv*+ba/b',
        '--merge-output-format',
        'mp4',
        '--paths',
        ytdlpDir,
        '--output',
        'yt-final.%(ext)s',
        '--',
        canonicalUrl,
      ];
      emitProgress(req, taskId, 'transferring', '正在通过受控匿名 yt-dlp 拉取 YouTube 高清视频并封装', { progress: 30 });
      const ytRes = await runWithAdmission(() =>
        runProcess(ytdlpBin, ytdlpArgs, deadline, req.signal, {
          cwd: ytdlpDir,
          maxBytes: 2 * 1024 * 1024,
          acceptExitCodes: [0, 1],
        }),
      );
      if (ytRes.exitCode !== 0) {
        const stderr = ytRes.stderr;
        if (/HTTP Error 429\b/i.test(stderr)) {
          throw new AppError('rate_limited', 'YouTube 受控 yt-dlp 下载触发限流（HTTP 429）');
        }
        throw new AppError('unsupported', 'YouTube 受控 yt-dlp 未能下载该视频', {
          hint: stderr.split(/\r?\n/).find((l) => l.includes('ERROR:'))?.slice(0, 180) ?? '检查网络代理或安装最新版 yt-dlp',
        });
      }
      const produced = (await readdir(ytdlpDir)).find((n) => /^yt-final\.(mp4|mkv|webm)$/i.test(n));
      if (!produced) {
        throw new AppError('parse_failed', 'yt-dlp 退出成功但未生成可核验视频文件');
      }
      const producedPath = path.join(ytdlpDir, produced);
      const st = await lstat(producedPath);
      totalBytesDownloaded += st.size;
      await rename(producedPath, stageFinal);
    };

    if (selectedVideo) {
      let selectedAudio: DownloadCandidateInput | undefined;
      if (req.audioIndex !== undefined) {
        selectedAudio = audioCandidates[req.audioIndex];
        if (!selectedAudio) throw new AppError('invalid_argument', `audioIndex=${req.audioIndex} 不存在`);
      } else if (audioCandidates.length > 0) {
        selectedAudio = [...audioCandidates].sort((a, b) => scoreAudioCandidate(b, req.platform) - scoreAudioCandidate(a, req.platform))[0];
      }

      if (selectedAudio) {
        expectAudio = true;
        const stageV = path.join(stagingDir, 'video.part');
        const stageA = path.join(stagingDir, 'audio.part');

        emitProgress(req, taskId, 'transferring', '正在下载最高可见视频轨', { progress: 15 });
        await recheckAuth();
        try {
          const vOut = await runWithAdmission(() =>
            downloadToFile({
              platform: req.platform,
              url: selectedVideo!.url,
              destFile: stageV,
              deadline,
              signal: req.signal,
              rateLimitBytesPerSec: req.rateLimitBytesPerSec,
              maxRetries: req.maxRetries,
              headers: selectedVideo!.headers,
              fetchImpl: deps.fetchImpl,
              dnsLookup: deps.dnsLookup,
            }),
          );
          totalRetries += vOut.retries;
          totalBytesDownloaded += vOut.bytes;

          emitProgress(req, taskId, 'transferring', '正在下载同媒体音频轨', { progress: 50 });
          await recheckAuth();
          const aOut = await runWithAdmission(() =>
            downloadToFile({
              platform: req.platform,
              url: selectedAudio!.url,
              destFile: stageA,
              deadline,
              signal: req.signal,
              rateLimitBytesPerSec: req.rateLimitBytesPerSec,
              maxRetries: req.maxRetries,
              headers: selectedAudio!.headers,
              fetchImpl: deps.fetchImpl,
              dnsLookup: deps.dnsLookup,
            }),
          );
          totalRetries += aOut.retries;
          totalBytesDownloaded += aOut.bytes;

          emitProgress(req, taskId, 'merging', '正在使用 ffmpeg 无损合并音视频轨', { progress: 75 });
          await runProcess('ffmpeg', ['-y', '-v', 'error', '-i', stageV, '-i', stageA, '-c', 'copy', stageFinal], deadline, req.signal);
        } catch (dashErr) {
          if (canTryControlledYouTubeYtdlp && dashErr instanceof AppError && dashErr.code === 'unsupported') {
            await runControlledYouTubeYtdlp();
          } else {
            throw dashErr;
          }
        }
      } else {
        emitProgress(req, taskId, 'transferring', '正在下载视频流', { progress: 20 });
        await recheckAuth();
        try {
          const vOut = await runWithAdmission(() =>
            downloadToFile({
              platform: req.platform,
              url: selectedVideo!.url,
              destFile: stageFinal,
              deadline,
              signal: req.signal,
              rateLimitBytesPerSec: req.rateLimitBytesPerSec,
              maxRetries: req.maxRetries,
              allowXhsHttpImage: req.platform === 'xiaohongshu',
              headers: selectedVideo!.headers,
              fetchImpl: deps.fetchImpl,
              dnsLookup: deps.dnsLookup,
            }),
          );
          totalRetries += vOut.retries;
          totalBytesDownloaded += vOut.bytes;
          degraded = 'video-only-no-separate-audio-track';
        } catch (directErr) {
          if (canTryControlledYouTubeYtdlp && directErr instanceof AppError && directErr.code === 'unsupported') {
            await runControlledYouTubeYtdlp();
          } else {
            throw directErr;
          }
        }
      }
    } else if (hlsCandidates.length > 0) {
      const hls = hlsCandidates[0]!;
      emitProgress(req, taskId, 'transferring', '正在逐片校验并拉取 HLS 流', { progress: 20 });
      await recheckAuth();
      const hlsDir = path.join(stagingDir, 'hls');
      const hlsOut = await runWithAdmission(() =>
        downloadHlsToLocalPlaylist({
          platform: req.platform,
          url: hls.url,
          stagingHlsDir: hlsDir,
          deadline,
          signal: req.signal,
          rateLimitBytesPerSec: req.rateLimitBytesPerSec,
          maxRetries: req.maxRetries,
          headers: hls.headers,
          fetchImpl: deps.fetchImpl,
          dnsLookup: deps.dnsLookup,
          onProgress: (done, total, bytes) => {
            emitProgress(req, taskId, 'transferring', `正在下载 HLS 分片 ${done}/${total}`, {
              bytesDownloaded: bytes,
              currentItem: done,
              totalItems: total,
              progress: Math.min(75, 20 + Math.round((done / total) * 55)),
            });
          },
        }),
      );
      totalRetries += hlsOut.retries;
      totalBytesDownloaded += hlsOut.bytes;
      emitProgress(req, taskId, 'merging', '正在本地离线封装 HLS 分片为 MP4', { progress: 80 });
      const ffmpegHlsArgs = hlsOut.localAudioPlaylistPath
        ? ['-y', '-v', 'error', '-protocol_whitelist', 'file', '-i', hlsOut.localPlaylistPath, '-protocol_whitelist', 'file', '-i', hlsOut.localAudioPlaylistPath, '-c', 'copy', stageFinal]
        : ['-y', '-v', 'error', '-protocol_whitelist', 'file', '-i', hlsOut.localPlaylistPath, '-c', 'copy', stageFinal];
      if (hlsOut.localAudioPlaylistPath) expectAudio = true;
      await runProcess('ffmpeg', ffmpegHlsArgs, deadline, req.signal);
    } else if (canTryControlledYouTubeYtdlp) {
      await runControlledYouTubeYtdlp();
    } else {
      throw new AppError('unsupported', '未找到可下载的视频或 HLS 流候选');
    }

    emitProgress(req, taskId, 'verifying', '正在使用 ffprobe 与解码器核验成片完整性', { progress: 90 });
    const verified = await verifyVideoFile(stageFinal, deadline, req.signal, {
      expectAudio,
      expectedDurationSec: selectedVideo?.durationSec ?? expectedDurationSec,
    });
    if (degraded && verified.streams?.some((s) => s.type === 'audio')) {
      degraded = undefined;
    }

    const relativeTarget = buildDownloadRelativeTarget({
      platform: req.platform,
      id: req.id,
      slug: req.slug,
      target: 'video',
      ext: 'mp4',
    });

    const published = await publishSingleFileAtomically({
      dataDir,
      stagingFile: stageFinal,
      relativeTarget,
      budgetMs: deadline.remaining(),
      signal: req.signal,
    });
    committed = published.committed;

    emitProgress(req, taskId, 'completed', '视频下载、合并与核验完成', { progress: 100 });
    return {
      ok: true,
      taskId,
      platform: req.platform,
      id: req.id,
      target: 'video',
      outputPath: published.finalPath,
      files: [
        {
          path: published.finalPath,
          bytes: verified.bytes,
          sha256: verified.sha256,
          format: verified.format,
          width: verified.width,
          height: verified.height,
          durationSec: verified.durationSec,
          streams: verified.streams,
          sourceRef: { platform: req.platform, id: req.id, target: 'video' },
        },
      ],
      stats: { elapsedMs: Date.now() - startedMs, retries: totalRetries, bytesDownloaded: totalBytesDownloaded },
      ...(degraded ? { degraded } : {}),
    };
  } catch (err) {
    emitProgress(
      req,
      taskId,
      req.signal?.aborted ? 'cancelled' : 'failed',
      err instanceof Error ? err.message : String(err),
    );
    throw err;
  } finally {
    await cleanupStagingDir(stagingDir);
  }
}
