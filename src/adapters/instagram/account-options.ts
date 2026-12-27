import type { AccountProbeOptions } from '../runtime.js';
import { AppError } from '../../core/errors.js';
import { presets } from '../../core/config.js';
import { validateKeywordInput } from './keyword.js';

/** Input only: no root, material, browser or keyword default. */
export function instagramAccountProbeOptions(value: AccountProbeOptions = {}, fallbackKeyword?: string) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new AppError('invalid_argument', 'Instagram 账户探测参数无效');
  const input: Record<string, unknown> = {};
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (typeof key !== 'string' || !['probeKeyword', 'preset', 'timeoutMs', 'signal'].includes(key) || !descriptor?.enumerable || !('value' in descriptor)) throw new AppError('invalid_argument', 'Instagram 账户探测只接受关键词与调用预算');
    input[key] = descriptor.value;
  }
  const keyword = input.probeKeyword ?? fallbackKeyword;
  validateKeywordInput(keyword);
  if (input.preset !== undefined && !['fast', 'balanced', 'patient'].includes(input.preset as string)) throw new AppError('invalid_argument', 'Instagram 账户探测预设无效');
  const timeoutMs = input.timeoutMs ?? presets.timeoutMs[(input.preset ?? 'balanced') as keyof typeof presets.timeoutMs];
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > 60_000) throw new AppError('invalid_argument', 'Instagram 主动探测预算必须为不超过60秒的有限正数');
  if (input.signal !== undefined && !(input.signal instanceof AbortSignal)) throw new AppError('invalid_argument', 'Instagram 账户探测取消信号无效');
  return { keyword: keyword as string, timeoutMs, signal: input.signal as AbortSignal | undefined };
}
