import { AppError } from '../../core/errors.js';

/** Fixed internal categories only. Never forward an SDK/platform message, hint,
 * response body, URL, query, cursor, account identifier or material into diagnostics. */
export type InstagramSearchStage =
  | 'binding' | 'fresh-open' | 'restore' | 'pre-capture' | 'native-read' | 'post-capture' | 'cleanup'
  | 'response-json' | 'response-graphql' | 'response-connection' | 'response-mapping' | 'identity-unproven';
const stages = new WeakMap<AppError, InstagramSearchStage>();
export function keywordFailureStage(error: unknown): InstagramSearchStage | undefined { return error instanceof AppError ? stages.get(error) : undefined; }

export function keywordParseFailed(stage: InstagramSearchStage, message: string): AppError {
  const error = new AppError('parse_failed', message);
  stages.set(error, stage);
  return error;
}
export function markKeywordMappingFailure(error: unknown): unknown {
  if (error instanceof AppError && error.code === 'parse_failed' && !stages.has(error)) stages.set(error, 'response-mapping');
  return error;
}
export function managedSearchFailure(error: unknown, phase: InstagramSearchStage): AppError {
  const code = error instanceof AppError ? error.code : 'internal';
  const stage = error instanceof AppError ? stages.get(error) ?? phase : phase;
  const retryAfterMs = error instanceof AppError && code === 'rate_limited' && typeof error.retryAfterMs === 'number' && Number.isFinite(error.retryAfterMs) && error.retryAfterMs >= 0 ? error.retryAfterMs : undefined;
  return new AppError(code, 'Instagram 受管搜索未安全完成', {
    hint: 'instagram.search.stage=' + stage + '；仅为失败阶段，不证明登录失效或无结果；未自动重试。',
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
  });
}
