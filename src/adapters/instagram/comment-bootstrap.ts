import type { Page } from 'playwright';
import type { Deadline } from '../../core/deadline.js';
import { AppError } from '../../core/errors.js';

/** Public client chunk observed on a normal post root batch, 2026-11-14.
 * No transport, headers, authentication or query locator is saved here. Both
 * operation definitions are still checked separately before each dispatch. */
export const instagramCommentBootstrap = Object.freeze({
  url: 'https://static.cdninstagram.com/rsrc.php/v4iMF54/y3/l/en_US-j/0JWox0DvLLVVDrgbsOCGPL82xDfNDPCFBDYYh6DBeImGQP47JeXj0fKzMRfLGLsagT3HYEONJp6v4XtitdZbZZ6QDqlByl-TvnIP1t-otmoGG88Zmfha742_Ut5mEbak55HH6LnM27Hz_5G.js',
  integrity: 'sha256-W7LODZUSxmlMAbanVetVpM0HccxMz+IeSMQeJdpcwtQ=',
  sha256: '5bb2ce0d9512c6694c01b6a755eb55a4cd0771cc4ccfe21e48c41e25da5cc2d4',
});

/** Load only this already-observed public script on the identity-only keyword
 * document. Browser SRI verifies bytes before executing; no post navigation. */
export async function loadInstagramCommentModules(page: Page, deadline: Deadline): Promise<void> {
  deadline.remaining();
  const result = await page.evaluate(({ url, integrity, ms }) => new Promise<'load' | 'error' | 'timeout'>(resolve => {
    const script = document.createElement('script');
    script.src = url; script.integrity = integrity; script.crossOrigin = 'anonymous';
    const finish = (state: 'load' | 'error' | 'timeout') => { clearTimeout(timer); script.onload = null; script.onerror = null; if (state !== 'load') script.remove(); resolve(state); };
    const timer = setTimeout(() => finish('timeout'), ms);
    script.onload = () => finish('load'); script.onerror = () => finish('error');
    document.head.appendChild(script);
  }), { ...instagramCommentBootstrap, ms: Math.min(20000, deadline.remaining()) });
  deadline.remaining();
  if (result !== 'load') throw new AppError('unsupported', 'Instagram 已观察的公有评论模块加载或完整性核验失败，未读取评论批次', { hint: 'instagram.comment-readiness.stage=static-resource; instagram.comment-readiness.detail=' + result });
}
