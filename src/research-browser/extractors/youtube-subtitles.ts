import { parseCues, type Cue } from '../../video/preview.js';
import type { CapturedCdpResponse } from '../cdp-client.js';

export function isYouTubeTimedtextResponse(url: string, _mimeType: string, status: number): boolean {
  if (status !== 200) return false;
  try {
    const u = new URL(url);
    return u.hostname.endsWith('youtube.com') && u.pathname.includes('/api/timedtext');
  } catch {
    return false;
  }
}

export interface YouTubePassiveSubtitleResult {
  status: 'available' | 'missing';
  source: 'youtube-research-cdp' | 'platform-no-subtitles';
  cues: Cue[];
  ignoredAdResponses: number;
  matchedUrl?: string;
}

/**
 * Extracts subtitles from passively captured `/api/timedtext` responses,
 * strictly enforcing `new URL(reqUrl).searchParams.get('v') === targetVideoId`
 * to isolate and discard pre-roll ad subtitles (e.g. `v=iIzhiuygHwc` observed in F12 I2).
 */
export function extractTargetVideoTimedtext(
  responses: CapturedCdpResponse[],
  targetVideoId: string,
): YouTubePassiveSubtitleResult {
  let ignoredAdResponses = 0;

  for (const resp of responses) {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(resp.url);
    } catch {
      continue;
    }
    if (!parsedUrl.pathname.includes('/api/timedtext')) continue;

    const vParam = parsedUrl.searchParams.get('v');
    if (vParam !== targetVideoId) {
      ignoredAdResponses++;
      continue;
    }

    if (!resp.body || resp.readError || !resp.body.trim()) continue;
    const fmt = parsedUrl.searchParams.get('fmt') === 'vtt' ? 'vtt' : resp.body.trim().startsWith('{') ? 'json3' : 'vtt';
    const cues = parseCues(resp.body, fmt);
    if (cues.length > 0) {
      return {
        status: 'available',
        source: 'youtube-research-cdp',
        cues,
        ignoredAdResponses,
        matchedUrl: resp.url,
      };
    }
  }

  return {
    status: 'missing',
    source: 'platform-no-subtitles',
    cues: [],
    ignoredAdResponses,
  };
}
