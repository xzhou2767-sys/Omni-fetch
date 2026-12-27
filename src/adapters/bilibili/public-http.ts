import type { Deadline } from '../../core/deadline.js';
import type { VideoDetail } from '../../core/types.js';
import { AppError } from '../../core/errors.js';
import { fetchPublicJson, type PublicFetch } from '../public-http.js';
import { BILI } from './constants.js';
import { parseView, unwrap, type BiliEnvelope, type BiliViewData } from './parse.js';
import { parseObservedPopularResponse } from './popular.js';

export const BILIBILI_PUBLIC_MAX_BYTES = 4 * 1024 * 1024;

export interface BilibiliPublicHttpOptions {
  signal?: AbortSignal;
  fetch?: PublicFetch;
}

/**
 * Anonymous, lock-free public video detail via Bilibili public web view API.
 * Never opens Playwright and never waits on or modifies managed account profile locks.
 */
export async function fetchBilibiliPublicDetail(
  bvid: string,
  deadline: Deadline,
  options: BilibiliPublicHttpOptions = {},
): Promise<VideoDetail> {
  const url = `https://api.bilibili.com/x/web-interface/view?bvid=${encodeURIComponent(bvid)}`;
  const res = await fetchPublicJson<BiliEnvelope<BiliViewData>>(url, deadline, {
    label: 'B站公开视频详情',
    maxBytes: BILIBILI_PUBLIC_MAX_BYTES,
    headers: { referer: `${BILI.origin}/` },
    signal: options.signal,
    fetch: options.fetch,
  });
  const data = unwrap(res.json, '视频详情');
  const detail = parseView(data, bvid);
  return {
    ...detail,
    raw: {
      provider: 'bilibili-public-http',
      accountLockBypassed: true,
      requestedUrl: res.requestedUrl,
      collectedAt: res.collectedAt,
      payload: detail.raw,
    },
  };
}

/**
 * Anonymous, lock-free public popular list via Bilibili public web popular API.
 * Never acquires managed account profile locks so protected locks cannot block public reads.
 */
export async function fetchBilibiliPublicPopular(
  pageNumber: number,
  deadline: Deadline,
  options: BilibiliPublicHttpOptions = {},
) {
  const url = `https://api.bilibili.com/x/web-interface/popular?ps=20&pn=${pageNumber}`;
  const res = await fetchPublicJson<unknown>(url, deadline, {
    label: 'B站公开热门列表',
    maxBytes: BILIBILI_PUBLIC_MAX_BYTES,
    headers: { referer: `${BILI.origin}/v/popular/all` },
    signal: options.signal,
    fetch: options.fetch,
  });
  const native = await parseObservedPopularResponse(res.json, pageNumber, async () => {
    // Public anonymous endpoint has no managed session to revoke.
  });
  return {
    ...native,
    raw: {
      provider: 'bilibili-public-http',
      accountLockBypassed: true,
      requestedUrl: res.requestedUrl,
      collectedAt: res.collectedAt,
      payload: native.raw,
    },
  };
}
