import type { BrowserContext } from "playwright";
import { BILI } from "../adapters/bilibili/constants.js";
import { config } from "../core/config.js";
import { AppError } from "../core/errors.js";
import { candidateLogin, probeCandidate } from "../core/session.js";
import { checkLoginControl, loginDeadline } from '../core/login-control.js';

interface LoginDependencies {
  candidate: typeof candidateLogin;
  probe: typeof probeCandidate;
  now: () => number;
  wait: (ms: number) => Promise<void>;
  notify: (text: string) => void;
  waitMs: number;
  pollMs: number;
}

/** Only the candidate transaction can announce success; failed probes are never swallowed. */
export async function interactiveLogin(dependencies?: Partial<LoginDependencies>): Promise<void> {
  const deps: LoginDependencies = {
    candidate: candidateLogin, probe: probeCandidate, now: Date.now,
    wait: ms => new Promise(resolve => setTimeout(resolve, ms)),
    notify: text => { process.stderr.write(text); },
    waitMs: config.loginWaitMs, pollMs: config.loginPollMs, ...dependencies,
  };
  await deps.candidate("bilibili", async (context: BrowserContext) => {
    checkLoginControl();
    const page = context.pages()[0] ?? await context.newPage();
    try { await page.goto(BILI.loginPage, { waitUntil: "domcontentloaded" }); }
    catch (cause) { throw new AppError("network_error", "打开登录页失败", { cause }); }
    deps.notify("已打开独立登录页，请用专用账号完成登录；原账号数据不会被覆盖。\n");
    const deadline = deps.now() + deps.waitMs;
    while (deps.now() < deadline) {
      checkLoginControl();
      if (await deps.probe(context)) return;
      await deps.wait(Math.min(deps.pollMs, loginDeadline()?.remaining() ?? deps.pollMs));
    }
    throw new AppError("login_required", "等待登录超时", { hint: "重新执行 npm run cli -- login" });
  });
  deps.notify("登录成功，已通过平台验证并发布。\n");
}
