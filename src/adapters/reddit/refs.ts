import { AppError } from '../../core/errors.js';
import type { CommentRef, ContentRef } from '../../core/contract-v2.js';

/**
 * Reddit native identity helpers.
 *
 * The object-kind prefixes below are Reddit's documented fullname form (thing type +
 * base36 id). They are implemented here because F07E R3 requires post, comment and
 * subreddit identities to be distinguishable. Real 2026-11-06 public Atom feeds
 * contain t3 posts, t1 comments and t5 search positions; the ordinary HTML route
 * was blocked (see docs/f07e-reddit-method.md). Comment parent relationships are
 * not established by these identity helpers.
 */
export type RedditObjectKind = 'post' | 'comment' | 'subreddit';

export interface RedditIdentity {
  kind: RedditObjectKind;
  /** Canonical fullname, e.g. t3_abc123. */
  fullname: string;
  /** Base36 short id without the kind prefix. */
  id36: string;
}

/** Documented thing prefixes. Anything else is rejected instead of guessed. */
const THING_KINDS: Readonly<Record<string, RedditObjectKind>> = Object.freeze({ t1: 'comment', t3: 'post', t5: 'subreddit' });
const ID36 = /^[0-9a-z]{1,13}$/;
const SUBREDDIT_NAME = /^[A-Za-z0-9][A-Za-z0-9_]{1,20}$/;
const MAX_PARENT_DEPTH = 16;

const invalid = (message: string) => new AppError('invalid_argument', message, {
  hint: '使用原生 fullname（帖子 t3_…、评论 t1_…、社区 t5_…）或 https://www.reddit.com/r/<subreddit>/comments/<id>/ 形式；详见 capabilities',
});

function reject(message: string): never { throw invalid(message); }

/** Parses only documented fullnames; a bare base36 id is rejected because its kind would be ambiguous. */
export function parseFullname(value: string): RedditIdentity {
  if (typeof value !== 'string') reject('Reddit 原生标识必须是字符串');
  const match = /^(t[0-9])_([0-9a-z]{1,13})$/.exec(value);
  if (!match) reject('Reddit 原生标识必须是带类型的 fullname');
  const kind = THING_KINDS[match[1]!];
  if (!kind) reject('不支持的 Reddit 对象类型（仅交付帖子 t3、评论 t1、社区 t5）');
  const id36 = match[2]!;
  return { kind, fullname: match[1] + '_' + id36, id36 };
}

/** Detects the object kind without inventing one for unknown prefixes. */
export function fullnameKind(value: string): RedditObjectKind | undefined {
  const match = /^(t[0-9])_/.exec(value);
  return match ? THING_KINDS[match[1]!] : undefined;
}

/**
 * Post references accept a t3 fullname or one of the documented post URL shapes.
 * Short share links (/r/<sub>/s/<token>) and redd.it links are intentionally not parsed:
 * their resolution would need a network request whose behaviour is unverified here.
 */
export function normalizeRedditPostRef(input: ContentRef): ContentRef {
  if (!input || typeof input !== 'object' || input.platform !== 'reddit' || typeof input.id !== 'string' || !input.id.trim()) {
    reject('需要合法 Reddit 内容引用');
  }
  const id = input.id.trim();
  if (id.startsWith('t3_')) {
    const identity = parseFullname(id);
    if (identity.kind !== 'post') reject('Reddit 帖子引用必须是 t3 对象');
    return { platform: 'reddit', id: identity.fullname };
  }
  if (id.startsWith('t1_') || id.startsWith('t5_')) reject('Reddit 帖子引用必须是 t3 对象');
  let url: URL;
  try { url = new URL(id); } catch { reject('Reddit 引用需要 t3 fullname 或帖子 URL'); }
  if (url.username || url.password || url.port || url.search || url.hash) reject('Reddit URL 不接受用户信息、查询串或片段');
  if (url.protocol !== 'https:') reject('Reddit URL 必须使用 https');
  let id36: string | undefined;
  if (url.hostname === 'www.reddit.com' || url.hostname === 'reddit.com') {
    const path = url.pathname.replace(/\/+$/, '');
    const post = /^\/r\/([A-Za-z0-9][A-Za-z0-9_]{1,20})\/comments\/([0-9a-z]{1,13})(?:\/[A-Za-z0-9_-]*)?$/.exec(path);
    const short = /^\/comments\/([0-9a-z]{1,13})$/.exec(path);
    if (post) id36 = post[2]!;
    else if (short) id36 = short[1]!;
  }
  if (!id36) reject('Reddit URL 与平台或支持的帖子路径不匹配');
  if (!ID36.test(id36)) reject('Reddit 帖子 ID 不是 legal base36');
  return { platform: 'reddit', id: 't3_' + id36 };
}

/** Subreddit names are display names (r/name or t5_…); the numeric t5 id needs a lookup we do not perform. */
export function normalizeSubredditName(value: string): string {
  if (typeof value !== 'string') reject('subreddit 必须是字符串');
  let name = value.trim();
  if (name.startsWith('t5_')) reject('订阅社区请使用社区名（如 pics），不接受未解析的 t5 数字标识');
  name = name.replace(/^\/?r\//i, '');
  if (!SUBREDDIT_NAME.test(name)) reject('subreddit 名称不合法');
  return name;
}

/** Parent chains are bounded like F03 consumers expect; each ancestor must belong to the same post. */
export function normalizeRedditParent(input: CommentRef, root: ContentRef, depth = 0): CommentRef {
  if (depth >= MAX_PARENT_DEPTH) reject('Reddit 父评论链超过安全深度');
  if (!input || typeof input !== 'object' || input.platform !== 'reddit') reject('Reddit 父评论引用无效');
  const identity = parseFullname(input.id);
  if (identity.kind !== 'comment') reject('Reddit 父评论引用必须是 t1 对象');
  const contentInput = input.content;
  if (!contentInput || contentInput.platform !== 'reddit' || (contentInput as ContentRef).id !== root.id) {
    reject('父评论与所属帖子不一致');
  }
  const deduped = normalizeRedditPostRef(contentInput);
  if (deduped.id !== root.id) reject('父评论与所属帖子不一致');
  if (identity.fullname === root.id) reject('父评论不能是根帖本身');
  const parent = input.parent === undefined ? undefined : normalizeRedditParent(input.parent, root, depth + 1);
  return {
    platform: 'reddit',
    id: identity.fullname,
    content: { platform: 'reddit', id: root.id },
    ...(parent ? { parent } : {}),
  };
}

/** True only when the two references identify the same post; a t1 comment can never match. */
export function sameRedditPost(left: ContentRef, right: ContentRef): boolean {
  return left.platform === 'reddit' && right.platform === 'reddit' && left.id === right.id && fullnameKind(left.id) === 'post';
}
