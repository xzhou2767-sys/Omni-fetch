import type { CommentRef, ContentRef } from '../../core/contract-v2.js';
import { AppError } from '../../core/errors.js';

/**
 * Zhihu content kinds. F03 identity is platform + native id; Zhihu reuses the
 * numeric id space across kinds, so the public id is type-qualified:
 * "question/19550225", "answer/19550226", "article/19921875".
 *
 * PROVISIONAL (2026-11-06): the id/id-prefix convention and the accepted URL
 * shapes below are input conventions, not yet verified against a real page.
 * No endpoint, selector, field mapping or pagination rule is asserted here.
 */
export type ZhihuKind = 'question' | 'answer' | 'article';

export interface ZhihuRef {
  /** Canonical content reference; the only identity used by cursor scopes. */
  ref: ContentRef;
  kind: ZhihuKind;
  /** Native numeric id as a string, exactly as observed in the input. */
  nativeId: string;
  /** Present when an answer URL also carries its owning question id. */
  questionId?: string;
  /** Original URL for URL inputs; absent for typed-id inputs. */
  sourceUrl?: string;
}

const NATIVE_ID = /^[1-9][0-9]{0,19}$/;
const TYPED_ID = /^(question|answer|article)\/([1-9][0-9]{0,19})$/;
const PATH_QUESTION = /^\/question\/([0-9]{1,20})\/?$/;
const PATH_ANSWER = /^\/question\/([0-9]{1,20})\/answer\/([0-9]{1,20})\/?$/;
const PATH_ARTICLE = /^\/p\/([0-9]{1,20})\/?$/;

const invalid = (message: string, hint?: string): never => {
  throw new AppError('invalid_argument', message, hint ? { hint } : {});
};

/** A bare numeric id is ambiguous across kinds and is deliberately rejected. */
export function parseZhihuInput(input: { platform?: string; id: string }): ZhihuRef {
  if (!input || typeof input.id !== 'string') invalid('需要知乎内容 ID 或知乎内容 URL');
  if (input.platform !== undefined && input.platform !== 'zhihu') invalid('知乎内容引用必须使用 platform: zhihu');
  const raw = input.id.trim();
  if (!raw) invalid('知乎内容 ID 不能为空');
  const typed = TYPED_ID.exec(raw);
  if (typed) {
    return { ref: { platform: 'zhihu', id: `${typed[1]}/${typed[2]}` }, kind: typed[1] as ZhihuKind, nativeId: typed[2]! };
  }
  if (NATIVE_ID.test(raw)) {
    invalid('知乎内容 ID 需要带类型或使用内容 URL：问题用 question/<id>、回答用 answer/<id>、文章用 article/<id>', '不同类型可能复用同一数值 ID，裸数字无法确定类型');
  }
  let url: URL;
  try { url = new URL(raw); } catch { return invalid('知乎内容 ID 需要带类型（question/…、answer/…、article/…）或使用知乎内容 URL'); }
  if (url.protocol !== 'https:') invalid('知乎内容 URL 必须使用 https');
  if (url.username || url.password || url.hash) invalid('知乎内容 URL 不能包含账号信息或片段');
  if (url.origin === 'https://www.zhihu.com') {
    const answer = PATH_ANSWER.exec(url.pathname);
    if (answer) {
      if (!NATIVE_ID.test(answer[1]!) || !NATIVE_ID.test(answer[2]!)) invalid('知乎回答 URL 中的问题或回答 ID 无效');
      return { ref: { platform: 'zhihu', id: `answer/${answer[2]}` }, kind: 'answer', nativeId: answer[2]!, questionId: answer[1]!, sourceUrl: url.href };
    }
    const question = PATH_QUESTION.exec(url.pathname);
    if (question) {
      if (!NATIVE_ID.test(question[1]!)) invalid('知乎问题 URL 中的问题 ID 无效');
      return { ref: { platform: 'zhihu', id: `question/${question[1]}` }, kind: 'question', nativeId: question[1]!, sourceUrl: url.href };
    }
    return invalid('不是已声明的知乎问题/回答 URL 形式');
  }
  if (url.origin === 'https://zhuanlan.zhihu.com') {
    const article = PATH_ARTICLE.exec(url.pathname);
    if (!article) return invalid('不是已声明的知乎专栏文章 URL 形式');
    if (!NATIVE_ID.test(article[1]!)) invalid('知乎文章 URL 中的文章 ID 无效');
    return { ref: { platform: 'zhihu', id: `article/${article[1]}` }, kind: 'article', nativeId: article[1]!, sourceUrl: url.href };
  }
  return invalid('知乎内容 URL 必须来自 www.zhihu.com 或 zhuanlan.zhihu.com');
}

/**
 * Canonical page URL for kinds whose URL does not depend on additional context.
 * An answer reference alone cannot build a URL: Zhihu answer URLs embed the
 * owning question id, which is not part of the content reference.
 */
export function zhihuUrl(target: ZhihuRef): string | undefined {
  if (target.kind === 'question') return `https://www.zhihu.com/question/${target.nativeId}`;
  if (target.kind === 'article') return `https://zhuanlan.zhihu.com/p/${target.nativeId}`;
  return target.questionId ? `https://www.zhihu.com/question/${target.questionId}/answer/${target.nativeId}` : undefined;
}

/** Structural parent validation only; ownership is proven later from native evidence. */
export function normalizeZhihuParent(input: CommentRef, root: ZhihuRef): CommentRef {
  const seen = new Set<string>();
  let current: CommentRef | undefined = input;
  let depth = 0;
  while (current) {
    if (depth >= 16) invalid('知乎父评论链超过 16 层');
    if (!current || current.platform !== 'zhihu') invalid('知乎父评论引用必须使用 platform: zhihu');
    if (typeof current.id !== 'string' || current.id !== current.id.trim() || !NATIVE_ID.test(current.id)) invalid('知乎父评论 ID 必须为原生数字字符串');
    if (!current.content || current.content.platform !== root.ref.platform || current.content.id !== root.ref.id) invalid('父评论与所属内容不一致');
    if (seen.has(current.id)) invalid('知乎父评论链包含重复或循环节点');
    seen.add(current.id);
    current = current.parent;
    depth += 1;
  }
  return input;
}
