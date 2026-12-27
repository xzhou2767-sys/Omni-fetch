import { execFile } from 'node:child_process';
import { lstat } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { config } from '../core/config.js';
import type {
  DownloadCapabilitiesResult,
  DownloadPlatform,
  DownloadTargetKind,
  PlatformTargetCapability,
  RuntimeToolStatus,
} from './types.js';

const execFileAsync = promisify(execFile);

export async function resolveYtdlpExecutable(): Promise<string> {
  const exe = process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp';
  const candidates = [
    process.env.OMNI_YTDLP_PATH,
    path.join(config.repoRoot, '.tools', exe),
    path.resolve(config.repoRoot, '..', '..', '.tools', exe),
  ].filter((v): v is string => Boolean(v));
  for (const candidate of candidates) {
    try {
      const st = await lstat(candidate);
      if (st.isFile()) return candidate;
    } catch {
      // try next candidate
    }
  }
  return exe;
}

export const DOWNLOAD_PLATFORMS: readonly DownloadPlatform[] = [
  'bilibili',
  'x',
  'xiaohongshu',
  'youtube',
  'zhihu',
  'douyin',
  'reddit',
  'instagram',
];

async function probeBinary(
  cmd: string,
  args: string[],
  installHint?: string,
): Promise<RuntimeToolStatus> {
  try {
    const { stdout } = await execFileAsync(cmd, args, { timeout: 3000, windowsHide: true });
    const firstLine = stdout.split(/\r?\n/)[0]?.trim();
    return {
      available: Boolean(firstLine),
      ...(firstLine ? { version: firstLine } : {}),
      ...(installHint ? { installHint } : {}),
    };
  } catch {
    return {
      available: false,
      ...(installHint ? { installHint } : {}),
    };
  }
}

export type ToolProber = typeof probeBinary;

function cap(
  status: PlatformTargetCapability['status'],
  verificationState: PlatformTargetCapability['verificationState'],
  method: string,
  identityCondition: string,
  externalDependencies: string[],
  note: string,
): PlatformTargetCapability {
  return { status, verificationState, method, identityCondition, externalDependencies, note };
}

export const STATIC_PLATFORM_CAPABILITIES: Record<
  DownloadPlatform,
  Record<DownloadTargetKind, PlatformTargetCapability>
> = {
  bilibili: {
    video: cap('supported', 'live-verified', 'DASH 分离音视频 + ffmpeg 无损合并（优选 bilivideo.com:443 候选）', '公开视频可匿名；高画质/部分视频需 F03 受管登录态', ['ffmpeg', 'ffprobe'], '不破解大会员/付费墙'),
    image: cap('supported', 'offline-verified', 'hdslb.com 原图直拉', '匿名公开', ['ffprobe'], '支持单图或指定序号'),
    images: cap('supported', 'offline-verified', 'hdslb.com 多图原序落目录 + manifest.json', '匿名公开', ['ffprobe'], '按原序编号'),
    live_photo: cap('unsupported', 'unsupported', '平台未提供实况图双轨', '不适用', [], 'B 站无此媒体形态'),
    cover: cap('supported', 'offline-verified', 'detail coverUrl（hdslb.com）直拉', '匿名公开', ['ffprobe'], '封面原图'),
    comment_image: cap('supported', 'offline-verified', '显式指定评论附件图片直拉', '匿名或受管态（视评论可见性）', ['ffprobe'], '仅下载显式指定评论配图'),
  },
  x: {
    video: cap('supported', 'live-verified', 'video.twimg.com 最高码率 MP4 或受控逐片 HLS 合并', '匿名公开（FxTwitter）或受管登录态', ['ffmpeg', 'ffprobe'], '按公开最高可见码率'),
    image: cap('supported', 'offline-verified', 'pbs.twimg.com 自动标准化为 name=orig 原图直拉', '匿名公开或受管态', ['ffprobe'], '保留原始 format 扩展名'),
    images: cap('supported', 'live-verified', 'pbs.twimg.com 多图 orig 原序落目录 + manifest.json', '匿名公开或受管态', ['ffprobe'], '最多 4 图原生顺序'),
    live_photo: cap('unsupported', 'unsupported', '平台未提供实况图双轨', '不适用', [], 'X 无此媒体形态'),
    cover: cap('supported', 'offline-verified', '视频 poster / 封面直拉', '匿名公开或受管态', ['ffprobe'], '视频封面图'),
    comment_image: cap('supported', 'offline-verified', '显式指定回复帖附件图片 orig 直拉', '匿名公开或受管态', ['ffprobe'], '仅下载显式指定回复配图'),
  },
  xiaohongshu: {
    video: cap('supported', 'live-verified', 'sns-video-*.xhscdn.com 最高可见 MP4 直拉', '公开笔记可匿名；搜索/私密需受管态', ['ffprobe'], '不做去水印搬运'),
    image: cap('supported', 'offline-verified', 'xhscdn 原图直拉（兼容已证 http://sns-webpic-qc.xhscdn.com）', '公开笔记可匿名；受限需受管态', ['ffprobe'], '支持单图/指定序号'),
    images: cap('supported', 'live-verified', 'imageList 整组原序落目录 + manifest.json', '公开笔记可匿名；受限需受管态', ['ffprobe'], '含逐张核验清单'),
    live_photo: cap('supported', 'offline-verified', '静图 + 配对 stream 视频轨成对落目录 + manifest.json', '公开笔记可匿名；受限需受管态', ['ffprobe'], '仅下载已证同槽实况轨'),
    cover: cap('supported', 'offline-verified', '首图 / 视频封面直拉', '公开笔记可匿名', ['ffprobe'], '封面图'),
    comment_image: cap('supported', 'offline-verified', '显式指定评论附件图片直拉', '受管态或公开可见评论', ['ffprobe'], '仅下载显式指定评论配图'),
  },
  youtube: {
    video: cap('supported', 'live-verified', 'adaptive 分离音视频合并或受控逐片 HLS（受控匿名 yt-dlp 兜底高码率）', '匿名公开，无需 API Key', ['ffmpeg', 'ffprobe'], 'serverAbrStreamingUrl (SABR) 标 unsupported'),
    image: cap('limited', 'limited', '仅视频缩略图/封面候选，无独立主图帖', '匿名公开', ['ffprobe'], '主内容图片请用 cover'),
    images: cap('unsupported', 'unsupported', '视频平台无多图套图', '不适用', [], '无此媒体形态'),
    live_photo: cap('unsupported', 'unsupported', '平台未提供实况图双轨', '不适用', [], '无此媒体形态'),
    cover: cap('supported', 'live-verified', 'i.ytimg.com maxresdefault.webp / hqdefault 直拉', '匿名公开', ['ffprobe'], '视频封面原图'),
    comment_image: cap('unsupported', 'unsupported', 'YouTube 评论为纯文本', '不适用', [], '无评论配图'),
  },
  zhihu: {
    video: cap('limited', 'limited', '仅接收 F07C caller-declared 合法正文视频候选', '调用方声明原料（caller-declared-not-attested）', ['ffprobe'], '服务端不主动爬知乎'),
    image: cap('limited', 'limited', '仅接收 F07C caller-declared 合法正文/封面 zhimg.com 候选', '调用方声明原料', ['ffprobe'], '支持 _r 原图标准化规则'),
    images: cap('limited', 'limited', '仅接收 F07C caller-declared 合法图文候选列表', '调用方声明原料', ['ffprobe'], '不主动抓取'),
    live_photo: cap('unsupported', 'unsupported', '平台未实证支持实况图', '不适用', [], '无此媒体形态'),
    cover: cap('limited', 'limited', '文章原生 imageUrl / titleImage 封面直拉（zhimg.com）', '调用方声明原料', ['ffprobe'], '已证文章封面路径'),
    comment_image: cap('limited', 'limited', '仅当 caller-declared 评论附带合法 zhimg.com 候选时支持', '调用方声明原料', ['ffprobe'], '不主动抓取'),
  },
  douyin: {
    video: cap('supported', 'live-verified', 'play_addr / bit_rate 可见最高码率 MP4（带 Referer: https://www.douyin.com/）', '公开作品可匿名；受限需受管态', ['ffprobe'], '不做第三方去水印'),
    image: cap('supported', 'offline-verified', '图文单图直拉（douyinpic.com / byteimg.com）', '公开图文可匿名；受限需受管态', ['ffprobe'], '支持指定序号'),
    images: cap('supported', 'offline-verified', '图文 images[] 原序落目录 + manifest.json', '公开图文可匿名；受限需受管态', ['ffprobe'], '保留原序'),
    live_photo: cap('supported', 'offline-verified', 'type=68/clip_type=3 静图 + 配对动图视频轨成对落目录', '公开或受管态', ['ffprobe'], '同槽配对核验'),
    cover: cap('supported', 'offline-verified', '视频 / 图文封面直拉', '公开或受管态', ['ffprobe'], '封面图'),
    comment_image: cap('supported', 'offline-verified', '显式指定评论 image_list 合法候选直拉', '公开或受管态', ['ffprobe'], '仅下载显式指定评论配图'),
  },
  reddit: {
    video: cap('supported', 'live-verified', 'packaged-media-json MP4 或 v.redd.it 受控逐片 HLS/DASH + ffmpeg 合并', 'F03 受管 Chrome 登录态（匿名视情况受限）', ['ffmpeg', 'ffprobe'], '支持分离音视频合并'),
    image: cap('supported', 'offline-verified', 'i.redd.it / preview.redd.it 单图直拉', '受管或公开可见', ['ffprobe'], '直拉原图'),
    images: cap('supported', 'offline-verified', 'gallery 多图原序落目录 + manifest.json', '受管或公开可见', ['ffprobe'], '按原序编号'),
    live_photo: cap('unsupported', 'unsupported', '平台未提供实况图双轨', '不适用', [], '无此媒体形态'),
    cover: cap('supported', 'offline-verified', 'HTTPS thumbnail / coverUrl 直拉', '受管或公开可见', ['ffprobe'], '非 HTTPS 外链不强下'),
    comment_image: cap('limited', 'limited', '仅当评论携带合法 Reddit 图片附件时支持', '受管登录态', ['ffprobe'], '仅限显式指定评论'),
  },
  instagram: {
    video: cap('supported', 'live-verified', 'Reels / 视频帖最高可见 MP4（cdninstagram.com / fbcdn.net）', 'F03 受管登录态（部分公开帖可匿名）', ['ffprobe'], '按可见最高清晰度'),
    image: cap('supported', 'offline-verified', '单图原图直拉', '受管登录态或公开帖', ['ffprobe'], '原图'),
    images: cap('supported', 'offline-verified', 'Carousel 多图原序落目录 + manifest.json', '受管登录态或公开帖', ['ffprobe'], '按原序编号'),
    live_photo: cap('unsupported', 'unsupported', '平台未提供实况图双轨', '不适用', [], '无此媒体形态'),
    cover: cap('supported', 'offline-verified', 'display_uri / 视频封面直拉', '受管登录态或公开帖', ['ffprobe'], '封面图'),
    comment_image: cap('unsupported', 'unsupported', 'Instagram 评论仅支持文本', '不适用', [], '无评论配图'),
  },
};

export async function getDownloadCapabilities(prober: ToolProber = probeBinary): Promise<DownloadCapabilitiesResult> {
  const ytdlpCmd = prober === probeBinary ? await resolveYtdlpExecutable() : 'yt-dlp';
  const [ffmpeg, ffprobe, ytdlp] = await Promise.all([
    prober('ffmpeg', ['-version'], '安装 FFmpeg 8+ 并加入 PATH'),
    prober('ffprobe', ['-version'], '安装 FFprobe（随 FFmpeg 提供）并加入 PATH'),
    prober(ytdlpCmd, ['--version'], '可选：安装 yt-dlp 或放置于 .tools/yt-dlp.exe'),
  ]);
  return {
    zeroNetwork: true,
    runtimeTools: { ffmpeg, ffprobe, ytdlp },
    platforms: STATIC_PLATFORM_CAPABILITIES,
  };
}
