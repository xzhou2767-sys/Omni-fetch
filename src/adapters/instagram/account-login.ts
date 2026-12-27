import type { AccountLoginOptions } from '../runtime.js';
import { AppError } from '../../core/errors.js';
import { Deadline } from '../../core/deadline.js';
import { browserProfileDir, presets } from '../../core/config.js';
import { recordAccountObservation } from '../../core/accounts.js';
import { validateKeywordInput } from './keyword.js';
import { createInstagramManagedComposer } from './managed-composer.js';
import { createInstagramLeasedOpener } from './leased-opener.js';
import { createInstagramReauthorizationMaterialSourceDriver } from './authorized-material-source.js';
import { createInstagramOfficialManualLoginExperimentDriver, isControlledLoginSource } from './controlled-login-source.js';
import { issueInstagramOfficialManualAuthExperimentGrant } from './controlled-login-policy.js';

/** Fixed-default human reauthorization. This is never invoked by content reads,
 * probes, MCP startup, environment variables or a login_required fallback. */
export async function loginInstagramDefault(options: AccountLoginOptions = {}): Promise<void> {
  if (!options || typeof options !== 'object' || Array.isArray(options)) throw new AppError('invalid_argument', 'Instagram 登录参数无效');
  const input: Record<string, unknown> = {};
  for (const key of Reflect.ownKeys(options)) {
    const d = Object.getOwnPropertyDescriptor(options, key);
    if (typeof key !== 'string' || !['probeKeyword', 'timeoutMs', 'preset', 'signal', 'fromProfile', 'ready', 'onWaiting'].includes(key) || !d?.enumerable || !('value' in d)) throw new AppError('invalid_argument', 'Instagram 登录不接受额外字段或材料');
    input[key] = d.value;
  }
  validateKeywordInput(input.probeKeyword);
  if (input.preset !== undefined && !['fast', 'balanced', 'patient'].includes(input.preset as string)) throw new AppError('invalid_argument', 'Instagram 登录预设无效');
  const ms = input.timeoutMs ?? (input.preset === undefined ? 180000 : presets.timeoutMs[input.preset as keyof typeof presets.timeoutMs]);
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0 || ms > 180000) throw new AppError('invalid_argument', 'Instagram 登录与人工等待共用不超过180秒预算');
  if (input.signal !== undefined && !(input.signal instanceof AbortSignal)) throw new AppError('invalid_argument', 'Instagram 登录取消信号无效');
  if (input.fromProfile !== undefined && typeof input.fromProfile !== 'boolean') throw new AppError('invalid_argument', 'Instagram 登录来源选择无效');
  if (input.fromProfile === true) {
    if (input.onWaiting !== undefined || input.ready !== undefined) throw new AppError('invalid_argument', '专用profile导入不接受人工完成信号');
  } else if (input.ready !== true || typeof input.onWaiting !== 'function') throw new AppError('invalid_argument', '人工登录需先就绪并提供完成信号');
  const signal = input.signal as AbortSignal | undefined;
  const deadline = new Deadline(ms);
  const check = () => { if (signal?.aborted) throw new AppError('timeout', 'Instagram 登录已取消'); deadline.remaining(); };
  check();
  const source = input.fromProfile === true
    ? createInstagramReauthorizationMaterialSourceDriver()
    : createInstagramOfficialManualLoginExperimentDriver(issueInstagramOfficialManualAuthExperimentGrant('operator-approved-official-manual-auth-experiment'));
  const composer = createInstagramManagedComposer({ source, open: createInstagramLeasedOpener({ cleanupMs: 2000 }), cleanupMs: 5000 });
  const intent = { purpose: 'identity-only' as const, keyword: input.probeKeyword as string };
  await source.withLease(async lease => {
    check();
    const tx = composer.beginReauthorization(lease, deadline, intent, signal);
    try {
      const candidate = await tx.openSource();
      if (isControlledLoginSource(candidate)) (input.onWaiting as (complete: () => void) => void)(() => candidate.manualComplete());
      const handle = await tx.sealSource(lease, candidate, intent);
      await tx.commit(lease, handle, intent);
    } finally { await tx.finish(); }
    check();
    await recordAccountObservation(browserProfileDir('instagram'), { loggedIn: true, checkedAt: new Date().toISOString() });
    check();
  }, deadline);
  check();
}
