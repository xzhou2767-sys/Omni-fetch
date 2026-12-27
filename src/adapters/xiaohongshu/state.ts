/**
 * F07A Xiaohongshu/Rednote page-state extraction.
 *
 * Scope and evidence: this module only reads the literal `window.__INITIAL_STATE__`
 * assignment from an HTML document that the caller already acquired (2026-11-05
 * anonymous observation, 373054-byte page, 31890-byte literal). It never executes
 * page code, never navigates, never interprets a platform endpoint, and does not
 * claim that any acquisition path is currently authorised.
 *
 * The observed literal is not strict JSON: it contains bare `undefined` values and a
 * `new Set([...])` expression. Both are projected without evaluating JavaScript.
 */
export interface PageStateDiagnostics {
  /** Bare `undefined` tokens replaced with JSON null. */
  undefinedFields: number;
  /** `new Set(...)` / `new Map(...)` literals projected to their argument array. */
  collectionLiterals: number;
  /** Bytes scanned from the assignment up to the end of the literal. */
  literalBytes: number;
}
export type PageStateResult =
  | { kind: 'found'; value: unknown; diagnostics: PageStateDiagnostics }
  | { kind: 'missing'; reason: 'assignment_not_found' | 'unterminated_literal' | 'unsupported_construct'; detail?: string }
  | { kind: 'invalid'; reason: 'not_json_after_normalization'; detail?: string };

const MARKER = 'window.__INITIAL_STATE__';
const MAX_SCAN = 16 * 1024 * 1024;

function isIdentifierChar(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9_$]/.test(ch);
}

/** Find the end of a JS literal that starts at `start` (which must be `{` or `[`). */
function literalEnd(text: string, start: number): number {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < text.length; index++) {
    const ch = text[index]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') { inString = true; continue; }
    if (ch === '{' || ch === '[') depth++;
    else if (ch === '}' || ch === ']') {
      depth--;
      if (depth === 0) return index + 1;
      if (depth < 0) return -1;
    }
  }
  return -1;
}

/** Replace the expression starting at `start` (`new Set(` / `new Map(`) with its argument text. */
function collectionArgument(text: string, start: number, prefixLength: number): { end: number; inner: string } | undefined {
  const open = start + prefixLength - 1;
  if (text[open] !== '(') return undefined;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = open; index < text.length; index++) {
    const ch = text[index]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') { inString = true; continue; }
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') {
      depth--;
      if (depth === 0) return { end: index + 1, inner: text.slice(open + 1, index) };
    }
  }
  return undefined;
}

export type NormalizeResult =
  | { kind: 'ok'; text: string; diagnostics: PageStateDiagnostics }
  | { kind: 'unsupported'; detail: string }
  | { kind: 'unterminated' };

/** Project the observed JS literal subset onto JSON without evaluating it. */
export function normalizeStateLiteral(literal: string): NormalizeResult {
  if (literal.length > MAX_SCAN) return { kind: 'unsupported', detail: 'literal_too_large' };
  let undefinedFields = 0;
  let collectionLiterals = 0;
  let out = '';
  let index = 0;
  let inString = false;
  let escaped = false;
  while (index < literal.length) {
    const ch = literal[index]!;
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      index++;
      continue;
    }
    if (ch === '"') { inString = true; out += ch; index++; continue; }
    if (literal.startsWith('new Set(', index) || literal.startsWith('new Map(', index)) {
      const handled = collectionArgument(literal, index, 'new Set('.length);
      if (!handled) return { kind: 'unterminated' };
      out += handled.inner;
      collectionLiterals++;
      index = handled.end;
      continue;
    }
    if (literal.startsWith('undefined', index) && !isIdentifierChar(literal[index - 1]) && !isIdentifierChar(literal[index + 9])) {
      out += 'null';
      undefinedFields++;
      index += 9;
      continue;
    }
    if (literal.startsWith('new ', index)) return { kind: 'unsupported', detail: 'unsupported_constructor' };
    out += ch;
    index++;
  }
  return { kind: 'ok', text: out, diagnostics: { undefinedFields, collectionLiterals, literalBytes: literal.length } };
}

/** Read `window.__INITIAL_STATE__` from an acquired HTML document. Never executes the page. */
export function extractPageState(html: string): PageStateResult {
  if (typeof html !== 'string' || html.length === 0) return { kind: 'missing', reason: 'assignment_not_found' };
  const marker = html.indexOf(MARKER);
  if (marker < 0) return { kind: 'missing', reason: 'assignment_not_found' };
  const equals = html.indexOf('=', marker + MARKER.length);
  if (equals < 0) return { kind: 'missing', reason: 'assignment_not_found' };
  let start = equals + 1;
  while (start < html.length && /\s/.test(html[start]!)) start++;
  const first = html[start];
  if (first !== '{' && first !== '[') return { kind: 'missing', reason: 'assignment_not_found' };
  const end = literalEnd(html, start);
  if (end < 0) return { kind: 'missing', reason: 'unterminated_literal' };
  const literal = html.slice(start, end);
  const normalized = normalizeStateLiteral(literal);
  if (normalized.kind === 'unsupported') return { kind: 'missing', reason: 'unsupported_construct', detail: normalized.detail };
  if (normalized.kind === 'unterminated') return { kind: 'missing', reason: 'unterminated_literal' };
  let value: unknown;
  try { value = JSON.parse(normalized.text); }
  catch { return { kind: 'invalid', reason: 'not_json_after_normalization' }; }
  return { kind: 'found', value, diagnostics: normalized.diagnostics };
}
