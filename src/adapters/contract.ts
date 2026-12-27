import type { SessionLease } from '../core/session.js';
import type { CallOptions } from '../core/types.js';
import type { ManagedIdentityChoice } from './request-context.js';
import type { ContentRef, CommentRef, SearchV2, ListV2, DetailV2, MediaV2, CommentsV2 } from '../core/contract-v2.js';
import type {ContentIdentity} from '../core/content-identity.js';

/** JSON-serializable native continuation; only its adapter may interpret it. */
export type NativeCursor = null | boolean | number | string | NativeCursor[] | { [key: string]: NativeCursor };
export type AdapterPage<T> = Omit<T, 'nextCursor'> & { nextCursor?: NativeCursor };

/** Native continuations are opaque to the caller and interpreted only by their adapter.
 * A public API must bind and authenticate them to the complete request/session scope. */
export interface AdapterSearchOptions extends CallOptions {
  /** Explicit data only for adapters declaring caller-owned evidence support. */
  callerPage?: unknown;
  callerSession?: unknown;
  /** Explicit Douyin human verification handoff; never an automatic fallback. */
  verificationMode?: 'manual';
  /** Explicit v2 identity selection; omitted keeps the anonymous domain. */
  identity?: ContentIdentity | ManagedIdentityChoice;
  keyword: string;
  limit?: number;
  cursor?: NativeCursor;
  paginationMode?: 'cursor';
  page?: number;
  filters?: Record<string, unknown>;
}
export interface AdapterListOptions extends CallOptions {
  /** Optional bounded caller data for explicitly supporting adapters; never executable instructions. */
  callerPage?: unknown;
  surface: string;
  limit?: number;
  cursor?: NativeCursor;
  parameters?: Record<string, unknown>;
}
/** Evidence is an optional v2 input only; legacy CallOptions and managed identity remain unchanged. */
export interface AdapterEntityOptions extends CallOptions { callerSession?: unknown; callerPage?: unknown }
export interface AdapterCommentOptions extends CallOptions {
  identity?: ContentIdentity | ManagedIdentityChoice;
  /** Request-local identity-only probe; required with a managed comments read. */
  identityProbeKeyword?: string;
  parent?: CommentRef;
  cursor?: NativeCursor;
  limit?: number;
  callerSession?: unknown;
  callerPage?: unknown;
  /** Reddit: optional explicit commentsSource ('atom' legacy or 'native' root continuation). */
  source?: 'atom' | 'native';
}
/** Primary platform-independent content boundary; legacy video methods are separate. */
export interface ContentAdapter {
  readonly platform: string;
  search(options: AdapterSearchOptions): Promise<AdapterPage<SearchV2>>;
  list(options: AdapterListOptions): Promise<AdapterPage<ListV2>>;
  detail(ref: ContentRef, options?: AdapterEntityOptions, lease?: SessionLease): Promise<DetailV2>;
  resolveMedia(ref: ContentRef, options?: AdapterEntityOptions, lease?: SessionLease): Promise<MediaV2>;
  /** Unsupported implementations must reject explicitly, never return an empty result. */
  comments(ref: ContentRef, options?: AdapterCommentOptions): Promise<AdapterPage<CommentsV2>>;
}
