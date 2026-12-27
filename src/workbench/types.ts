export interface WorkRef {
    platform: string;
    id: string;
}
export interface WorkItem {
    key: string;
    position: number;
    ref: WorkRef;
    type: string;
    title?: string;
    text?: string;
    textTruncated?: boolean;
    author?: string;
    publishedAt?: string;
    url?: string;
    stats?: unknown;
    durationSec?: number;
    images: string[];
    video: boolean;
    parentId?: string;
    contentRef?: WorkRef;
    bodyState: 'summary' | 'body';
}
export interface WorkBatch {
    version: 1;
    owner: 'omni-workbench-v1';
    id: string;
    operation: string;
    platform: string;
    account: string;
    identity: string;
    collectedAt: string;
    expiresAt: number;
    items: WorkItem[];
    analysis?: unknown;
}
export interface WorkContext {
    batchId: string | null;
    itemKey: string | null;
    position: number | null;
    ref: WorkRef | null;
    playbackSeconds: number;
    window: {
        start: number;
        end: number;
    } | null;
    overview: string | null;
    subtitleRef: string | null;
    updatedAt: string;
}
export interface MediaSourceRecord {
    version: 1;
    owner: 'omni-preview-source-v1';
    ref: WorkRef;
    pageUrl?: string;
    cid?: number;
    account: string;
    identity: string;
    expiresAt: number;
    videos: {
        url: string;
        width?: number;
        height?: number;
        kind?: string;
    }[];
    audios: string[];
    subtitles: {
        url: string;
        format: string;
        language?: string;
    }[];
    images: string[];
}
