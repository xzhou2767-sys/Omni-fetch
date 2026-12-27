import { AppError } from '../../core/errors.js';
import { redditActiveHtml, redditHtmlAttributes } from './html.js';

/**
 * Reddit access observations from 2026-11-06 13:24-13:27 (+08:00), installed Windows
 * Chrome 156 (headless, system proxy), via the REA browser-scenario provider because this
 * historical capture session's sandbox forbade browser processes (not the current runtime):
 *
 *  - https://www.reddit.com/ , /r/popular/ , /search/?q=weather , /r/popular.json?limit=3
 *    and old.reddit.com/r/popular/ all ended on HTTP 200 with the visible body
 *    "You've been blocked by network security. If you think you've been blocked by
 *    mistake, file a ticket below and we'll look into it. File a ticket".
 *  - The document request first received a redirect to the same path carrying
 *    ?solution=…&js_challenge=1&jsc_token=…&jsc_orig_r= before that block page rendered.
 *  - No post, comment, subreddit or JSON payload was acquired, so no content mapping may
 *    be inferred from this observation.
 *
 * These are fixed operational classifications of what was actually observed. They are not
 * claims about Reddit's status in general, and they never include the page text or URL.
 */

/** Exact visible sentence fragment observed in the blocked page body. */
export const REDDIT_BLOCK_SENTENCE = "You've been blocked by network security";

const ENTITIES: ReadonlyArray<[RegExp, string]> = [
  [/&#0*39;|&apos;|&#x0*27;/gi, "'"],
  [/&quot;|&#0*34;/gi, '"'],
  [/&amp;/gi, '&'],
  [/&lt;/gi, '<'],
  [/&gt;/gi, '>'],
  [/&#160;|&nbsp;/gi, ' '],
];

/** Normalizes markup/escaping only; it never rewrites the sentence itself. */
export function normalizeRedditBody(value: string): string {
  if (typeof value !== 'string') return '';
  let text = value.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]*>/g, ' ');
  for (const [pattern, replacement] of ENTITIES) text = text.replace(pattern, replacement);
  return text
    .replace(/[\u2018\u2019\u02bc\u2032]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/** Root document identity, never an entry's quoted HTML or a substring. The
 * platform parser remains responsible for full entry/field validation. */
export function isRedditAtomDocument(value: string): boolean {
 return /^\s*(?:\uFEFF)?(?:<\?xml\b[^?]*\?>\s*)?<feed\b[^>]*>(?:[\s\S]*)<\/feed>\s*$/i.test(value) || /^\s*(?:\uFEFF)?(?:<\?xml\b[^?]*\?>\s*)?<feed\b[^>]*\/\s*>\s*$/i.test(value);
}
/** A known short security document shell, not ordinary quoted user content. */
export function isRedditBlockedDocument(value: string): boolean {
 if(isRedditAtomDocument(value)||/^\s*(?:<\?xml\b[^?]*\?>\s*)?<feed\b/i.test(value)||/<(?:shreddit-post|shreddit-comment|article)\b/i.test(value))return false;
 const body=/<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(value)?.[1]??value;
 const normalized=normalizeRedditBody(body);
 return normalized.length<=2000&&normalized.startsWith(REDDIT_BLOCK_SENTENCE.toLowerCase());
}
/** Phrase detector only; a business/document verdict must use document identity. */
export function isRedditBlockedBody(value: string): boolean {
  return normalizeRedditBody(value).includes(REDDIT_BLOCK_SENTENCE.toLowerCase());
}

/** True when the URL still carries Reddit's observed JS-challenge marker (js_challenge=1). */
export function isRedditChallengeUrl(value: string): boolean {
  let url: URL;
  try { url = new URL(value); } catch { return false; }
  if (url.protocol !== 'https:' || (url.hostname !== 'www.reddit.com' && url.hostname !== 'reddit.com')) return false;
  return url.searchParams.get('js_challenge') === '1';
}

/** Exact document title observed on 2026-11-07 in an isolated normal system
 * Chrome 157 headed public UI, with reCAPTCHA bootstrap requested by the page. */
export function isRedditHumanChallengeTitle(value: string): boolean {
  return typeof value === 'string' && value.trim().replace(/\s+/g, ' ').toLowerCase() === 'reddit - prove your humanity';
}
/** Only a document title, never quoted post/feed text, can supply this signal. */
export function isRedditHumanChallengePage(body: string, title?: string): boolean {
  if (title !== undefined) return isRedditHumanChallengeTitle(title);
  if (!/^\s*(?:<!doctype\s+html[^>]*>\s*)?<html\b/i.test(body)) return false;
  const raw = /<title\b[^>]*>([^<]*)<\/title>/i.exec(body)?.[1];
  return raw !== undefined && isRedditHumanChallengeTitle(raw);
}

/** Observed 2026-11-14 before any JavaScript ran: the initial URL/title can be
 * ordinary while the active document is a challenge form. Match its complete
 * same-target hidden-input shape, never a quoted template or token substring. */
export function isRedditJavaScriptChallengePage(url: string, body: string): boolean {
  if (!/^\s*(?:<!doctype\s+html[^>]*>\s*)?<html\b/i.test(body) || !/<\/html>\s*$/i.test(body)) return false;
  try {
    const target = new URL(url);
    if (target.protocol !== 'https:' || !['www.reddit.com', 'reddit.com'].includes(target.hostname) || target.port || target.username || target.password) return false;
    const active = redditActiveHtml(body);
    if (/<(?:shreddit-post|shreddit-comment|article)\b/i.test(active)) return false;
    const tagPattern = /<[A-Za-z][A-Za-z0-9-]*(?=[\s/>])(?:"[^"]*"|'[^']*'|[^'"<>])*>/g;
    const tags = [...active.matchAll(tagPattern)];
    const forms = tags.filter(m => /^<form(?=[\s/>])/i.test(m[0]));
    const closes = [...active.matchAll(/<\/form\s*>/gi)];
    if (forms.length !== 1 || closes.length !== 1) return false;
    const form = forms[0]!;
    const close = closes[0]!;
    // A literal form in SVG/MathML is not an HTML form. Do not infer integration
    // points that were not present in the observed challenge document.
    const foreign: string[] = [];
    for (const m of active.slice(0, form.index!).matchAll(/<\/?(svg|math)(?=[\s/>])(?:"[^"]*"|'[^']*'|[^'"<>])*>/gi)) {
      const name = m[1]!.toLowerCase();
      if (m[0].startsWith('</')) { if (foreign.pop() !== name) return false; }
      else if (!m[0].endsWith('/>')) foreign.push(name);
    }
    if (foreign.length) return false;
    const start = form.index! + form[0].length;
    if (close.index! < start) return false;
    if (/<(?:svg|math)(?=[\s/>])/i.test(active.slice(start, close.index!))) return false;
    const attrs = redditHtmlAttributes(form[0]);
    if (attrs.method?.toLowerCase() !== 'get' || !attrs.action) return false;
    const action = new URL(attrs.action, target);
    if (action.origin !== target.origin || action.pathname !== target.pathname || action.username || action.password || action.hash || action.search) return false;
    const inputs = tags.filter(m => /^<input(?=[\s/>])/i.test(m[0]));
    if (inputs.length !== 4 || inputs.some(m => m.index! < start || m.index! >= close.index!)) return false;
    const fields = new Map<string, Record<string, string>>();
    for (const input of inputs) {
      const field = redditHtmlAttributes(input[0]);
      if (field.type?.toLowerCase() !== 'hidden' || !field.name || fields.has(field.name)) return false;
      fields.set(field.name, field);
    }
    return fields.has('solution') && fields.has('jsc_orig_r')
      && fields.get('js_challenge')?.value === '1' && Boolean(fields.get('jsc_token')?.value);
  } catch { return false; }
}

/** Fixed classification; never retried automatically and never bypassed. */
export function redditBlockedError(): AppError {
  return new AppError('risk_control', 'Reddit 当前页面返回网络安全封禁，未取得该目标业务；不会自动绕过、换号或重试', {
    hint: '这是当前页面的实证，不代表所有入口或身份不可用；公开RSS另有证据。只接受agent可自主重复的正常公开方法，不要求人工条件，见本功能validation',
  });
}

/** The challenge page was reached but no content verdict is available; do not guess. */
export function redditChallengeError(): AppError {
  return new AppError('risk_control', 'Reddit 当前页面停留在挑战或人工验证，未取得业务原料；不会自动填答或重试', {
    hint: '保持当前身份和出口并停止该路径；不自动解挑战、换host或要求用户窗口，只另行验证agent可自主调用的公开RSS方法',
  });
}

/**
 * Classifies one observed page. `ok` means only that neither known marker was present —
 * it is never a statement that the expected content was acquired.
 */
export function classifyRedditPage(url: string, body: string): 'blocked' | 'challenge' | 'ok' {
  if (isRedditAtomDocument(body)) return 'ok';
  if (isRedditBlockedDocument(body)) return 'blocked';
  if (isRedditChallengeUrl(url) || isRedditHumanChallengePage(body) || isRedditJavaScriptChallengePage(url, body)) return 'challenge';
  return 'ok';
}

/** Throws the fixed classification for a blocked/challenge page; silently allows 'ok'. */
export function assertRedditPageUsable(url: string, body: string): void {
  const verdict = classifyRedditPage(url, body);
  if (verdict === 'blocked') throw redditBlockedError();
  if (verdict === 'challenge') throw redditChallengeError();
}
