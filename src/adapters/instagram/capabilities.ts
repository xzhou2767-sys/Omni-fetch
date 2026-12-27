import { config, presets } from '../../core/config.js';

/** 本文件是本平台静态事实的唯一来源；不读取账号、不启动浏览器、不访问平台。 */
export const instagramCapabilities = {
  platform: 'instagram',
  contractVersions: [2],
  /** 匿名可读部分入口；关键词搜索被重定向到登录页。这是入口条件，不是全站结论。 */
  loginRequired: 'partial',
  accountSlots: ['default'],
  accountSlotSupport: { default: true, named: true },
  identityCondition:
    '匿名隔离上下文取得详情、媒体候选与最小字节、话题和根评论首批/快照余项；匿名原生续批未开放。显式 managed/default v2 cursor 搜索在完整关键词定义匹配时开放新抓取与原生续批；显式 managed/default v2 comments 需 identityProbeKeyword，支持根原生续批、指定父首批与同父续批。评论续批使用关键词壳，不再重读帖子 SSR；parent 首批须先有同身份有效根批次归属证据。定义不匹配即停。账户主动探测需显式 probeKeyword；本地绑定快照不是实时登录。重新授权提供显式专用profile导入与待人工实测的受控交互路径；local revoke 不等远端登出。',
  accountLifecycle: {
    bindingStatus: 'persisted-snapshot-only',
    activeProbe: { implemented: true, keywordInput: 'probeKeyword', maxTimeoutMs: 60000, newIdentityReads: 1, failureIsNotLogout: true },
    login: { implemented: true, interface: 'CLI login --platform instagram --probe-keyword', explicitDedicatedProfileImport: true, interactiveMethod: 'candidate-awaiting-human-verification', maxTimeoutMs: 180000, maxSdk: 2, independentTargetBeforePublication: true },
    revoke: 'explicit-local-only',
  },
  methodEvidence: {
    date: '2026-11-06',
    state: 'partial',
    requirement: 'R2/R3 的同次页面或响应、原生身份、批次与顺序核对',
    browser: 'headless Chromium fresh 非持久化上下文；不载入专用登录状态；导航前阻断媒体、非许可请求及未获准的额外原生批次',
    record: 'docs/f07f-instagram-method-evidence.md',
    probe: 'docs/f07f-instagram-access-probe.json',
    fixtures: [
      'tests/fixtures/instagram/post-video-real.json',
      'tests/fixtures/instagram/post-carousel-real.json',
      'tests/fixtures/instagram/post-image-real.json',
      'tests/fixtures/instagram/topic-first-batch-real.json',
      'tests/fixtures/instagram/comments-root-real.json',
      'tests/fixtures/instagram/comments-page-real.json',
      'tests/fixtures/instagram/comments-chain-page2-real.json',
      'tests/fixtures/instagram/comments-chain-page3-real.json',
    ],
  },
  operations: {
    search: { implemented: true, nativeContinuationAvailable: true, inputs: ['keyword','contractVersion:2','paginationMode:cursor','identity:managed/default','limit','cursor','filters.surface:keyword'], identitySupport: { version: 1, anonymous: false, managedDefault: true }, publicEntry: 'explicit managed/default v2 cursor; complete keyword operation definition pinned before replay', reason: '匿名关键词入口被重定向到登录页；受管/default 读取要求当前页面 keyword operation 与仓库已审完整结构（两个根字段、参数绑定与全部嵌套路径摘要）一致，不一致即停，不断言全平台匿名不可达。', requires: '已发布且当前本地可证的 default 代次；余项读取仍核验身份与完整作用域，不隐式换身份。', evidence: 'docs/f07f-default-search-evidence-20261110.json（历史读取）与 2026-11-11 完整定义门后的默认 MCP/CLI 首批、余项、原生续批复验', continuation: '定义门通过时按已签发 F03 游标续读；快照余项零平台读取，余项耗尽后可读取一个新原生批次。' },
    list: {
      implemented: true,
      nativeContinuationAvailable: false,
      inputs: ['surface:topic', 'parameters.topic', 'limit', 'cursor'],
      surfaces: {
        topic: {
          parameters: ['topic'],
          entry: '/popular/<slug>/',
          ordering: '页面原生 popular topic 网格顺序；未重排、未去重',
          pagination: '首批来自导航页预取数据；已观察首批的余项可由 F03 游标交付。历史匿名原生续批有方法记录，但当前公开原生边界暂不开放。',
          continuation: '旧快照仍可交付已保存余项，跨原生边界返回 unsupported；首批及余项耗尽后，未明确平台结束则保持未知。单批原生方法重新取证后恢复。',
        },
      },
      contentTypes: ['video', 'image'],
      limitations: ['账号主页网格（/<username>/）已观察但未交付为列表入口；列表项不内联媒体候选。'],
    },
    detail: {
      implemented: true,
      inputs: ['短码', '/p/<短码>/', '/reel/<短码>/', '/<账号>/p/<短码>/', '/<账号>/reel/<短码>/'],
      contentTypes: ['image', 'video'],
      methodEvidence: '真实 SSR 预取对象 xig_polaris_media：pk/code/user/caption/taken_at/display_uri/image_versions2/video_versions/comments_connection',
      limitations: ['标题与视频时长未在对象中出现，保持未知。', '注册弹窗不影响同一响应中的预取数据；不关闭弹窗的页面文本不能当作正文。'],
    },
    resolveMedia: {
      implemented: true,
      inputs: ['contentRef'],
      mediaTypes: ['image', 'video'],
      selection: '按原生 carousel_media / image_versions2 / video_versions 顺序返回；不替调用方选择清晰度',
      methodEvidence: '单图 14 个图片候选；轮播 6 个子媒体（2 图 4 视频）；Reels 3 个 video_versions + DASH manifest',
      limitations: ['签名媒体 URL 会过期；候选可访问性需另行验证。', '未做整文件下载（F11 范围）。'],
    },
    comments: {
      implemented: true,
      nativeContinuationAvailable: true,
      inputs: ['contentRef', 'parent', 'cursor', 'limit（页面 batch 固定；交付上限由核心处理）', 'identity:managed/default', 'identityProbeKeyword'],
      identitySupport: { version: 1, anonymous: true, managedDefault: true },
      ordering: '页面原生 comments_connection / child_comments_connection 顺序（平台显示顺序）；未重排',
      pagination: '匿名首批来自页面状态，余项由 F03 游标交付；匿名原生续批仍明确 unsupported。显式 managed/default 的根评论首批来自登录态页面状态，余项可续读；余项耗尽后每次读取一个新原生批次，游标绑定帖子与媒体身份。',
      continuation: '受管根评论与指定父回复的原生续批都使用同页登录态查询模板，一次调用只交付一个新原生批次。父游标绑定已观察的同一根评论，不能换父或读取嵌套回复；快照余项仍零平台读取。',
      limitations: ['匿名指定父评论回复（parent）仍显式 unsupported；受管 parent 需显式 identity 与 identityProbeKeyword。', '平台 comment_count 与已读取条数是不同事实；未取得的评论不声称不存在。', 'parent 首批使用同身份同帖的有效根快照作归属证据；缺失时在SDK前拒绝，须调用方先读取根评论，不自动补读。证据沿F03快照寿命，最多保留最近8个根批的定位。', '原生根/父查询在关键词壳加载已观察公有客户端脚本并经SRI和完整operation门；不导航帖子或重读SSR批次。静态原料失效明确失败，不自动换路。', '2026-11-10 有限匿名观察未取得原生续批，不据此判断无回复或全部结束。'],
    },
  },
  routeSurface: {
    posts: { implemented: true, note: '引用解析与校验已实现：短码、/p/<短码>/、/reel/<短码>/、/<账号>/p|reel/<短码>/；账号与话题不是内容引用' },
    profiles: { implemented: false, note: '/<username>/ 返回 200 且 SSR 含 12 条帖子与 next cursor，但本轮未交付为列表入口' },
    topics: { implemented: true, note: '/popular/<slug>/ 的媒体网格已取证并作为 list 的 topic surface 交付' },
  },
  limits: {
    maxDeliveryLimit: 1000,
    cursorTtlMs: config.cursorTtlMs,
    defaultTimeoutPreset: 'balanced',
    timeoutPresetsMs: presets.timeoutMs,
  },
  observedAccess: {
    probedAt: '2026-11-06',
    evidence: 'docs/f07f-instagram-method-evidence.md',
    transport: '历史取证为匿名临时 profile；本轮生产 driver 为 fresh 非持久化上下文，使用本轮独立临时目录，不读取专用登录 profile',
    facts: [
      '帖子/Reels/单图/轮播页返回 200；注册弹窗出现但可关闭，导航响应内嵌 xig_polaris_media',
      '单图帖 @nasawebb DeJ28eTxo4s：14 个 image_versions2 候选、taken_at、like_count、12 条根评论',
      '轮播帖 @instagram DfPQchkG1tg：6 个子媒体（2 图 4 视频），原生顺序与子媒体 pk 完整',
      'Reels @number.shock DVrXqfejIN7：XIGPolarisVideoMedia、3 个 video_versions、DASH manifest、taken_at',
      '话题 /popular/nature/：首批 12 条 + 4 个续批各 8 条；GraphQL PolarisLoggedOutPopularSearchPagePaginationQuery',
      '帖子 DSJV29IDY9x：comments_connection 首批 12 条；2026-11-06 同会话 3 个 PolarisLoggedOutDesktopWWWPostCommentsPaginationQuery 各 10 条，cursor 相接，末批 has_next_page=false；第1批即 comments-page-real.json，后2批已入夹具',
      '关键词搜索 /explore/search/keyword/?q=nature 返回 200 但最终 URL 是 /accounts/login/（未取得搜索批次）',
    ],
    note: '以上是单次匿名浏览器事实；429/空 body 等仍只作 HTTP 事实，不是业务结论，不据此断言无结果或需登录。',
  },
  unsupported: [
    '匿名关键词搜索未交付；显式 managed/default v2 cursor 搜索要求当前完整 keyword operation 与已审定义一致',
    '匿名话题/根评论的原生续批；匿名指定父评论回复；账号主页列表入口（已观察 SSR，但未接入 list）',
    '私信、私密内容、账号写操作、全量归档与媒体整文件下载',
    '未观测 URL 形态（/tv/、/popular/<话题>/reels/<短码>/ 等）',
  ],
  limitations: [
    '匿名 search 未交付；受管 search 每次派发前核对完整 keyword operation（含两个根字段、参数绑定与结构摘要），定义变化即停。',
    '匿名生产原生续批未通过；受管根续批、父首批与同父原生续批只声明实际执行范围。首批/快照余项、平台 page_info、历史同会话三批链与当前工具跨批是不同事实。',
    '页面状态字段随 Instagram 页面版本变化；失效时显式 parse_failed，不返回猜测数据。',
    '不提供离线降级结果：失败与空列表分别表达，空列表必须有同次响应/页面证据。',
  ],
} as const;
