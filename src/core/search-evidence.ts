import type { SearchResult } from './types.js';

/** In-process evidence leaves the legacy JSON shape unchanged. */
export interface SearchPageEvidence { page: number; collectedAt: string; raw?: unknown; hasMore: boolean | null }
const evidence = new WeakMap<SearchResult, SearchPageEvidence[]>();
export function setSearchEvidence(result: SearchResult, pages: SearchPageEvidence[]): void { evidence.set(result, pages); }
export function getSearchEvidence(result: SearchResult): SearchPageEvidence[] | undefined { return evidence.get(result); }
