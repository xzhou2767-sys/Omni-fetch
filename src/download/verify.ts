import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { AppError } from '../core/errors.js';
import { Deadline } from '../core/deadline.js';
import { runProcess } from '../video/process.js';
import type { VerifiedStreamInfo } from './types.js';

export interface VerifiedMediaInfo {
  bytes: number;
  sha256: string;
  format: string;
  width?: number;
  height?: number;
  durationSec?: number;
  streams?: VerifiedStreamInfo[];
}

export function detectImageMagic(buf: Buffer): { format: string; ext: string } | null {
  if (buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { format: 'jpeg', ext: 'jpg' };
  }
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return { format: 'png', ext: 'png' };
  }
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
    return { format: 'webp', ext: 'webp' };
  }
  if (buf.toString('ascii', 0, 6) === 'GIF87a' || buf.toString('ascii', 0, 6) === 'GIF89a') {
    return { format: 'gif', ext: 'gif' };
  }
  if (buf.toString('ascii', 4, 8) === 'ftyp') {
    const brand = buf.toString('ascii', 8, 12);
    if (['avif', 'avis'].includes(brand)) return { format: 'avif', ext: 'avif' };
    if (['heic', 'heix', 'mif1'].includes(brand)) return { format: 'heic', ext: 'heic' };
  }
  return null;
}

export async function sha256File(filePath: string): Promise<string> {
  const hash = createHash('sha256');
  await new Promise<void>((resolve, reject) => {
    const stream = createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve());
    stream.on('error', reject);
  });
  return hash.digest('hex');
}

interface FfprobeJson {
  format?: {
    format_name?: string;
    duration?: string;
  };
  streams?: {
    codec_type?: string;
    codec_name?: string;
    width?: number;
    height?: number;
    sample_rate?: string;
  }[];
}

export async function verifyImageFile(
  filePath: string,
  deadline: Deadline,
  signal?: AbortSignal,
): Promise<VerifiedMediaInfo> {
  const stat = await lstat(filePath);
  if (!stat.isFile() || stat.size <= 0) {
    throw new AppError('parse_failed', '图片文件为空或不存在');
  }

  const fd = await open(filePath, 'r');
  let header: Buffer;
  try {
    header = Buffer.alloc(16);
    const { bytesRead } = await fd.read(header, 0, 16, 0);
    header = header.subarray(0, bytesRead);
  } finally {
    await fd.close();
  }

  const magic = detectImageMagic(header);
  if (!magic) {
    throw new AppError('parse_failed', '图片魔数校验失败（可能为 HTML 错误页或非受支持图片格式）');
  }

  // Real decode verification + dimension extraction via ffprobe & ffmpeg
  const probe = await runProcess(
    'ffprobe',
    ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', filePath],
    deadline,
    signal,
  );
  let parsed: FfprobeJson;
  try {
    parsed = JSON.parse(probe.stdout.toString('utf8')) as FfprobeJson;
  } catch {
    throw new AppError('parse_failed', 'ffprobe 未能解析图片元数据');
  }
  const vStream = parsed.streams?.find((s) => s.codec_type === 'video' && (s.width ?? 0) > 0 && (s.height ?? 0) > 0);
  if (!vStream) {
    throw new AppError('parse_failed', '图片文件未检测到有效图像帧');
  }

  // Full decode check catches truncated JPEG/PNG/WebP payloads
  await runProcess('ffmpeg', ['-v', 'error', '-i', filePath, '-f', 'null', '-'], deadline, signal);

  const sha256 = await sha256File(filePath);
  return {
    bytes: stat.size,
    sha256,
    format: magic.format,
    width: vStream.width,
    height: vStream.height,
  };
}

export async function verifyVideoFile(
  filePath: string,
  deadline: Deadline,
  signal?: AbortSignal,
  options: {
    expectAudio?: boolean;
    expectedDurationSec?: number;
    fullDecode?: boolean;
  } = {},
): Promise<VerifiedMediaInfo> {
  const stat = await lstat(filePath);
  if (!stat.isFile() || stat.size <= 0) {
    throw new AppError('parse_failed', '视频文件为空或不存在');
  }

  const probe = await runProcess(
    'ffprobe',
    ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', filePath],
    deadline,
    signal,
  );
  let parsed: FfprobeJson;
  try {
    parsed = JSON.parse(probe.stdout.toString('utf8')) as FfprobeJson;
  } catch {
    throw new AppError('parse_failed', 'ffprobe 未能解析视频容器元数据');
  }

  const streams: VerifiedStreamInfo[] = (parsed.streams ?? []).map((s) => ({
    type: s.codec_type ?? 'unknown',
    ...(s.codec_name ? { codec: s.codec_name } : {}),
    ...(s.width ? { width: s.width } : {}),
    ...(s.height ? { height: s.height } : {}),
    ...(s.sample_rate ? { sampleRate: Number(s.sample_rate) } : {}),
  }));

  const videoStream = streams.find((s) => s.type === 'video' && (s.width ?? 0) > 0 && (s.height ?? 0) > 0);
  if (!videoStream) {
    throw new AppError('parse_failed', '视频容器缺少有效视频轨');
  }
  if (options.expectAudio && !streams.some((s) => s.type === 'audio')) {
    throw new AppError('parse_failed', '合并后的视频缺少所选音频轨');
  }

  const durationSec = parsed.format?.duration ? Number(parsed.format.duration) : undefined;
  if (
    options.expectedDurationSec !== undefined &&
    options.expectedDurationSec > 0 &&
    durationSec !== undefined &&
    Number.isFinite(durationSec)
  ) {
    const tolerance = Math.max(3, options.expectedDurationSec * 0.15);
    if (Math.abs(durationSec - options.expectedDurationSec) > tolerance) {
      throw new AppError(
        'parse_failed',
        `视频实际时长（${durationSec.toFixed(1)}s）与预期时长（${options.expectedDurationSec.toFixed(1)}s）不一致`,
      );
    }
  }

  // Decode verification: full decode for short clips or explicit fullDecode; representative prefix otherwise
  const decodeArgs =
    options.fullDecode || (durationSec !== undefined && durationSec <= 15)
      ? ['-v', 'error', '-i', filePath, '-f', 'null', '-']
      : ['-v', 'error', '-i', filePath, '-t', '5', '-f', 'null', '-'];
  await runProcess('ffmpeg', decodeArgs, deadline, signal);

  const sha256 = await sha256File(filePath);
  const formatName = parsed.format?.format_name?.split(',')[0] ?? 'mp4';
  return {
    bytes: stat.size,
    sha256,
    format: formatName,
    width: videoStream.width,
    height: videoStream.height,
    ...(durationSec !== undefined && Number.isFinite(durationSec) ? { durationSec } : {}),
    streams,
  };
}
