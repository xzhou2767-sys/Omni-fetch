import type { CommentRef, CommentV2, ContentRef, ContentV2 } from '../../core/contract-v2.js';
import type { RedditFeedEntry, RedditFeedPage } from './feed.js';
import { redditPostFromEntry } from './feed.js';

/** Native parent evidence in a comment entry; never inferred from display order. */
export interface RedditCommentRelation {
  id: string;
  parentId?: string;
  rootReply: boolean;
  observed: boolean;
}

export interface RedditCommentScope {
  parent?: CommentRef;
}

export interface RedditCommentMapping {
  post?: ContentV2;
  parent?: CommentV2;
  comments: CommentV2[];
  context: Array<{ index: number; id?: string; kind: 'post' | 'comment' | 'other'; role: 'post' | 'parent' | 'root' | 'reply' | 'unknown'; parentId?: string }>;
  limitations: string[];
}

const COMMENT_ID = /^t1_[0-9a-z]{1,13}$/;

function parentFromHref(href: string, rootId: string): string {
  let url: URL;
  try { url = new URL(href, 'https://www.reddit.com'); } catch { throw new Error('invalid native in-reply-to href'); }
  if (url.protocol !== 'https:' || !['www.reddit.com', 'reddit.com'].includes(url.hostname) || url.username || url.password || url.port || url.search || url.hash) throw new Error('native in-reply-to href is outside the public Reddit scope');
  const comment = /^\/(?:r\/[A-Za-z0-9][A-Za-z0-9_]{1,20}\/)?comments\/([0-9a-z]{1,13})(?:\/[A-Za-z0-9_-]+)?\/([0-9a-z]{1,13})\/?$/.exec(url.pathname);
  if (comment) {
    if ('t3_' + comment[1] !== rootId) throw new Error('native in-reply-to href belongs to another post');
    return 't1_' + comment[2];
  }
  const post = /^\/(?:r\/[A-Za-z0-9][A-Za-z0-9_]{1,20}\/)?comments\/([0-9a-z]{1,13})(?:\/[A-Za-z0-9_-]+)?\/?$/.exec(url.pathname);
  if (post) {
    if ('t3_' + post[1] !== rootId) throw new Error('native in-reply-to href belongs to another post');
    return 't3_' + post[1];
  }
  throw new Error('native in-reply-to href has no usable parent identity');
}

function commentRelation(entry: RedditFeedEntry, rootId: string): RedditCommentRelation {
  const ref = entry.inReplyTo?.ref;
  const href = entry.inReplyTo?.href;
  if (!entry.inReplyTo) return { id: entry.id ?? '', observed: false, rootReply: false };
  if (ref !== undefined && ref !== rootId && !COMMENT_ID.test(ref)) throw new Error('native in-reply-to ref has an invalid parent kind');
  const hrefParent = href !== undefined ? parentFromHref(href, rootId) : undefined;
  if (ref !== undefined && hrefParent !== undefined && ref !== hrefParent) throw new Error('native in-reply-to ref and href contradict each other');
  const parentId = ref ?? hrefParent;
  if (!parentId) throw new Error('native in-reply-to has no parent identity');
  if (parentId === rootId) return { id: entry.id ?? '', observed: true, rootReply: true };
  return { id: entry.id ?? '', observed: true, rootReply: false, parentId };
}

function commentFromEntry(entry: RedditFeedEntry, ref: CommentRef): CommentV2 {
  return {
    ref,
    ...(entry.bodyText ? { text: entry.bodyText } : {}),
    ...(entry.author ? { author: entry.author } : {}),
    ...(entry.published ?? entry.updated ? { publishedAt: entry.published ?? entry.updated } : {}),
    raw: entry,
  };
}

/** Maps only the verified depth=1 root and depth=2 specified-parent feed scopes. */
export function mapRedditComments(page: RedditFeedPage, root: ContentRef, scope: RedditCommentScope = {}): RedditCommentMapping {
  const limitations: string[] = [];
  const rootId = root.id;
  const postEntry = page.raw.feed.entries.find(entry => entry.id === rootId);
  if (!postEntry) throw new Error('target post missing from feed');
  const post = redditPostFromEntry(postEntry);
  const parent = scope.parent;
  const parentEntries = parent ? page.raw.feed.entries.filter(entry => entry.id === parent.id) : [];
  if (parent && parentEntries.length !== 1) throw new Error('target parent missing or duplicated in depth=2 feed');
  let outputParent = parent ? { platform: 'reddit', id: parent.id, content: root } as CommentRef : undefined;
  if (parent && outputParent) {
    const targetRelation = commentRelation(parentEntries[0]!, rootId);
    if (targetRelation.observed) {
      if (parent.parent?.id && parent.parent.id !== targetRelation.parentId) throw new Error('caller parent chain contradicts native parent evidence');
      if (targetRelation.parentId && targetRelation.parentId !== rootId) outputParent = { ...outputParent, parent: { platform: 'reddit', id: targetRelation.parentId, content: root } };
    }
  }
  const comments: CommentV2[] = [];
  const context: RedditCommentMapping['context'] = [];
  let parentComment: CommentV2 | undefined;

  page.raw.feed.entries.forEach((entry, index) => {
    const id = entry.id;
    const kind = id?.startsWith('t1_') ? 'comment' : id?.startsWith('t3_') ? 'post' : 'other';
    if (kind === 'post') {
      context.push({ index, id: id!, kind: 'post', role: 'post' });
      return;
    }
    if (kind !== 'comment' || !id || !COMMENT_ID.test(id)) {
      context.push({ index, ...(id ? { id } : {}), kind: 'other', role: 'unknown' });
      return;
    }
    if (parent && id === parent.id && outputParent) {
      parentComment = commentFromEntry(entry, outputParent);
      context.push({ index, id, kind: 'comment', role: 'parent', ...(outputParent.parent?.id ? { parentId: outputParent.parent.id } : {}) });
      return;
    }

    const relation = commentRelation(entry, rootId);
    if (relation.observed) {
      if (parent && relation.parentId !== parent.id) throw new Error('native comment parent contradicts the requested depth=2 parent');
      if (!parent && !relation.rootReply) throw new Error('native comment parent contradicts the requested depth=1 root scope');
    }
    const ref: CommentRef = {
      platform: 'reddit',
      id,
      content: root,
      ...(parent && outputParent ? { parent: outputParent } : relation.parentId && relation.parentId !== rootId ? { parent: { platform: 'reddit', id: relation.parentId, content: root } } : {}),
    };
    context.push({ index, id, kind: 'comment', role: parent ? 'reply' : 'root', ...(parent ? { parentId: parent.id } : relation.parentId && relation.parentId !== rootId ? { parentId: relation.parentId } : {}) });
    comments.push(commentFromEntry(entry, ref));
  });

  if (parent) {
    limitations.push('指定父 permalink 的 depth=2 Atom 范围只交付直接回复；目标父保留在 raw.parent/context，不计作自己的回复；更深子树、折叠和待展开分支不在本批');
    if (parent.parent && !outputParent?.parent) limitations.push('调用方提供的目标父祖先链未获本批原生字段验证，未作为平台关系输出');
  } else {
    limitations.push('根评论由公开 Atom feed 的 depth=1 范围投影；回复子树、折叠和待展开分支不在本批');
  }
  limitations.push('关系来自已验证的原生 depth 范围；条目本身没有 in-reply-to 字段，不能把该投影扩张为任意深度或原生 after 续取');
  if (!comments.length) limitations.push('本次 feed 没有可交付评论；空批次不等于隐藏、删除或零回复');
  return { post, ...(parentComment ? { parent: parentComment } : {}), comments, context, limitations };
}
