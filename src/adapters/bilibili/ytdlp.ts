import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { AppError } from "../../core/errors.js";
import { Deadline } from "../../core/deadline.js";
import { logger } from "../../core/logger.js";
import type { MediaSource, MediaStream } from "../../core/types.js";

const run = promisify(execFile);

/** Create an isolated yt-dlp adapter; production uses the real execFile runner. */
type YtDlpRunner = (file: string, args: readonly string[], options: { timeout: number; windowsHide: boolean; maxBuffer?: number }) => Promise<{ stdout: string; stderr: string }>;

export function createYtDlpAdapter(runCommand: YtDlpRunner = run) {
  let availability: Promise<boolean> | undefined;

  /** yt-dlp 只在兜底路径出现；缺失时显式报 unsupported，而不是崩溃。 */
  function ytDlpAvailable(deadline?: Deadline): Promise<boolean> {
    if (deadline) return runCommand("yt-dlp", ["--version"], { timeout: Math.min(15_000, deadline.remaining()), windowsHide: true })
      .then(result => { deadline.remaining(); return result.stdout.trim().length > 0; })
      .catch(cause => { deadline.remaining(); if (cause instanceof AppError) throw cause; return false; });
    availability ??= runCommand("yt-dlp", ["--version"], { timeout: 15_000, windowsHide: true })
      .then((result) => result.stdout.trim().length > 0)
      .catch(() => false);
    return availability;
  }

  interface YtDlpFormat {
    format_id?: string;
    url?: string;
    ext?: string;
    vcodec?: string;
    acodec?: string;
    width?: number;
    height?: number;
    tbr?: number;
    vbr?: number;
    abr?: number;
    protocol?: string;
  }

  interface YtDlpInfo {
    id?: string;
    title?: string;
    duration?: number;
    extractor?: string;
    webpage_url?: string;
    formats?: YtDlpFormat[];
  }

  function toStreams(formats: YtDlpFormat[]): { streams: MediaStream[]; audios: MediaStream[] } {
    const streams: MediaStream[] = [];
    const audios: MediaStream[] = [];
    for (const format of formats) {
      if (!format.url) continue;
      const hasVideo = format.vcodec !== undefined && format.vcodec !== "none";
      const hasAudio = format.acodec !== undefined && format.acodec !== "none";
      const bandwidth =
        format.tbr !== undefined ? Math.round(format.tbr * 1000) : format.vbr !== undefined ? Math.round(format.vbr * 1000) : undefined;
      const stream: MediaStream = {
        url: format.url,
        kind: hasVideo ? "video" : "audio",
        source: "yt-dlp",
        ...(format.height !== undefined ? { height: format.height } : {}),
        ...(format.width !== undefined ? { width: format.width } : {}),
        ...(hasVideo && hasAudio && format.vcodec ? { codec: format.vcodec } : format.vcodec && format.vcodec !== "none" ? { codec: format.vcodec } : {}),
        ...(format.ext ? { mime: `video/${format.ext}` } : {}),
        ...(bandwidth !== undefined ? { bandwidth } : {}),
      };
      if (hasVideo && format.height !== undefined) streams.push(stream);
      else if (!hasVideo && hasAudio) audios.push(stream);
    }
    return { streams, audios };
  }

  /**
   * 用 yt-dlp 的 JSON 输出拿"全部可选格式"，而不是替 agent 选一条最好的。
   * raw 保留既有摘要，并附上完整 info；公开输出边界负责已知凭据脱敏。
   */
  async function resolveWithYtDlp(videoUrl: string, cookieFile: string, deadline?: Deadline): Promise<Pick<MediaSource, "kind" | "streams" | "audios"> & { raw: unknown }> {
    if (!(await ytDlpAvailable(deadline))) {
      throw new AppError("unsupported", "拦截失败，且本机没有 yt-dlp，无法兜底解析播放地址", {
        hint: "安装 yt-dlp（winget install yt-dlp）后重试",
      });
    }
    const args = ["--no-warnings", "--no-playlist", "--cookies", cookieFile, "-J", videoUrl];
    try {
      const { stdout } = await runCommand("yt-dlp", args, { timeout: Math.min(25_000, deadline?.remaining() ?? 25_000), maxBuffer: 64 * 1024 * 1024, windowsHide: true });
      const info = JSON.parse(stdout) as YtDlpInfo;
      const { streams, audios } = toStreams(info.formats ?? []);
      if (streams.length === 0 && audios.length === 0) throw new Error("yt-dlp 没有给出可用格式");
      return {
        kind: streams.length > 0 && audios.length > 0 ? "dash" : "direct",
        streams,
        audios,
        raw: {
          id: info.id,
          title: info.title,
          duration: info.duration,
          extractor: info.extractor,
          webpage_url: info.webpage_url,
          info,
          formatCount: info.formats?.length ?? 0,
          formats: (info.formats ?? []).map((format) => ({
            formatId: format.format_id,
            ext: format.ext,
            vcodec: format.vcodec,
            acodec: format.acodec,
            height: format.height,
            width: format.width,
            tbr: format.tbr,
          })),
        },
      };
    } catch (cause) {
      deadline?.remaining();
      logger.warn("yt-dlp failed", { videoUrl, error: String(cause) });
      throw new AppError("unsupported", "yt-dlp 未能解析出直链", {
        cause,
        hint: "登录态可能已失效，或该视频需要大会员权限",
      });
    }
  }

  return { ytDlpAvailable, resolveWithYtDlp };
}

export const { ytDlpAvailable, resolveWithYtDlp } = createYtDlpAdapter();
