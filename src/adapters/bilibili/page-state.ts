import type { Page } from "playwright";
import { logger } from "../../core/logger.js";

/**
 * 真实页面把首屏数据内嵌在 window 上（SSR 状态），改版时优先看这里。
 * 这些状态就是"页面自己拿到的数据"，我们只读取，不做签名或接口调用。
 */
interface BiliWindow extends Window {
  __pinia?: { searchResponse?: { searchAllResponse?: unknown } };
  __INITIAL_STATE__?: { videoData?: unknown };
  __playinfo__?: { data?: unknown };
}

function unwrapValue(value: unknown): unknown {
  if (value && typeof value === "object" && "value" in (value as Record<string, unknown>)) {
    return (value as Record<string, unknown>).value;
  }
  return value;
}

/** 搜页结果在 pinia 的 searchResponse.searchAllResponse（结构同 search/all/v2 的分组）。 */
export async function waitForSearchState(page: Page, timeoutMs: number): Promise<unknown | undefined> {
  try {
    await page.waitForFunction(
      () => Boolean((globalThis as unknown as BiliWindow).__pinia?.searchResponse?.searchAllResponse),
      undefined,
      { timeout: Math.max(500, timeoutMs) },
    );
  } catch {
    logger.debug("search page state not ready");
    return undefined;
  }
  return page
    .evaluate(() => {
      const state = (globalThis as unknown as BiliWindow).__pinia?.searchResponse?.searchAllResponse;
      return state ?? undefined;
    })
    .then(unwrapValue)
    .catch(() => undefined);
}

export interface EmbeddedVideoState {
  view?: unknown;
  playinfo?: unknown;
  cid?: number;
}

/** 视频页：__INITIAL_STATE__.videoData 是详情，__playinfo__.data 是播放信息。 */
export async function waitForVideoState(page: Page, timeoutMs: number): Promise<EmbeddedVideoState> {
  await page
    .waitForFunction(() => Boolean((globalThis as unknown as BiliWindow).__INITIAL_STATE__?.videoData), undefined, {
      timeout: Math.max(500, Math.min(timeoutMs, 20_000)),
    })
    .catch(() => undefined);

  const [view, playinfo, cid] = await Promise.all([
    page.evaluate(() => (globalThis as unknown as BiliWindow).__INITIAL_STATE__?.videoData).catch(() => undefined),
    page.evaluate(() => (globalThis as unknown as BiliWindow).__playinfo__?.data).catch(() => undefined),
    page
      .evaluate(() => {
        const data = (globalThis as unknown as BiliWindow).__INITIAL_STATE__?.videoData as { cid?: number } | undefined;
        return data?.cid;
      })
      .catch(() => undefined),
  ]);
  return { view, playinfo, ...(typeof cid === "number" ? { cid } : {}) };
}

/** 播放信息可能比详情晚到，单独按剩余预算等一次。 */
export async function waitForPlayinfo(page: Page, timeoutMs: number): Promise<unknown | undefined> {
  try {
    await page.waitForFunction(() => Boolean((globalThis as unknown as BiliWindow).__playinfo__?.data), undefined, {
      timeout: Math.max(500, timeoutMs),
    });
  } catch {
    return undefined;
  }
  return page.evaluate(() => (globalThis as unknown as BiliWindow).__playinfo__?.data ?? undefined).catch(() => undefined);
}
