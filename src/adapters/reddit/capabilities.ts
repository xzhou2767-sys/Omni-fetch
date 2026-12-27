import { config, presets } from '../../core/config.js';

/**
 * Static implementation facts for the Reddit adapter. Reading this declaration
 * must not start a browser, read credentials or touch the network.
 *
 * On 2026-11-22 live verification proved Reddit retired public .rss endpoints
 * (HTTP 404 Atom "Not Found" across search, popular/new and comments). The
 * owner authorized migrating F07E to the F03 managed browser native route on
 * formal system Chrome (`channel: 'chrome'`).
 */
export const redditPlatform = 'reddit' as const;
export type RedditOperation = 'search' | 'list' | 'detail' | 'resolveMedia' | 'comments';

export const redditCapabilities = {
  platform: redditPlatform,
  contractVersions: [2],
  loginRequired: true,
  accountSlots: ['default'],
  accountSlotSupport: { default: true, named: true },
  identityCondition: 'F03 managed default account slot on formal Windows Chrome (channel: chrome). Owner completes manual login once via `login --platform reddit`; isolated setStorageState restore, positive `<shreddit-app user-logged-in="true" logged-in-user-id="t2_...">` probe, revocation and cross-process root leasing are enforced. Official embed.reddit.com HTML (HTTP 200) is reused for ordered gallery previews after detail confirms post-type=gallery.',
  access: {
    authorized: {
      status: 'enabled',
      method: 'F03 managed default slot (both reddit_session and token_v2 on .reddit.com; verified 2026-11-22 that token_v2 alone fails and both stay unchanged across read-only probe), isolated fresh setStorageState restore and positive DOM identity probe',
      loginCommand: 'npm.cmd run cli -- login --platform reddit (run from a normal non-elevated Windows PowerShell terminal)',
      browser: 'formal Windows Chrome via Playwright channel: chrome, headed mode (headless receives Reddit network-security block page even when authenticated; serviceWorkers blocked, WebSockets closed, explicit HTTPS_PROXY/HTTP_PROXY respected)',
      observedAt: '2026-11-22',
    },
    anonymous: {
      status: 'degraded-retired-rss',
      observedAt: '2026-11-22T04:07:42Z',
      note: 'Public .rss endpoints returned HTTP 404 Not Found across search.rss, r/popular/new/.rss and comments/.rss on 2026-11-22; anonymous www.reddit.com HTML returned HTTP 403 network-security block. Official embed.reddit.com HTML still returned HTTP 200 for gallery preview projection.',
    },
  },
  methodEvidence: {
    status: 'verified-browser-native',
    capturedAt: '2026-11-22',
    scope: 'Logged-in www.reddit.com native pages observed in Antigravity built-in Chrome: site search (/search/?q=...) and subreddit search (/r/<sub>/search/?q=...&restrict_sr=1) SDUI cards + same-origin GET /svc/shreddit/search/ native continuation; popular/new <shreddit-post> list; post detail (<shreddit-post> + body); video <shreddit-player> (HLS .m3u8 + packaged-media-json MP4s + preview MP4); official embed.reddit.com 4-slot ordered gallery previews; root comments (<shreddit-comment[depth="0"]> + /svc/shreddit/more-comments/(?:r/)?<sub>/<t3> POST partial); specified parent permalink direct replies.',
    notVerified: [
      'public .rss (Atom) endpoints (retired by Reddit with HTTP 404 on 2026-11-22)',
      'list native continuation across dynamic feeds (popular/new, popular/hot, subreddit/new remain head + snapshot remainder only)',
      'specified-parent native continuation, arbitrary-depth expansion and collapsed branch clicking',
      'gallery original-file URLs and explicit native attachment IDs absent from official embed',
      'video full playback, segment download or audio/video muxing (F06/F11 scope)',
      'official OAuth Data API (no Reddit API approval provisioned)',
    ],
    evidence: 'specs/F07E-reddit-adapter/validation.md',
  },
  validation: {
    methodEvidenceDate: '2026-11-22',
    productionValidation: '2026-11-22 built-in Chrome logged-in survey confirmed all 5 primitives and search/root-comment native partial endpoints. End-to-end F03 login, isolated recovery, revocation and independent CLI/MCP live verification are tracked in specs/F07E-reddit-adapter/validation.md.',
  },
  limits: {
    maxDeliveryLimit: 1000,
    maxPartialBytes: 4 * 1024 * 1024,
    redirects: 'same-post canonicalization only; challenge/login redirects stop immediately with risk_control or login_required; no automatic retry',
    cursorTtlMs: config.cursorTtlMs,
    defaultTimeoutPreset: 'balanced',
    timeoutPresetsMs: presets.timeoutMs,
  },
  operations: {
    search: {
      implemented: true,
      inputs: ['keyword', 'contractVersion:2', 'paginationMode:cursor', 'limit', 'cursor', 'filters.subreddit'],
      surfaces: ['site/search', 'subreddit/search'],
      filters: 'only optional subreddit filter; no unverified sort/time rewriting',
      pagination: 'one rendered SDUI search batch or one caller-selected same-origin GET /svc/shreddit/search/ partial per call; signed F03 snapshot remainders first with zero browser/network access',
      continuation: 'v3 browser search cursor binds platform, F03 generation, keyword, optional subreddit, page-issued loaderSrc and previousFirstId; wrong scope/revocation/stagnation rejected; old Atom v1/v2 cursors explicitly unsupported',
    },
    list: {
      implemented: true,
      inputs: ['surface', 'parameters.subreddit', 'limit', 'cursor'],
      surfaces: {
        'popular/new': { observed: '/r/popular/new/', nativeContinuation: 'unverified dynamic-window adjacency; snapshot remainder only; hasMore stays null' },
        'popular/hot': { observed: '/r/popular/hot/', nativeContinuation: 'snapshot remainder only; hasMore stays null' },
        'subreddit/new': { observed: '/r/<sub>/new/', nativeContinuation: 'snapshot remainder only; hasMore stays null' },
      },
      pagination: 'one rendered shreddit-post first batch plus zero-network snapshot remainders; no automatic fill',
    },
    detail: {
      implemented: true,
      inputs: ['t3 fullname', 'https://www.reddit.com/r/<sub>/comments/<id>/... URL', 'https://www.reddit.com/comments/<id> URL'],
      contentTypes: ['text', 'image', 'video', 'unknown'],
      limitations: ['DOM projection from shreddit-post; gallery item list requires resolve_media'],
    },
    resolveMedia: {
      implemented: true,
      inputs: ['contentRef'],
      mediaTypes: ['image', 'video', 'unknown'],
      selection: 'all observed candidates in native order; no best pick, download or merge',
      gallery: {
        method: 'shreddit-post gallery confirmation + one official embed.reddit.com HTML GET under shared call budget; no scripts or media fetch',
        ordering: 'each native carousel slot retained with img.src preview and srcset; no fabricated attachment IDs or guessed original URLs',
      },
      limitations: ['video candidates list HLS/MP4/preview URLs without segment playback verification', 'gallery candidates are platform previews, not original files'],
    },
    comments: {
      implemented: true,
      inputs: ['contentRef', 'optional parent CommentRef', 'limit', 'cursor', 'optional commentsSource: native (atom unsupported after .rss retirement)'],
      ordering: 'rendered public/logged-in page confidence order for roots; native DOM order for specified-parent direct replies',
      pagination: 'root comments: rendered first batch + page-issued root more-comments loader (supporting both /<sub>/<t3> and /r/<sub>/<t3>) via same-origin POST partial; specified parent: rendered direct replies first batch + zero-network snapshot remainders (parent native continuation unsupported)',
      limitations: [
        'root comment text is rendered DOM/partial projection; long comments are not clicked open',
        'empty depth=0 partial slots without post identity stay in raw.unresolvedRoots',
        'specified parent is kept as raw.parent context and never delivered as its own reply',
        'explicit commentsSource: atom returns unsupported because Reddit retired .rss endpoints on 2026-11-22',
      ],
    },
  },
  unsupported: [
    'legacy v1 Reddit results',
    'public .rss (Atom) feeds (retired by Reddit with HTTP 404 on 2026-11-22)',
    'old Atom v1/v2 search/list cursors',
    'official OAuth/Data API routes (no API approval)',
    'search sort/time filters, subreddit/hot and unverified list sorts',
    'all native list continuation',
    'specified-parent native continuation and arbitrary-depth/collapsed branch clicking',
    'gallery original files and fabricated attachment IDs',
    'video full playback, segment download or merge',
    'short share links (/r/<sub>/s/<token>, redd.it)',
    'private messages, private communities and account writes',
  ],
  limitations: [
    '2026-11-22 实测 Reddit 公开 .rss 端点全线返回 404；现行生产路线为基于正式 Chrome（channel: chrome）的 F03 受管浏览器原生页面读取。',
    '首次使用需由所有者运行 login --platform reddit 在独立专用 Chrome 窗口完成登录，不读取日常浏览器或宿主内置浏览器 profile。',
    '搜索与根评论支持同源 partial 原生续批及零网络快照余项；列表与指定父评论仅交付首批与零网络快照余项。',
    '图集候选通过 shreddit-post 确认后复用仍为 HTTP 200 的官方 embed.reddit.com 预览表示，不伪造原图或缺失附件 ID。',
    '遇人机验证或网络封禁返回 risk_control，遇登录失效返回 login_required 并撤销本地代次，不自动解验证或重试。',
  ],
} as const;

export const REDDIT_UNVERIFIED_HINT = 'Reddit 现行生产路径为 F03 受管浏览器原生路线；请先运行 login --platform reddit 并查看 specs/F07E-reddit-adapter/validation.md';
