import { createHash } from 'node:crypto';
import { z } from 'zod';
import { config } from '../core/config.js';
import { AppError } from '../core/errors.js';
import { publicOutput } from '../core/public-output.js';
import { recordWorkbench } from './store.js';

export const CLIP_MAX_BODY_BYTES = 4 * 1024 * 1024;

const HTTP_URL = z.string().max(2048).refine((v) => {
  try {
    const u = new URL(v);
    return /^https?:$/.test(u.protocol) && !u.username && !u.password;
  } catch {
    return false;
  }
}, 'URL 必须是合法的 http/https 地址且不含凭据');

const ClipAttachmentSchema = z.object({
  type: z.enum(['image', 'video', 'audio', 'file', 'unknown']),
  url: HTTP_URL.optional(),
  mime: z.string().max(120).optional(),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  kind: z.string().max(60).optional(),
}).passthrough();

const ClipItemSchema = z.object({
  id: z.string().min(1).max(512).optional(),
  type: z.enum(['text', 'image', 'article', 'video', 'audio', 'unknown']).optional(),
  title: z.string().max(2000).optional(),
  text: z.string().max(200_000).optional(),
  author: z.string().max(500).optional(),
  publishedAt: z.string().max(100).optional(),
  url: HTTP_URL.optional(),
  coverUrl: HTTP_URL.optional(),
  durationSec: z.number().nonnegative().optional(),
  attachments: z.array(ClipAttachmentSchema).max(64).optional(),
  stats: z.record(z.string(), z.unknown()).optional(),
}).passthrough();

const ClipCommentSchema = z.object({
  id: z.string().min(1).max(512),
  text: z.string().max(50_000),
  author: z.string().max(500).optional(),
  publishedAt: z.string().max(100).optional(),
  parentId: z.string().max(512).optional(),
  attachments: z.array(ClipAttachmentSchema).max(16).optional(),
}).passthrough();

const ClipMediaSourcesSchema = z.object({
  videos: z.array(z.object({
    url: HTTP_URL,
    width: z.number().int().positive().optional(),
    height: z.number().int().positive().optional(),
    kind: z.string().max(60).optional(),
  })).max(32).optional(),
  audios: z.array(HTTP_URL).max(16).optional(),
  subtitles: z.array(z.object({
    url: HTTP_URL,
    format: z.string().min(1).max(32),
    language: z.string().max(20).optional(),
  })).max(16).optional(),
  images: z.array(HTTP_URL).max(32).optional(),
}).strict();

export const ClipPayloadV1Schema = z.object({
  version: z.literal(1).optional(),
  platform: z.string().min(1).max(40).regex(/^[a-z0-9_-]+$/i, 'platform 格式无效'),
  pageUrl: HTTP_URL,
  capturedAt: z.string().max(100).optional(),
  captureKind: z.enum(['ssr', 'xhr', 'dom', 'manual']).default('dom'),
  id: z.string().min(1).max(512).optional(),
  title: z.string().max(2000).optional(),
  text: z.string().max(200_000).optional(),
  author: z.string().max(500).optional(),
  publishedAt: z.string().max(100).optional(),
  coverUrl: HTTP_URL.optional(),
  durationSec: z.number().nonnegative().optional(),
  items: z.array(ClipItemSchema).max(200).optional(),
  comments: z.array(ClipCommentSchema).max(500).optional(),
  mediaSources: ClipMediaSourcesSchema.optional(),
}).passthrough();

export type ClipPayloadV1 = z.input<typeof ClipPayloadV1Schema>;

const FORBIDDEN_CLIP_KEY_RE = /(?:cookie|cookies|set-?cookie|authorization|proxy-?authorization|csrf|xsrf|token|access_?token|refresh_?token|id_?token|auth_?token|bearer_?token|password|passwd|secret|api_?key|storage|localstorage|sessionstorage|credential|credentials|sessdata|bili_?jct|ct0|twid|jwt)/i;

/** Recursively strips credential/storage keys and applies publicOutput URL/header scrubbing. */
export function sanitizeClipValue(value: unknown, seen = new WeakSet<object>()): unknown {
  if (value === null || typeof value !== 'object') {
    return publicOutput(value);
  }
  if (seen.has(value)) return '[Circular]';
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((entry) => sanitizeClipValue(entry, seen));
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_CLIP_KEY_RE.test(k)) continue;
      out[k] = sanitizeClipValue(v, seen);
    }
    return publicOutput(out);
  } finally {
    seen.delete(value);
  }
}

function stableClipId(platform: string, pageUrl: string, title?: string): string {
  const hash = createHash('sha256')
    .update(`${platform}:${pageUrl}:${title ?? ''}`)
    .digest('hex')
    .slice(0, 16);
  return `clip_${platform}_${hash}`;
}

export interface ClipIngestResult {
  ok: true;
  batchId: string;
  commentBatchId?: string;
  platform: string;
  identity: 'caller-declared';
  account: 'default';
  captureKind: 'ssr' | 'xhr' | 'dom' | 'manual';
  itemCount: number;
  commentCount: number;
  mediaSourceCount: number;
  collectedAt: string;
}

/** Validates, sanitizes, and ingests a caller-declared clip payload into the F08 workbench index. */
export async function ingestClip(rawPayload: unknown, root = config.dataDir): Promise<ClipIngestResult> {
  const stripped = sanitizeClipValue(rawPayload);
  const parsed = ClipPayloadV1Schema.safeParse(stripped);
  if (!parsed.success) {
    throw new AppError('invalid_argument', '剪藏载荷格式无效', {
      hint: parsed.error.issues.map((i) => `${i.path.join('.') || 'root'}: ${i.message}`).slice(0, 5).join('; '),
    });
  }
  const data = parsed.data;
  const platform = data.platform.toLowerCase();
  const collectedAt = data.capturedAt && Number.isFinite(Date.parse(data.capturedAt))
    ? new Date(data.capturedAt).toISOString()
    : new Date().toISOString();

  const sourceItems = data.items && data.items.length > 0
    ? data.items
    : [{
        id: data.id,
        title: data.title,
        text: data.text,
        author: data.author,
        publishedAt: data.publishedAt,
        url: data.pageUrl,
        coverUrl: data.coverUrl,
        durationSec: data.durationSec,
      }];

  const mediaSources = data.mediaSources;
  const mediaSourceCount =
    (mediaSources?.videos?.length ?? 0) +
    (mediaSources?.audios?.length ?? 0) +
    (mediaSources?.subtitles?.length ?? 0) +
    (mediaSources?.images?.length ?? 0);

  const projectedItems = sourceItems.map((it, idx) => {
    const itemUrl = it.url ?? data.pageUrl;
    const itemId = it.id ?? (idx === 0 ? (data.id ?? stableClipId(platform, itemUrl, it.title ?? data.title)) : `${stableClipId(platform, itemUrl, it.title)}_${idx}`);
    const ref = { platform, id: itemId };
    const attachments = [...(it.attachments ?? [])];
    if (idx === 0 && mediaSources?.images) {
      for (const imgUrl of mediaSources.images) {
        if (!attachments.some((a) => a.url === imgUrl)) {
          attachments.push({ type: 'image', url: imgUrl });
        }
      }
    }
    if (idx === 0 && mediaSources?.videos) {
      for (const v of mediaSources.videos) {
        if (!attachments.some((a) => a.url === v.url)) {
          attachments.push({ type: 'video', url: v.url, width: v.width, height: v.height, kind: v.kind ?? 'clip' });
        }
      }
    }
    const hasVideo = it.type === 'video' || it.durationSec !== undefined || attachments.some((a) => a.type === 'video') || (idx === 0 && (mediaSources?.videos?.length ?? 0) > 0);
    return {
      ref,
      type: it.type ?? (hasVideo ? 'video' : it.text ? 'text' : attachments.some((a) => a.type === 'image') ? 'image' : 'unknown'),
      title: it.title,
      text: it.text,
      author: it.author,
      publishedAt: it.publishedAt,
      url: itemUrl,
      coverUrl: it.coverUrl,
      durationSec: it.durationSec,
      stats: it.stats,
      attachments: attachments.map((a) => ({ ...a, ref: { content: ref, id: `${itemId}_att` } })),
      ...(idx === 0 && mediaSources ? {
        streams: mediaSources.videos?.map((v) => ({ url: v.url, width: v.width, height: v.height, source: v.kind ?? 'clip' })),
        audios: mediaSources.audios?.map((url) => ({ url })),
        subtitles: mediaSources.subtitles,
      } : {}),
    };
  });

  const batchId = await recordWorkbench(
    {
      items: projectedItems,
      source: {
        method: data.captureKind === 'manual' ? 'dom' : data.captureKind,
        pageUrl: data.pageUrl,
        collectedAt,
        limitations: ['caller-declared-clip'],
      },
    },
    {
      operation: 'clip',
      platform,
      account: 'default',
      identity: 'caller-declared',
      capturePosters: false,
    },
    root,
  );

  let commentBatchId: string | undefined;
  const primaryRef = projectedItems[0]!.ref;
  if (data.comments && data.comments.length > 0) {
    commentBatchId = await recordWorkbench(
      {
        content: primaryRef,
        comments: data.comments.map((c) => ({
          ref: {
            platform,
            id: c.id,
            content: primaryRef,
            ...(c.parentId ? { parent: { platform, id: c.parentId, content: primaryRef } } : {}),
          },
          text: c.text,
          author: c.author,
          publishedAt: c.publishedAt,
          attachments: c.attachments,
        })),
        source: {
          method: data.captureKind === 'manual' ? 'dom' : data.captureKind,
          pageUrl: data.pageUrl,
          collectedAt,
          limitations: ['caller-declared-clip'],
        },
      },
      {
        operation: 'comments',
        platform,
        account: 'default',
        identity: 'caller-declared',
        id: primaryRef.id,
        capturePosters: false,
      },
      root,
    );
  }

  return {
    ok: true,
    batchId: batchId ?? '',
    ...(commentBatchId ? { commentBatchId } : {}),
    platform,
    identity: 'caller-declared',
    account: 'default',
    captureKind: data.captureKind,
    itemCount: projectedItems.length,
    commentCount: data.comments?.length ?? 0,
    mediaSourceCount,
    collectedAt,
  };
}
