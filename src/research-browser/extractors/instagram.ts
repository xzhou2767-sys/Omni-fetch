import type { DetailV2 } from '../../core/contract-v2.js';
import { AppError } from '../../core/errors.js';
import { cleanText } from './common.js';

export interface InstagramDomSnapshot {
  pageUrl: string;
  title?: string;
  ogTitle?: string;
  ogDescription?: string;
  ogImage?: string;
  ogType?: string;
  ogVideo?: string;
  textContent?: string;
  images?: string[];
  videos?: string[];
  hasVideoElement?: boolean;
  hasLoginWall?: boolean;
}

/**
 * Maps rendered Instagram public detail DOM/meta (verified in F12 I3b to bypass
 * anonymous Node HTTP empty shells) into F03 DetailV2.
 */
export function parseInstagramRenderedDom(
  snap: InstagramDomSnapshot,
  collectedAt = new Date().toISOString(),
): DetailV2 {
  const bodyText = cleanText(snap.textContent);
  if (snap.hasLoginWall && !bodyText && !snap.ogTitle) {
    throw new AppError('login_required', 'Instagram 当前页面被登录墙拦截', {
      hint: '请在隔离研究浏览器登录后重试或使用一键剪藏',
    });
  }

  const images = (snap.images ?? []).filter((u) => /^https?:\/\//.test(u)).slice(0, 12);
  const videoSet = new Set((snap.videos ?? []).filter((u) => /^https?:\/\//.test(u)));
  if (snap.ogVideo && /^https?:\/\//.test(snap.ogVideo)) videoSet.add(snap.ogVideo);
  const videos = [...videoSet].slice(0, 4);
  const isVideo =
    videos.length > 0 ||
    snap.hasVideoElement === true ||
    /^video/i.test(snap.ogType ?? '') ||
    /\/(?:reel|tv)\//i.test(snap.pageUrl);
  const title = cleanText(snap.ogTitle ?? snap.title, 500);
  const text = bodyText ?? cleanText(snap.ogDescription);

  if (!title && !text && images.length === 0 && !isVideo) {
    throw new AppError('parse_failed', 'Instagram 页面渲染结果为空壳，未提取到公开内容');
  }

  const match = /\/(?:p|reel|tv)\/([A-Za-z0-9_-]+)/.exec(snap.pageUrl);
  const id = match?.[1] ?? snap.pageUrl;

  return {
    contractVersion: 2,
    operation: 'detail',
    item: {
      ref: { platform: 'instagram', id },
      type: isVideo ? 'video' : images.length > 0 ? 'image' : 'text',
      url: snap.pageUrl,
      title,
      text,
      coverUrl: snap.ogImage && /^https?:\/\//.test(snap.ogImage) ? snap.ogImage : images[0],
      attachments: [
        ...videos.map((url) => ({ type: 'video' as const, url })),
        ...images.map((url) => ({ type: 'image' as const, url })),
      ],
      raw: { provider: 'f12b-research-chrome' },
    },
    source: {
      method: 'dom',
      pageUrl: snap.pageUrl,
      collectedAt,
      limitations: [
        'research-chrome-passive',
        'caller-declared-read-only',
        ...(isVideo && videos.length === 0 ? ['instagram_mse_blob_video_element'] : []),
      ],
    },
  };
}
