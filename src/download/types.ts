export type DownloadPlatform =
  | 'bilibili'
  | 'x'
  | 'xiaohongshu'
  | 'youtube'
  | 'zhihu'
  | 'douyin'
  | 'reddit'
  | 'instagram';

export type DownloadTargetKind =
  | 'video'
  | 'image'
  | 'images'
  | 'live_photo'
  | 'cover'
  | 'comment_image';

export type DownloadStage =
  | 'preparing'
  | 'transferring'
  | 'merging'
  | 'verifying'
  | 'completed'
  | 'failed'
  | 'cancelled';

export type CapabilitySupportStatus = 'supported' | 'limited' | 'unsupported';
export type CapabilityVerificationState = 'live-verified' | 'offline-verified' | 'limited' | 'unsupported';

export interface PlatformTargetCapability {
  status: CapabilitySupportStatus;
  verificationState: CapabilityVerificationState;
  method: string;
  identityCondition: string;
  externalDependencies: string[];
  note: string;
}

export interface RuntimeToolStatus {
  available: boolean;
  version?: string;
  installHint?: string;
}

export interface DownloadCapabilitiesResult {
  zeroNetwork: true;
  runtimeTools: {
    ffmpeg: RuntimeToolStatus;
    ffprobe: RuntimeToolStatus;
    ytdlp: RuntimeToolStatus;
  };
  platforms: Record<DownloadPlatform, Record<DownloadTargetKind, PlatformTargetCapability>>;
}

export interface DownloadProgressEvent {
  taskId: string;
  stage: DownloadStage;
  progress?: number;
  bytesDownloaded?: number;
  totalBytes?: number;
  currentItem?: number;
  totalItems?: number;
  message: string;
  timestamp: string;
}

export interface DownloadCandidateInput {
  kind: 'video' | 'audio' | 'image' | 'hls';
  url: string;
  mime?: string;
  width?: number;
  height?: number;
  bandwidth?: number;
  qualityId?: number;
  formatId?: string;
  codec?: string;
  durationSec?: number;
  headers?: Record<string, string>;
  /** For live_photo pairing */
  pairIndex?: number;
}

export interface MediaDownloadRequest {
  platform: string;
  id: string;
  target: DownloadTargetKind;
  commentId?: string;
  imageIndex?: number;
  videoIndex?: number;
  audioIndex?: number;
  qualityId?: number;
  quality?: 'highest';
  identity?: 'anonymous' | 'managed';
  account?: string;
  slug?: string;
  timeoutMs?: number;
  rateLimitBytesPerSec?: number;
  maxRetries?: number;
  /** Optional explicit candidates (e.g. caller-declared Zhihu or pre-resolved). */
  candidates?: DownloadCandidateInput[];
  /** Optional F05 rawRef / source provenance note. */
  rawRef?: string;
  dataDir?: string;
  signal?: AbortSignal;
  onProgress?: (event: DownloadProgressEvent) => void;
}

export interface VerifiedStreamInfo {
  type: string;
  codec?: string;
  width?: number;
  height?: number;
  sampleRate?: number;
}

export interface VerifiedFileResult {
  path: string;
  bytes: number;
  sha256: string;
  format: string;
  width?: number;
  height?: number;
  durationSec?: number;
  streams?: VerifiedStreamInfo[];
  sourceRef: {
    platform: string;
    id: string;
    target: DownloadTargetKind;
    index?: number;
    commentId?: string;
  };
}

export interface MediaDownloadResult {
  ok: true;
  taskId: string;
  platform: string;
  id: string;
  target: DownloadTargetKind;
  outputPath: string;
  manifestPath?: string;
  files: VerifiedFileResult[];
  stats: {
    elapsedMs: number;
    retries: number;
    bytesDownloaded: number;
  };
  degraded?: string;
}
