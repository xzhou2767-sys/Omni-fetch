import path from 'node:path';
import { mkdir } from 'node:fs/promises';
import { config } from '../core/config.js';
import { Deadline } from '../core/deadline.js';
import { AppError } from '../core/errors.js';
import { atomicJson, safePath } from '../core/ops-storage.js';
import { recordWorkbench, sourceKey } from '../workbench/store.js';
import { CdpClient } from './cdp-client.js';
import { launchResearchBrowser } from './launcher.js';
import { assertResearchPageHealthy, type ResearchOperation, type ResearchPlatform } from './extractors/common.js';
import { parseXiaohongshuInitialState } from './extractors/xiaohongshu.js';
import { isDouyinPassiveResponse, parseDouyinCapturedResponses } from './extractors/douyin.js';
import { isZhihuPassiveResponse, parseZhihuInitialDataAndResponses } from './extractors/zhihu.js';
import { parseInstagramRenderedDom, type InstagramDomSnapshot } from './extractors/instagram.js';
import {
  extractTargetVideoTimedtext,
  isYouTubeTimedtextResponse,
  type YouTubePassiveSubtitleResult,
} from './extractors/youtube-subtitles.js';

export interface ResearchCaptureRequest {
  platform: ResearchPlatform;
  operation: ResearchOperation;
  target?: string;
  slot?: string;
  attachPort?: number;
  headless?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
  root?: string;
}

function buildTargetUrl(platform: ResearchPlatform, operation: ResearchOperation, target?: string): { url: string; videoId?: string } {
  const t = target?.trim() ?? '';
  if (platform === 'xiaohongshu') {
    if (operation === 'detail' && t) {
      return { url: /^https?:\/\//.test(t) ? t : `https://www.xiaohongshu.com/explore/${encodeURIComponent(t)}` };
    }
    if (operation === 'search' && t) {
      return { url: `https://www.xiaohongshu.com/search_result?keyword=${encodeURIComponent(t)}&source=web_search_result_notes` };
    }
    return { url: 'https://www.xiaohongshu.com/explore' };
  }
  if (platform === 'douyin') {
    if (operation === 'detail' && t) {
      return { url: /^https?:\/\//.test(t) ? t : `https://www.douyin.com/video/${encodeURIComponent(t)}` };
    }
    if (operation === 'search' && t) {
      return { url: `https://www.douyin.com/search/${encodeURIComponent(t)}` };
    }
    return { url: 'https://www.douyin.com/hot' };
  }
  if (platform === 'zhihu') {
    if (operation === 'detail' && t) {
      if (/^https?:\/\//.test(t)) return { url: t };
      return { url: `https://www.zhihu.com/question/${encodeURIComponent(t)}` };
    }
    if (operation === 'search' && t) {
      return { url: `https://www.zhihu.com/search?type=content&q=${encodeURIComponent(t)}` };
    }
    return { url: 'https://www.zhihu.com/explore' };
  }
  if (platform === 'instagram') {
    if (!t) throw new AppError('invalid_argument', 'Instagram 研究捕获需要帖子 ID 或 URL');
    if (/^https?:\/\//.test(t)) {
      if (!/instagram\.com\/(?:p|reel|tv)\/[A-Za-z0-9_-]+/i.test(t)) {
        throw new AppError('invalid_argument', 'Instagram 详情仅支持 /p/、/reel/ 或 /tv/ 帖子链接');
      }
      return { url: t };
    }
    if (!/^[A-Za-z0-9_-]+$/.test(t)) {
      throw new AppError('invalid_argument', 'Instagram 帖子短码格式无效');
    }
    return { url: `https://www.instagram.com/p/${encodeURIComponent(t)}/` };
  }
  // youtube subtitles
  if (!t) throw new AppError('invalid_argument', 'YouTube 字幕捕获需要视频 ID 或 URL');
  let videoId = t;
  if (/^https?:\/\//.test(t)) {
    const u = new URL(t);
    videoId = u.searchParams.get('v') ?? u.pathname.split('/').filter(Boolean).pop() ?? t;
  }
  return { url: `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`, videoId };
}

async function waitForPageSettled(cdp: CdpClient, deadline: Deadline, signal?: AbortSignal, minWaitMs = 2500): Promise<void> {
  const start = Date.now();
  while (deadline.remaining() > 500) {
    if (signal?.aborted) throw new AppError('timeout', '研究浏览器捕获已取消');
    const readyState = await cdp.evaluate<string>('document.readyState', 3000, signal).catch(() => 'loading');
    if (readyState === 'complete' && Date.now() - start >= minWaitMs) break;
    await new Promise((r) => setTimeout(r, 250));
  }
}

export async function runResearchCapture(
  req: ResearchCaptureRequest,
): Promise<unknown> {
  const root = req.root ?? config.dataDir;
  const deadline = new Deadline(req.timeoutMs ?? 35_000);
  const { url, videoId } = buildTargetUrl(req.platform, req.operation, req.target);
  const browser = await launchResearchBrowser({
    slot: req.slot ?? 'default',
    dataDir: root,
    attachPort: req.attachPort,
    headless: req.headless ?? true,
    timeoutMs: Math.min(20_000, deadline.remaining()),
    signal: req.signal,
  });

  let cdp: CdpClient | undefined;
  try {
    const conn = await CdpClient.connectToPage(browser.port, {
      createTab: req.attachPort !== undefined,
      timeoutMs: Math.min(10_000, deadline.remaining()),
      signal: req.signal,
    });
    cdp = conn.client;

    const filter =
      req.platform === 'douyin'
        ? isDouyinPassiveResponse
        : req.platform === 'zhihu'
          ? isZhihuPassiveResponse
          : req.platform === 'youtube'
            ? isYouTubeTimedtextResponse
            : () => false;

    await cdp.startPassiveCapture(filter, undefined, req.signal);
    await cdp.navigate(url, Math.min(20_000, deadline.remaining()), req.signal);
    await waitForPageSettled(cdp, deadline, req.signal, req.platform === 'youtube' ? 4000 : 2800);

    const obs = await cdp.evaluate<{ url: string; title: string; bodyText: string }>(`(() => ({
      url: location.href,
      title: document.title || '',
      bodyText: (document.body?.innerText || '').slice(0, 1200)
    }))()`, 5000, req.signal);

    assertResearchPageHealthy(obs, req.platform);
    const captured = await cdp.flushCaptures();
    const collectedAt = new Date().toISOString();

    if (req.platform === 'youtube') {
      const targetId = videoId!;
      const subRes: YouTubePassiveSubtitleResult = extractTargetVideoTimedtext(captured, targetId);
      if (subRes.status === 'available' && subRes.matchedUrl) {
        const ref = { platform: 'youtube', id: targetId };
        const dir = await safePath(root, 'cache/video-preview/sources');
        await mkdir(dir, { recursive: true });
        await atomicJson(root, path.join('cache/video-preview/sources', `${sourceKey(ref, 'default', 'caller-declared')}.json`), {
          version: 1,
          owner: 'omni-preview-source-v1',
          ref,
          pageUrl: url,
          account: 'default',
          identity: 'caller-declared',
          expiresAt: Date.now() + 24 * 60 * 60 * 1000,
          videos: [],
          audios: [],
          subtitles: [{ url: subRes.matchedUrl, format: 'json3' }],
          images: [],
        });
      }
      return subRes;
    }

    let result: any;
    if (req.platform === 'xiaohongshu') {
      const state = await cdp.evaluate('window.__INITIAL_STATE__ || null', 5000, req.signal);
      result = parseXiaohongshuInitialState(state, obs.url, collectedAt, req.operation === 'detail' ? 'detail' : 'list');
    } else if (req.platform === 'douyin') {
      result = parseDouyinCapturedResponses(captured, obs.url, collectedAt, req.operation === 'detail' ? 'detail' : 'list');
    } else if (req.platform === 'zhihu') {
      const initialData = await cdp.evaluate(`(() => {
        const el = document.querySelector('#js-initialData');
        if (!el || !el.textContent) return null;
        try { return JSON.parse(el.textContent); } catch { return null; }
      })()`, 5000, req.signal);
      result = parseZhihuInitialDataAndResponses(initialData, captured, obs.url, collectedAt, req.operation === 'detail' ? 'detail' : 'list');
    } else {
      const snap = await cdp.evaluate<InstagramDomSnapshot>(`(() => {
        const pick = (n) => document.querySelector('meta[property="' + n + '"], meta[name="' + n + '"]')?.getAttribute('content') || '';
        const text = (document.querySelector('main, article')?.innerText || document.body?.innerText || '').trim();
        return {
          pageUrl: location.href,
          title: document.title || '',
          ogTitle: pick('og:title'),
          ogDescription: pick('og:description') || pick('description'),
          ogImage: pick('og:image'),
          ogType: pick('og:type'),
          ogVideo: pick('og:video') || pick('og:video:secure_url'),
          textContent: text.slice(0, 8000),
          images: [...document.querySelectorAll('img')].map(i => i.currentSrc || i.src).filter(u => /^https?:\\/\\//.test(u)).slice(0, 12),
          videos: [...document.querySelectorAll('video, video source')].map(v => v.currentSrc || v.src).filter(u => /^https?:\\/\\//.test(u)).slice(0, 4),
          hasVideoElement: document.querySelectorAll('video').length > 0,
          hasLoginWall: /accounts\\/login/i.test(location.href) || (/log in|sign up/i.test(document.title || '') && text.length < 100)
        };
      })()`, 5000, req.signal);
      result = parseInstagramRenderedDom(snap, collectedAt);
    }

    await recordWorkbench(
      result,
      {
        operation: req.operation === 'detail' ? 'detail' : 'list',
        platform: req.platform,
        account: 'default',
        identity: 'caller-declared',
        capturePosters: false,
      },
      root,
    );

    return result;
  } finally {
    await cdp?.close().catch(() => {});
    await browser.close().catch(() => {});
  }
}
