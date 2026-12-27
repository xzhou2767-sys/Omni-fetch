import { randomUUID } from 'node:crypto';
import { AppError, type ErrorPayload } from './errors.js';
import { currentAccount, validateAccountSlot, withAccountContext } from './account-context.js';
import { MESSAGE_PLATFORMS, type MessagePlatform } from './message-analysis.js';

export type ManagedLoginPlatform = 'bilibili' | 'x' | 'xiaohongshu' | 'douyin' | 'reddit' | 'instagram';
export const MANAGED_LOGIN_PLATFORMS: readonly ManagedLoginPlatform[] = Object.freeze([
  'bilibili', 'x', 'xiaohongshu', 'douyin', 'reddit', 'instagram',
]);

export type CapabilitySupportState = 'hard-enforced' | 'observed-only' | 'unsupported';

export interface AccountLifecycleCapabilities {
  interactiveLogin: CapabilitySupportState;
  materialHandoff: CapabilitySupportState;
  activeProbe: CapabilitySupportState;
  recovery: CapabilitySupportState;
  namedSlots: CapabilitySupportState;
  snapshotProtection: CapabilitySupportState;
  handoffTickets: CapabilitySupportState;
}

const PLATFORM_LABELS: Record<string, string> = {
  bilibili: '哔哩哔哩',
  x: 'X',
  xiaohongshu: '小红书',
  douyin: '抖音',
  reddit: 'Reddit',
  instagram: 'Instagram',
  youtube: 'YouTube',
  zhihu: '知乎',
};

/** Static tri-state capability summary for F09 account lifecycle (R2/R3/R5). */
export function accountLifecycleCapabilities(platform: string): AccountLifecycleCapabilities {
  switch (platform as MessagePlatform) {
    case 'bilibili':
    case 'douyin':
    case 'x':
    case 'xiaohongshu':
    case 'reddit':
      return {
        interactiveLogin: platform==='xiaohongshu'?'unsupported':'hard-enforced',
        materialHandoff: platform === 'xiaohongshu' ? 'hard-enforced' : 'unsupported',
        activeProbe: 'hard-enforced',
        recovery: 'hard-enforced',
        namedSlots: 'hard-enforced',
        snapshotProtection: process.platform === 'win32' ? 'hard-enforced' : 'observed-only',
        handoffTickets: 'hard-enforced',
      };
    case 'instagram':
      return {
        interactiveLogin: 'hard-enforced',
        materialHandoff: 'hard-enforced',
        activeProbe: 'hard-enforced',
        recovery: 'hard-enforced',
        namedSlots: 'hard-enforced',
        snapshotProtection: process.platform === 'win32' ? 'hard-enforced' : 'observed-only',
        handoffTickets: 'hard-enforced',
      };
    case 'youtube':
      return {
        interactiveLogin: 'unsupported',
        materialHandoff: 'unsupported',
        activeProbe: 'unsupported',
        recovery: 'unsupported',
        namedSlots: 'unsupported',
        snapshotProtection: 'unsupported',
        handoffTickets: 'hard-enforced',
      };
    case 'zhihu':
      return {
        interactiveLogin: 'unsupported',
        materialHandoff: 'observed-only',
        activeProbe: 'unsupported',
        recovery: 'unsupported',
        namedSlots: 'unsupported',
        snapshotProtection: 'unsupported',
        handoffTickets: 'hard-enforced',
      };
    default:
      return {
        interactiveLogin: 'unsupported',
        materialHandoff: 'unsupported',
        activeProbe: 'unsupported',
        recovery: 'unsupported',
        namedSlots: 'unsupported',
        snapshotProtection: 'unsupported',
        handoffTickets: 'unsupported',
      };
  }
}

export function isManagedLoginPlatform(platform: string): platform is ManagedLoginPlatform {
  return (MANAGED_LOGIN_PLATFORMS as readonly string[]).includes(platform);
}

export type LoginStage = 'opening' | 'waiting_for_user' | 'verifying';
export interface LoginCompletion {
  platform: string;
  account: string;
  state: 'completed';
  verifiedAt: string;
}
export type LoginRunner = (options: {
  platform?: string;
  account?: string;
  timeoutMs: number;
  signal: AbortSignal;
  onState: (state: LoginStage) => void;
  probeKeyword?:string;
  onWaiting?:(complete:()=>void)=>void;
}) => Promise<LoginCompletion>;

export interface LoginFlowStatus {
  platform: string;
  account: string;
  loginRef: string;
  state: LoginStage | 'completed' | 'failed' | 'cancelled';
  startedAt: string;
  verifiedAt?: string;
  error?: ErrorPayload;
  humanAction?: string;
}

interface Job {
  status: LoginFlowStatus;
  controller: AbortController;
  done: Promise<void>;
  manualComplete?:()=>void;
  probeKeyword?:string;
}

const controllers = new Set<LoginFlowController>();
const terminal = (state: LoginFlowStatus['state']) => ['completed', 'failed', 'cancelled'].includes(state);

/** A login is an explicit, process-owned job. Status calls never start browsers,
 * repeat authentication, or expose the internal candidate or credential state.
 * Generalized across managed platforms while preserving single-runner default ('douyin'). */
export class LoginFlowController {
  private readonly jobs = new Map<string, Job>();
  private readonly runners = new Map<string, LoginRunner>();
  private closed = false;

  constructor(
    private readonly defaultRunner?: LoginRunner,
    private readonly defaultPlatform: string = 'douyin',
  ) {
    if (defaultRunner) this.runners.set(defaultPlatform, defaultRunner);
    controllers.add(this);
  }

  register(platform: string, runner: LoginRunner): this {
    this.runners.set(platform, runner);
    return this;
  }

  hasPlatform(platform: string): boolean {
    return this.runners.has(platform);
  }

  start(timeoutMs = 600_000, platform = this.defaultPlatform, accountInput?: string,options:{probeKeyword?:string}={}): LoginFlowStatus {
    if (this.closed) throw new AppError('unsupported', '登录服务已关闭');
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 600_000) {
      throw new AppError('invalid_argument', '登录预算须为 1..600000 毫秒');
    }
    const runner = this.runners.get(platform);
    if (!runner) {
      const known = (MESSAGE_PLATFORMS as readonly string[]).includes(platform);
      throw new AppError(
        'unsupported',
        known ? `平台 ${platform} 未声明受管交互登录流` : `不支持的平台: ${platform}`,
        { hint: '请先查看 capabilities 的账户生命周期声明；YouTube（匿名）与知乎（调用方本机管理）不使用受管交互登录' },
      );
    }
    const account = validateAccountSlot(accountInput ?? currentAccount());
    for (const job of this.jobs.values()) {
      if (!terminal(job.status.state) && job.status.platform === platform && job.status.account === account) {
        if(job.probeKeyword!==options.probeKeyword)throw new AppError('invalid_argument','已有登录任务绑定另一核验关键词；请先完成或取消');
        return this.snapshot(job);
      }
    }
    while (this.jobs.size >= 16) {
      const oldestTerminal = [...this.jobs].find(([, job]) => terminal(job.status.state));
      if (!oldestTerminal) throw new AppError('unsupported', '人工登录任务已达上限；请先完成或取消现有任务');
      this.jobs.delete(oldestTerminal[0]);
    }
    const controller = new AbortController();
    const label = PLATFORM_LABELS[platform] ?? platform;
    const status: LoginFlowStatus = {
      platform,
      account,
      loginRef: randomUUID(),
      state: 'opening',
      startedAt: new Date().toISOString(),
    };
    const job: Job = { status, controller, done: Promise.resolve(),probeKeyword:options.probeKeyword };
    this.jobs.set(status.loginRef, job);
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    job.done = Promise.resolve().then(() => {
      if (controller.signal.aborted) throw new AppError('timeout', '登录已取消');
      return withAccountContext(account, () => runner({
        platform,
        account,
        timeoutMs,
        signal: controller.signal,
        onState: state => { if (!controller.signal.aborted) job.status.state = state; },
        ...(options.probeKeyword!==undefined?{probeKeyword:options.probeKeyword}:{}),
        onWaiting:complete=>{if(!controller.signal.aborted){job.manualComplete=complete;job.status.state='waiting_for_user';}},
      }));
    }).then(result => {
      // A runner reports completion only after publication and cleanup. If a
      // cancellation raced after commit, retain the real committed outcome.
      job.status = {
        ...status,
        platform: result.platform || platform,
        account: result.account || account,
        state: 'completed',
        verifiedAt: result.verifiedAt,
      };
    }, error => {
      const code = error instanceof AppError ? error.code : 'internal';
      const cancelled = controller.signal.aborted && code === 'timeout';
      const hint = code === 'risk_control'
        ? `平台要求人工验证；请在正常${label}窗口由本人处理验证，完成后重新开始登录。不要自动重试或求解验证码。`
        : code === 'login_required'
        ? '本次登录尚未通过验证；请重新调用 account_login start，并在专用窗口完成正常登录。'
        : '请查询当前绑定状态后决定是否重试；此状态不表示原账号已退出。';
      job.status = {
        ...status,
        state: cancelled ? 'cancelled' : 'failed',
        error: {
          code,
          message: cancelled ? '登录已取消，资源清理已结束。' : '登录流程未确认完成，请查询当前绑定状态。',
          hint,
        },
        ...(code === 'risk_control' ? { humanAction: hint } : {}),
      };
    }).finally(() => clearTimeout(timer));
    return this.snapshot(job);
  }

  status(ref: string, expectedPlatform?: string, expectedAccount?: string): LoginFlowStatus {
    const job = this.job(ref);
    if (expectedPlatform && job.status.platform !== expectedPlatform) {
      throw new AppError('invalid_argument', '登录引用与所选平台不一致');
    }
    if (expectedAccount !== undefined && job.status.account !== expectedAccount) throw new AppError('invalid_argument', '登录引用与所选账号槽位不一致');
    return this.snapshot(job);
  }

  complete(ref:string,platform:string,account:string):LoginFlowStatus{
    this.status(ref,platform,account);const job=this.job(ref);
    if(job.status.state!=='waiting_for_user'||!job.manualComplete||job.controller.signal.aborted)throw new AppError('invalid_argument','本任务当前未等待明确人工完成信号');
    const complete=job.manualComplete;job.manualComplete=undefined;complete();job.status.state='verifying';return this.snapshot(job);
  }

  async cancel(ref: string, expectedPlatform?: string, expectedAccount?: string): Promise<LoginFlowStatus> {
    const job = this.job(ref);
    if (expectedPlatform && job.status.platform !== expectedPlatform) {
      throw new AppError('invalid_argument', '登录引用与所选平台不一致');
    }
    if (expectedAccount !== undefined && job.status.account !== expectedAccount) throw new AppError('invalid_argument', '登录引用与所选账号槽位不一致');
    if (!terminal(job.status.state)) job.controller.abort();
    await job.done;
    return this.snapshot(job);
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const job of this.jobs.values()) if (!terminal(job.status.state)) job.controller.abort();
    await Promise.all([...this.jobs.values()].map(job => job.done));
    controllers.delete(this);
  }

  private job(ref: string): Job {
    const job = this.jobs.get(ref);
    if (!job) throw new AppError('invalid_argument', '登录引用不属于当前 MCP 服务进程；请查询账号状态或显式重新开始');
    return job;
  }

  private snapshot(job: Job): LoginFlowStatus {
    const label = PLATFORM_LABELS[job.status.platform] ?? job.status.platform;
    return {
      ...job.status,
      ...(job.status.error ? { error: { ...job.status.error } } : {}),
      ...(job.status.state === 'waiting_for_user'
        ? { humanAction: job.status.platform==='xiaohongshu'?'小红书只接收已由本人在受管专用 Profile 完成的材料交接；不打开通用交互弹窗。':job.manualComplete?`请在${label}专用窗口完成正常登录，再调用 account_login complete；该信号只允许独立验证，不代表发布成功。`:`请在已打开的${label}窗口使用专用账号完成登录并关闭窗口，随后独立核验。` }
        : {}),
    };
  }
}

export async function closeLoginFlows(): Promise<void> {
  await Promise.all([...controllers].map(controller => controller.close()));
}
