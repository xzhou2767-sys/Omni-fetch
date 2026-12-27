import type { AttachmentRef, ContentRef } from '../../core/contract-v2.js';
import { AppError } from '../../core/errors.js';

type Native = Record<string, unknown>;
const record = (value: unknown): Native => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Native : {};
const nonempty = (value: unknown): value is string => typeof value === 'string' && value.length > 0;

/** A public parent does not authorize restricted motion attached to one image. */
export function assertDouyinUnrestrictedVideo(input: unknown): void {
  const video = record(input);
  const positive = (value: unknown) => value === true || value === 1;
  const flags = ['has_drm', 'is_drm', 'hasDrm', 'isDrm', 'is_paid', 'isPaid', 'is_charge', 'isCharge', 'is_private', 'isPrivate', 'is_friend_limit', 'isFriendLimit', 'pc_need_login', 'pcNeedLogin'];
  if (flags.some(key => positive(video[key])) || Object.keys(record(video.drm_info)).length > 0 || Object.keys(record(video.drmInfo)).length > 0) {
    throw new AppError('unsupported', '图片附属视频含已知私有、付费或 DRM 标志');
  }
}

export interface DouyinImageMotion {
  video: Native;
  id: string;
  imageRef: AttachmentRef;
  nativePosition: number;
  nativePath: string;
}

/** Only the measured native type68/clip_type3 representation is interpreted.
 * The native order is the images array, not a new sequence of 2N slide slots. */
export function douyinImageMotion(aweme: Native, image: Native, index: number, owner: ContentRef, limitations: string[]): DouyinImageMotion | undefined {
  if (image.video === undefined || image.video === null) return undefined;
  assertDouyinUnrestrictedVideo(image.video);
  const video = record(image.video), play = record(video.play_addr), cover = record(video.cover);
  const nativePath = 'images[' + index + '].video';
  if (aweme.aweme_type !== 68 || image.clip_type !== 3 || !nonempty(image.uri) || !nonempty(cover.uri) || !nonempty(play.uri)) {
    limitations.push('uninterpreted_image_video:' + nativePath + '; native representation retained in raw');
    return undefined;
  }
  if (cover.uri !== image.uri) throw new AppError('parse_failed', '实况视频封面与所属图片槽位不一致');
  if (Array.isArray(video.bit_rate)) {
    for (const entry of video.bit_rate) {
      const uri = record(record(entry).play_addr).uri;
      if (uri !== undefined && uri !== play.uri) throw new AppError('parse_failed', '实况视频码率候选与所属槽位的视频身份不一致');
    }
  }
  return { video, id: play.uri, imageRef: { content: owner, id: image.uri }, nativePosition: index, nativePath };
}

export function douyinMotionRaw(motion: DouyinImageMotion, native: unknown, nativePath = motion.nativePath) {
  return { nativePosition: motion.nativePosition, nativePath, role: 'live-photo-motion', imageRef: motion.imageRef, native };
}
