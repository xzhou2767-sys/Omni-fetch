import { parseArgs } from 'node:util';
import { config } from '../core/config.js';
import { AppError, toErrorPayload } from '../core/errors.js';
import { getDownloadCapabilities } from '../download/capabilities.js';
import { downloadMedia } from '../download/service.js';
import type { DownloadTargetKind } from '../download/types.js';

function intOpt(raw: string | undefined, name: string): number | undefined {
  if (raw === undefined) return undefined;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new AppError('invalid_argument', `${name} 必须是非负整数`);
  }
  return parsed;
}

export async function runDownloadCLI(command: string, argv: string[]): Promise<void> {
  if (command === 'download-capabilities') {
    const result = await getDownloadCapabilities();
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  const parsed = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      platform: { type: 'string' },
      id: { type: 'string' },
      target: { type: 'string' },
      'comment-id': { type: 'string' },
      'image-index': { type: 'string' },
      'video-index': { type: 'string' },
      'audio-index': { type: 'string' },
      'quality-id': { type: 'string' },
      quality: { type: 'string' },
      identity: { type: 'string' },
      account: { type: 'string' },
      slug: { type: 'string' },
      timeout: { type: 'string' },
      'rate-limit': { type: 'string' },
      'max-retries': { type: 'string' },
      ndjson: { type: 'boolean', default: false },
    },
  });

  const v = parsed.values;
  const platform = v.platform;
  const id = v.id ?? parsed.positionals[0];
  const target = v.target as DownloadTargetKind | undefined;

  if (!platform || !id || !target) {
    throw new AppError('invalid_argument', 'download 命令必须提供 --platform、--id（或位置参数）与 --target');
  }
  if (!['video', 'image', 'images', 'live_photo', 'cover', 'comment_image'].includes(target)) {
    throw new AppError('invalid_argument', `不支持的 target：${target}`);
  }
  if (v.identity && v.identity !== 'anonymous' && v.identity !== 'managed') {
    throw new AppError('invalid_argument', 'identity 仅支持 anonymous 或 managed');
  }

  const controller = new AbortController();
  const onSignal = () => controller.abort();
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  const ndjson = Boolean(v.ndjson);
  try {
    const result = await downloadMedia({
      platform,
      id,
      target,
      commentId: v['comment-id'],
      imageIndex: intOpt(v['image-index'], '--image-index'),
      videoIndex: intOpt(v['video-index'], '--video-index'),
      audioIndex: intOpt(v['audio-index'], '--audio-index'),
      qualityId: intOpt(v['quality-id'], '--quality-id'),
      quality: v.quality === 'highest' ? 'highest' : undefined,
      identity: v.identity as 'anonymous' | 'managed' | undefined,
      account: v.account,
      slug: v.slug,
      timeoutMs: intOpt(v.timeout, '--timeout'),
      rateLimitBytesPerSec: intOpt(v['rate-limit'], '--rate-limit'),
      maxRetries: intOpt(v['max-retries'], '--max-retries'),
      dataDir: config.dataDir,
      signal: controller.signal,
      onProgress: ndjson
        ? (ev) => {
            process.stdout.write(JSON.stringify({ type: 'progress', ...ev }) + '\n');
          }
        : undefined,
    });
    if (ndjson) {
      process.stdout.write(JSON.stringify({ type: 'result', ...result }) + '\n');
    } else {
      console.log(JSON.stringify(result, null, 2));
    }
  } catch (err) {
    if (ndjson) {
      process.stdout.write(JSON.stringify({ type: 'error', error: toErrorPayload(err) }) + '\n');
      process.exitCode = 1;
      return;
    }
    throw err;
  } finally {
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
  }
}
