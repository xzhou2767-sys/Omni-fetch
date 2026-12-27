import type { ContentV2, DetailV2, ListV2, PositionV2 } from '../../core/contract-v2.js';
import { AppError } from '../../core/errors.js';
import { cleanText } from './common.js';

/**
 * Projects Xiaohongshu `window.__INITIAL_STATE__` (already rendered by the page)
 * into F03 ListV2 or DetailV2. Retains `xsecToken` only in the item URL for this
 * single read; never persists or borrows tokens across sessions.
 */
export function parseXiaohongshuInitialState(
  state: unknown,
  pageUrl: string,
  collectedAt = new Date().toISOString(),
  mode: 'list' | 'detail' = 'list',
): ListV2 | DetailV2 {
  if (!state || typeof state !== 'object') {
    throw new AppError('parse_failed', '小红书页面缺少 window.__INITIAL_STATE__');
  }
  const s = state as Record<string, any>;

  if (mode === 'detail') {
    const noteMap = s.note?.noteDetailMap;
    const firstKey = noteMap && typeof noteMap === 'object' ? Object.keys(noteMap)[0] : undefined;
    const note = firstKey ? noteMap[firstKey]?.note : undefined;
    if (!note || !note.noteId) {
      throw new AppError('parse_failed', '小红书详情状态中未找到有效笔记节点');
    }
    const xsec = typeof note.xsecToken === 'string' && note.xsecToken ? `?xsec_token=${encodeURIComponent(note.xsecToken)}` : '';
    const images: string[] = Array.isArray(note.imageList)
      ? note.imageList.map((img: any) => img?.urlDefault || img?.urlPre || img?.url).filter((u: unknown): u is string => typeof u === 'string' && /^https?:\/\//.test(u))
      : [];
    const videoUrl = note.video?.media?.stream?.h264?.[0]?.masterUrl;
    const item: ContentV2 = {
      ref: { platform: 'xiaohongshu', id: String(note.noteId) },
      type: note.type === 'video' || videoUrl ? 'video' : images.length ? 'image' : 'text',
      url: `https://www.xiaohongshu.com/explore/${note.noteId}${xsec}`,
      title: cleanText(note.title, 500),
      text: cleanText(note.desc),
      author: cleanText(note.user?.nickname, 200),
      coverUrl: images[0],
      attachments: [
        ...images.map((url) => ({ type: 'image' as const, url })),
        ...(typeof videoUrl === 'string' && /^https?:\/\//.test(videoUrl) ? [{ type: 'video' as const, url: videoUrl }] : []),
      ],
      raw: { provider: 'f12b-research-chrome', xsecTokenPresent: Boolean(note.xsecToken) },
    };
    return {
      contractVersion: 2,
      operation: 'detail',
      item,
      source: {
        method: 'page_state',
        pageUrl,
        collectedAt,
        limitations: ['research-chrome-passive', 'caller-declared-read-only'],
      },
    };
  }

  const feeds: any[] = Array.isArray(s.feed?.feeds)
    ? s.feed.feeds
    : Array.isArray(s.search?.feeds)
      ? s.search.feeds
      : [];

  if (feeds.length === 0) {
    throw new AppError('parse_failed', '小红书 __INITIAL_STATE__ 未包含可用笔记流（可能为空壳页或未渲染完成）');
  }

  const positions: PositionV2[] = feeds.map((entry) => {
    const id = String(entry?.id ?? entry?.noteCard?.noteId ?? '');
    const card = entry?.noteCard ?? entry;
    if (!id) {
      return { kind: 'other', raw: { provider: 'f12b-research-chrome', modelType: entry?.modelType } };
    }
    const xsec = typeof entry?.xsecToken === 'string' && entry.xsecToken ? `?xsec_token=${encodeURIComponent(entry.xsecToken)}` : '';
    const cover = card?.cover?.urlDefault || card?.cover?.urlPre || card?.cover?.url;
    const item: ContentV2 = {
      ref: { platform: 'xiaohongshu', id },
      type: card?.type === 'video' ? 'video' : cover ? 'image' : 'text',
      url: `https://www.xiaohongshu.com/explore/${id}${xsec}`,
      title: cleanText(card?.displayTitle ?? card?.title, 500),
      author: cleanText(card?.user?.nickname ?? card?.user?.nickName, 200),
      ...(typeof cover === 'string' && /^https?:\/\//.test(cover) ? { coverUrl: cover, attachments: [{ type: 'image', url: cover }] } : {}),
      raw: { provider: 'f12b-research-chrome', xsecTokenPresent: Boolean(entry?.xsecToken) },
    };
    return { kind: 'content', item };
  });

  return {
    contractVersion: 2,
    operation: 'list',
    surface: 'home/feed',
    positions,
    hasMore: false,
    source: {
      method: 'page_state',
      pageUrl,
      collectedAt,
      limitations: ['research-chrome-passive', 'caller-declared-read-only'],
    },
  };
}
