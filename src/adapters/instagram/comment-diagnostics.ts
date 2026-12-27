import { AppError } from '../../core/errors.js';
import { keywordFailureStage } from './search-diagnostics.js';

/** Fixed internal categories only. Never forward an SDK/platform message, hint,
 * response body, URL, cursor, parent identifier or material into diagnostics. */
export type InstagramCommentStage =
  | 'binding' | 'fresh-open' | 'restore' | 'pre-capture' | 'native-read' | 'comment-read' | 'post-capture' | 'cleanup';

export function managedCommentFailure(error: unknown, phase: InstagramCommentStage): AppError {
  // A missing page template is a method fact, not a second "unsupported" that
  // could be confused with "managed comments not wired".
  const raw = error instanceof AppError ? error.code : 'internal';
  const code = raw === 'unsupported' ? 'parse_failed' : ['login_required', 'network_error', 'rate_limited', 'risk_control', 'timeout', 'parse_failed', 'invalid_argument'].includes(raw) ? raw : 'internal';
  const retryAfterMs = error instanceof AppError && code === 'rate_limited' && typeof error.retryAfterMs === 'number' && Number.isFinite(error.retryAfterMs) && error.retryAfterMs >= 0 ? error.retryAfterMs : undefined;
  const prerequisite = error instanceof AppError && error.message === '父评论缺少当前身份与同帖根批次的有效归属证据'
    ? '先显式读取同一身份下该帖根评论，再选择已观察根评论的 ref.id；不会自动补读。' : '';
  const readiness = error instanceof AppError && /^(?:instagram[.]comment-readiness[.]stage=[a-z-]+(?:; instagram[.]comment-readiness[.]detail=(?:load|error|timeout))?|instagram[.]comment-definition[.]stage=[a-z-]+)$/.test(error.hint ?? '') ? error.hint : '';
  const responseStage = keywordFailureStage(error);
  return new AppError(code, 'Instagram 受管评论未安全完成', {
    hint: 'instagram.comments.stage=' + phase + '；仅为失败阶段，不证明登录失效、无评论或全部结束；未自动重试。' + prerequisite + (readiness ? ' ' + readiness : '') + (responseStage ? ' instagram.comments.response-stage=' + responseStage : ''),
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
  });
}
