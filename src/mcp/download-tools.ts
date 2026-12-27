import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { config } from '../core/config.js';
import { getDownloadCapabilities } from '../download/capabilities.js';
import { downloadMedia, type DownloadServiceDeps } from '../download/service.js';

export const DOWNLOAD_TOOL_NAMES = ['download_capabilities', 'media_download'] as const;

const text = (value: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(value) }] });

const candidateSchema = z
  .object({
    kind: z.enum(['video', 'audio', 'image', 'hls']),
    url: z.string().url().max(4096),
    mime: z.string().max(128).optional(),
    width: z.number().int().positive().optional(),
    height: z.number().int().positive().optional(),
    bandwidth: z.number().int().nonnegative().optional(),
    qualityId: z.number().int().positive().optional(),
    durationSec: z.number().positive().optional(),
    pairIndex: z.number().int().nonnegative().optional(),
  })
  .strict();

export function registerDownloadTools(
  server: McpServer,
  root = config.dataDir,
  deps?: DownloadServiceDeps,
): void {
  server.registerTool(
    'download_capabilities',
    {
      description: '零网络、零浏览器查询 F11 八平台图片/视频/实况图/封面/评论配图下载能力与本机外部工具状态。',
      inputSchema: z.object({}).strict(),
    },
    async () => text(await getDownloadCapabilities()),
  );

  server.registerTool(
    'media_download',
    {
      description:
        '显式单条下载高质量图片（单图/整组原图/封面/指定评论配图）、实况图或视频（含分离音视频合并与核验），落盘至 <OMNI_DATA_DIR>/downloads/ 且绝不覆盖既有文件。',
      inputSchema: z
        .object({
          platform: z.enum(['bilibili', 'x', 'xiaohongshu', 'youtube', 'zhihu', 'douyin', 'reddit', 'instagram']),
          id: z.string().min(1).max(2048),
          target: z.enum(['video', 'image', 'images', 'live_photo', 'cover', 'comment_image']),
          commentId: z.string().min(1).max(256).optional(),
          imageIndex: z.number().int().min(0).max(200).optional(),
          videoIndex: z.number().int().min(0).max(200).optional(),
          audioIndex: z.number().int().min(0).max(200).optional(),
          qualityId: z.number().int().positive().optional(),
          quality: z.enum(['highest']).optional(),
          identity: z.enum(['anonymous', 'managed']).optional(),
          account: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).optional(),
          slug: z.string().min(1).max(120).optional(),
          timeout_ms: z.number().int().min(1000).max(600_000).optional(),
          rateLimitBytesPerSec: z.number().int().min(1024).optional(),
          maxRetries: z.number().int().min(0).max(5).optional(),
          candidates: z.array(candidateSchema).min(1).max(50).optional(),
        })
        .strict(),
    },
    async (input, extra) => {
      const progressToken = extra._meta?.progressToken;
      const result = await downloadMedia(
        {
          platform: input.platform,
          id: input.id,
          target: input.target,
          commentId: input.commentId,
          imageIndex: input.imageIndex,
          videoIndex: input.videoIndex,
          audioIndex: input.audioIndex,
          qualityId: input.qualityId,
          quality: input.quality,
          identity: input.identity,
          account: input.account,
          slug: input.slug,
          timeoutMs: input.timeout_ms,
          rateLimitBytesPerSec: input.rateLimitBytesPerSec,
          maxRetries: input.maxRetries,
          candidates: input.candidates,
          dataDir: root,
          signal: extra.signal,
          onProgress: (ev) => {
            if (progressToken !== undefined && typeof extra.sendNotification === 'function') {
              void extra
                .sendNotification({
                  method: 'notifications/progress',
                  params: {
                    progressToken,
                    progress: ev.progress ?? 0,
                    total: 100,
                    message: ev.message,
                  },
                })
                .catch(() => {});
            }
          },
        },
        deps,
      );
      return text(result);
    },
  );
}
