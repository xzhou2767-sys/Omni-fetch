/** F03 data contract. Platform native IDs are strings; content type and attachments are independent. */
export type ContentType = 'text' | 'image' | 'article' | 'video' | 'audio' | 'unknown';
export type AttachmentType = 'image' | 'video' | 'audio' | 'file' | 'unknown';
export interface ContentRef { platform: string; id: string }
/** Comments are modeled separately from content; IDs are native strings. */
export interface CommentRef { platform: string; id: string; content: ContentRef; parent?: CommentRef }
export interface CommentV2 {
  ref: CommentRef;
  attachments?: Attachment[];
  text?: string;
  author?: string;
  publishedAt?: string;
  raw?: unknown;
}
export interface CommentsV2 {
  contractVersion: 2;
  operation: 'comments';
  content: ContentRef;
  comments: CommentV2[];
  source: SourceV2;
  hasMore: boolean | null;
  nextCursor?: string | null;
  raw?: unknown;
}
export interface AttachmentRef { content: ContentRef; id: string }
export interface Attachment {
  /** Native attachment identity scoped to its owning content; never a list index. */
  ref?: AttachmentRef;
  type: AttachmentType;
  url?: string;
  mime?: string;
  raw?: unknown;
}
export interface ContentV2 {
  ref: ContentRef;
  type: ContentType;
  url?: string;
  title?: string;
  text?: string;
  author?: string;
  publishedAt?: string;
  coverUrl?: string;
  stats?: import('./types.js').MediaStats;
  video?: { durationSec?: number };
  attachments?: Attachment[];
  /** Observed native references only; referenced bodies need not have been acquired. */
  relations?: { kind: 'reply_to' | 'quote' | 'repost'; target: ContentRef }[];
  raw?: unknown;
}
/** Caller-submitted observations are data, never independently authenticated execution proof. */
export interface CallerPageEvidenceV2 {
  execution: 'caller-local-browser';
  routeSelection: 'caller';
  identityAuthority: 'caller-declared-not-attested';
  pageUrl: string;
  collectedAt: string;
  identity: { kind: 'anonymous' | 'authorized'; id: string; generation: string };
  actions: { kind: 'navigate' | 'click' | 'scroll' | 'wait' | 'read' | 'fill' | 'press'; at: string; target?: string }[];
  representation: 'page_state' | 'html' | 'page_response' | 'dom';
  /** Observed page-owned response URL, not a URL for the server to fetch. */
  responseUrl?: string;
  /** Status of the supplied representation; page_response refers to responseUrl, not a document navigation. */
  httpStatus?: number;
  receivedAt: string;
  inputDigest: string;
}
export interface SourceV2 {
  /** Optional input provenance; does not attest identity, browser execution or contemporaneity. */
  callerEvidence?: CallerPageEvidenceV2;
  method: 'xhr' | 'page_state' | 'dom' | 'unknown';
  pageUrl?: string;
  tab?: string;
  collectedAt?: string;
  /** Data absent from the acquired representation, never inferred from the content. */
  limitations?: string[];
}
/** Non-content positions stay in the sequence instead of being silently removed. */
export type PositionV2 = { kind: 'content'; item: ContentV2 } | { kind: 'other'; raw: unknown };
export interface PageV2 {
  positions: PositionV2[];
  source: SourceV2;
  hasMore: boolean | null;
  nextCursor?: string | null;
  raw?: unknown;
}
export interface SearchV2 extends PageV2 { contractVersion: 2; operation: 'search'; keyword: string }
export interface ListV2 extends PageV2 { contractVersion: 2; operation: 'list'; surface: string }
export interface DetailV2 { contractVersion: 2; operation: 'detail'; item: ContentV2; source: SourceV2; raw?: unknown }
export interface MediaV2 { contractVersion: 2; operation: 'resolve_media'; ref: ContentRef; attachments: Attachment[]; source: SourceV2; raw?: unknown }
export type ErrorCodeV2 = 'invalid_argument' | 'login_required' | 'rate_limited' | 'risk_control' | 'timeout' | 'network_error' | 'not_found' | 'parse_failed' | 'unsupported' | 'cursor_expired' | 'internal';
export interface ErrorV2 { code: ErrorCodeV2; message: string; hint?: string; retryAfterMs?: number }
