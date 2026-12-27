import type { Page, Response } from "playwright";
import { AppError } from "./errors.js";
import { publicOutput } from "./public-output.js";

/** 只按 pathname 匹配，避免把 query 里的任何内容当成判据。 */
export type PathMatcher = (url: URL) => boolean;

export function pathnameMatcher(pattern: RegExp): PathMatcher {
  return (url) => pattern.test(url.pathname);
}

export interface InterceptedJson<T> {
  url: string;
  json: T;
}

/**
 * 一次拦截 = 一个句柄：promise 结算后（成功、超时、出错）自动摘监听、清定时器；
 * 调用方还可用 cancel() 提前收尾（例如导航失败、上层提前返回），不留悬挂的监听与定时器。
 */
export interface InterceptHandle<T> {
  promise: Promise<InterceptedJson<T>>;
  cancel: (reason?: string) => void;
}

/** 错误可进入日志：仅隐藏明确认证字段，不改变成功结果中的原始 URL。 */
function diagnosticUrl(raw: string): string {
  const url = new URL(raw);
  url.username = "";
  url.password = "";
  return publicOutput(url.toString()) as string;
}

function classifyStatus(response: Response): void {
  const status = response.status();
  if (status === 429) {
    const retryAfter = Number.parseInt(response.headers()["retry-after"] ?? "", 10);
    throw new AppError("rate_limited", "平台返回 429（请求过多）", {
      retryAfterMs: Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 30_000,
      hint: "等一会儿再试；这不是风控",
    });
  }
  if (status === 412) {
    throw new AppError("risk_control", "平台返回 412（风控拦截）", { hint: "降低调用频率，或先在浏览器里人工访问一次页面" });
  }
  if (status === 404) throw new AppError("not_found", `平台返回 404：${diagnosticUrl(response.url())}`);
  if (status >= 400) throw new AppError("internal", `平台返回 HTTP ${status}：${diagnosticUrl(response.url())}`);
}

export function interceptJson<T>(page: Page, matcher: PathMatcher, timeoutMs: number): InterceptHandle<T> {
  let settled = false;
  let timer: NodeJS.Timeout | undefined;
  let resolveValue!: (value: InterceptedJson<T>) => void;
  let rejectValue!: (error: unknown) => void;

  const promise = new Promise<InterceptedJson<T>>((resolve, reject) => {
    resolveValue = resolve;
    rejectValue = reject;
  });
  // 取消/超时后没有调用方 await 时，也不产生 unhandled rejection。
  promise.catch(() => undefined);

  const cleanup = (): void => {
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
    page.off("response", onResponse);
  };

  const settle = (action: () => void): void => {
    if (settled) return;
    settled = true;
    cleanup();
    action();
  };

  function onResponse(response: Response): void {
    if (settled) return;
    let url: URL;
    try {
      url = new URL(response.url());
    } catch {
      return;
    }
    if (!matcher(url)) return;
    void (async () => {
      try {
        classifyStatus(response);
        const json = (await response.json()) as T;
        settle(() => resolveValue({ url: response.url(), json }));
      } catch (error) {
        settle(() =>
          rejectValue(
            error instanceof AppError ? error : new AppError("parse_failed", "平台响应不是合法 JSON", { cause: error }),
          ),
        );
      }
    })();
  }

  page.on("response", onResponse);
  timer = setTimeout(() => {
    settle(() =>
      rejectValue(
        new AppError("timeout", `等待平台响应超时（${timeoutMs}ms）`, {
          hint: "页面结构或接口地址可能已变化，检查 adapters/bilibili/constants.ts",
        }),
      ),
    );
  }, timeoutMs);
  timer.unref?.();

  return {
    promise,
    cancel: (reason?: string) =>
      settle(() => rejectValue(new AppError("internal", reason ?? "拦截已取消"))),
  };
}

/** 便捷包装：只需要 promise 时用。 */
export async function waitForJsonWithUrl<T>(page: Page, matcher: PathMatcher, timeoutMs: number): Promise<InterceptedJson<T>> {
  return interceptJson<T>(page, matcher, timeoutMs).promise;
}

export async function waitForJsonResponse<T>(page: Page, matcher: PathMatcher, timeoutMs: number): Promise<T> {
  return (await waitForJsonWithUrl<T>(page, matcher, timeoutMs)).json;
}