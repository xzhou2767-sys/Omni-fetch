import { config, presets } from '../../core/config.js';
import { ZHIHU_INPUT_LIMITS } from './caller-input.js';

/**
 * Static implementation facts for the Zhihu adapter. Serialized by the public
 * capabilities tool without starting a browser, network request or account
 * inspection. Caller-owned explore/search and narrowly evidenced entity/cover
 * imports are enabled. Caller-comment first batches/remainders are enabled only in their evidenced scopes; unproved media roles/representations and managed
 * identity remain unimplemented; no automatic production transport is claimed.
 *
 * Observed on 2026-11-06 (docs/f07c-zhihu-method-evidence.md): anonymous HTTPS is
 * challenged by zse-ck / 40352; a real Chrome that passed the human verification
 * renders /explore from its server-side page state, while /hot, /question/<id>,
 * /search, /billboard and zhuanlan articles redirect to /signin. That is an
 * access-condition fact, not proof that Zhihu content requires an account.
 */
export const zhihuCapabilities = {
  platform: 'zhihu',
  contractVersions: [2],
  status: 'partial',
  /** Not established: only one anonymous entry (/explore) is known reachable. */
  loginRequired: 'unknown',
  accountSlots: ['default'],
  accountSlotSupport: { default: true, named: false },
  identityCondition:
    '2026-11-06 匿名取证（本机网络，无账号）：HTTPS 直连被 zse-ck 挑战页与 40352 网络验证拦截；真实 Chrome 经人工完成人机验证后，/explore 返回 200 且含真实推荐模块，/hot、/question/<id>、/search、/billboard 与 zhuanlan 文章均 302 到 /signin（登录墙），/topics 只返回页面外壳。匿名可见范围目前只确认到 /explore 的页面状态；不能据此声明知乎内容必须登录。后续用户明确授权知乎专用身份，调用方隔离恢复中/me返回200且原生people/id/url_token存在，/explore真实模块已取得并经生产CLI/MCP核对；这不是服务端身份托管或F03代次发布。',
  validation: {
    methodEvidence: 'real-caller-explore-search-and-bound-entity-projections',
    methodGate: 'partial-caller-observation-verified',
    evidenceDate: '2026-11-06',
    evidenceDoc: 'docs/f07c-zhihu-method-evidence.md',
    validationDoc: 'specs/F07C-zhihu-adapter/validation.md',
    environmentLimit:
      '匿名与授权条件按每次观察记录。2026-11-14 所有者正常登录专用原生Chrome后，文章1536353681主文档403且正文实际可见，文章523874952文档200、评论与回复正常显示。正文DOM、原生评论和媒体前缀各留同次证据。专用原生profile跨进程主体一致，本地撤销与收尾恢复见validation。',
    observedRepresentations: [
      'https://www.zhihu.com/explore 的服务端页面状态（js-initialData）已按真实结构实现离线解析（src/adapters/zhihu/explore.ts，夹具 tests/fixtures/zhihu/explore-square-real.json）；已接 callerPage 生产输入解析与快照余项，本轮授权调用方观察已由同次DOM/状态及生产CLI/MCP核对；原始匿名夹具回放与该新观察分开。',
    ],
  },
  anonymousEntries: {
    reachable: ['https://www.zhihu.com/explore (server-rendered page state)'],
    loginWall: ['https://www.zhihu.com/hot', 'https://www.zhihu.com/question/<id>', 'https://www.zhihu.com/search', 'https://www.zhihu.com/billboard', 'https://zhuanlan.zhihu.com/p/<id>'],
    shellOnly: ['https://www.zhihu.com/topics'],
  },
  /**
   * Spec-level decision of 2026-11-06 (user-confirmed): Zhihu is reached by
   * simulating ordinary user behaviour, and the route is chosen by the calling
   * agent, not fixed by this adapter.
   */
  accessModel: {
    kind: 'caller-directed-browser-simulation',
    decidedAt: '2026-11-06',
    routeSelection: 'caller',
    execution: 'caller-local-browser declaration; not independently attested; server executes no actions and holds no identity',
    adapterGuarantees: ['已取证 explore.square 与综合搜索语义解析、签名余项/显式原生边界', '已证Q DOM和A/article page_state及article原生cover的有界语义导入', '调用方来源与限制标注（非独立认证）', '已观察错误分类', '离线静态能力声明'],
    adapterNonGuarantees: [
      '不保证某一组端点、选择器或固定步骤可用，也不把它作为唯一路径',
      '不保证通过平台的人机验证或登录墙',
      '不解释未取得的字段，不把猜测写成平台事实',
    ],
    callerActions: ['open_search', 'open_question', 'expand_answer', 'scroll', 'wait', 'read'],
    reference: 'specs/F07C-zhihu-adapter/requirements.md R0',
  },
  intendedContentTypes: ['question', 'answer', 'article'],
  operations: {
    search: { implemented: true, inputs: ['keyword', 'contractVersion:2', 'paginationMode:cursor', 'callerSession', 'callerPage', 'cursor', 'limit'], representations: ['page_response'], filters: 'undefined or empty only; observed UI general mode, no unverified sort/filter', pagination: 'one supplied native batch; signed snapshot remainder first; at native boundary explicit cursor+new callerPage, never server fetch', nativeValidation: 'real offset0 ->20/limit20; complete query closed under API host/path, omitted advert_count=0 and lc_idx progression only', reason: '调用方页面自身综合搜索JSON的有界语义导入，公开CLI/MCP使用相同签名余项/原生边界握手，不持身份、不代发请求' },
    detail: { implemented: true, inputs: ['id', 'contractVersion:2', 'callerSession', 'callerPage'], representations: { question: ['dom'], answer: ['page_state'], article: ['page_state', 'dom'] }, scope: 'canonical same-target page only; answer native parent question required; normal visible body only, not full-platform completeness', reason: '已证Q绑定可见DOM及A/article同次原生正文的输入解析；纯服务端导入不认证可见/身份，不补未取得字段或隐藏编辑内容；HTML/其它类型表示未开放' },
    list: { implemented: true, surfaces: ['explore'], input: 'explicit callerPage on first call; parameters.callerSession plus signed cursor only for remainder', pagination: 'snapshot-remainder-only; no native continuation', identity: 'caller-declared anonymous or authorized, not independently verified', validation: 'historical anonymous fixture replay plus real current-round authorized caller observation matched through CLI/MCP; never a server fetch', reason: '仅已取证 explore.square 两模块的有界输入解析；不代访问页面、不代持身份，原生续取未知' },
    comments: { implemented: true, inputs: ['id', 'contractVersion:2', 'callerSession', 'callerPage', 'parent', 'cursor', 'limit'], representations: ['page_response'], rootContentTypes: ['question', 'answer', 'article'], parentScope: 'question/answer/article root-thread with parentRootEvidence; question non-root direct parent additionally requires parentThreadEvidence', pagination: 'Q-root first batch plus signed saved-next cursor; snapshot remainder first; at each proven boundary explicit cursor + new page_response, never server fetch or auto-pagination; same-run chain signs batch2 and batch3, the is_end batch signs no fourth cursor; answer/article root parent and question non-root first batch/remainder only', nativeValidation: 'real same-run Q-root chain 10+10+5: each saved-next offset closed, saved limit10 or page-rewritten limit20, later is_start=false, totals28, no duplicate/overlap, final is_end=true; 25 roots plus 3 declared direct replies equal totals 28, platform filtering not excluded; answer root parent real 2026-11-13 root/child first batches (3 roots/totals 4; child 1 direct; child is_end true; same-page read-only GET after the root batch, owner-authorized); question non-root real 2026-11-13 direct child batch (totals 0, is_end true) with real root/thread proofs; nested reply 11590042272 remains in the thread-root batch; no non-empty non-root direct reply sample; article root-thread real 2026-11-14 UI capture has four replies including one nested immediate parent; fourth batch and other native continuations unproven; fixture replay, not new live or complete-root-28', authority: 'caller-declared-not-attested; profileless data import, not an execution/identity backend', release: 'limited same-run three-batch Q-root scope independently reviewed and closed plus answer root-parent and question non-root first-batch evidence; article root-thread has 2026-11-14 evidence; complete-root-28 and fourth-cursor remain unavailable', reason: '只消费已证范围的caller JSON；Q-root同一运行三批、answer指定root与question非root首批使用真实body/query回放；article指定根线程按原生四条批次交付；第四批和完整根评论28不声明，未证范围明确拒绝' },
    resolveMedia: { implemented: true, contentTypes: ['article'], representations: ['page_state', 'dom'], roles: ['native-article-cover', 'article-body-dom'], mediaTypes: ['image', 'video'], validation: 'native cover representative PNG prefix; body DOM real 32 candidates (19 static images, 10 current GIF previews, 3 videos); representative JPEG/MP4 anonymous 206 prefixes each 2048 bytes', reason: '封面来自原生字段，正文候选来自已绑定的实际DOM。保留同批顺序、重复和视频播放定位参数，实际未观察MIME与附件身份时省略。' },
  },
  callerInput: {
    schemaVersion: 1, field: 'callerPage', cli: '--caller-page <JSON> or - for bounded stdin',
    requiredFields: ['schemaVersion', 'execution', 'pageUrl', 'collectedAt', 'actions', 'representation'], httpStatus: 'required genuine status for legacy representations; DOM omitted unless explicitly matching named document fact',
    execution: 'caller-local-browser', authority: 'caller-declared-not-attested',
    session: 'list parameters.callerSession unchanged; search/detail/resolve_media/comments top callerSession: {kind: anonymous|authorized, id/generation: noncredential opaque string 1..64}; never attested',
    representations: ['page_state', 'html', 'page_response', 'dom'], representationShape: 'list: page_state|html; search: page_response/responseUrl; detail: Q/article DOM subject/text or A/article page_state; media: article page_state cover or dom body images/videos; comments: page_response plus optional root proof for question/answer/article root-thread and parentThreadEvidence for question non-root',
    actionShape: '{kind: navigate|click|scroll|wait|read|fill|press, at: ISO time, target?: bounded description}; data only, never executed',
    byteAndNodeLimits: ZHIHU_INPUT_LIMITS,
    retention: 'only redacted explore.square/search business JSON plus provenance/native locator in cursor cache; comment snapshots retain projected business JSON and independently sourced validated root proof when parent is present; entity import does not cache business bodies; cache-only data leases and explicit revocation hash/time/reason are separate metadata; task raw projection only, no full HTML/state/authentication material',
    cursorScope: 'caller-input:<kind> namespace; old anonymous binding preserved, session id/generation, platform, operation; search/explore surface plus comments content kind/id/parent/thread and full query; not a managed-authentication generation',
    remainder: 'same declared session+cursor only until remainder is delivered; search and comments Q-root three-batch accept cursor+new page at verified native boundaries; other comments parents/types no native next; no material => unsupported action hint; zero server browser/platform requests',
    budget: 'exact positive local budget <=90000ms; cooperative checkpoints; no hard interruption or rollback claim for filesystem I/O',
  },
  callerScopeControl: { implemented: true, tool: 'revoke_caller_scope', cli: 'revoke-caller-scope', contractVersion: 2, fields: ['callerSession', 'reason?'], reasons: ['caller-local-revoke', 'caller-identity-replaced'], authority: 'caller-declared-not-attested', effect: 'local-cursor-domain-only; never platform logout or account identity proof', persistence: 'same CursorStore/OMNI_DATA_DIR; exact old kind/id/generation remains revoked across processes', importsGuarded: ['list', 'search', 'detail', 'resolve_media', 'comments'], localOrdering: 'data-only scope lease serializes local transactions; completed responses may arrive late over independent transports', reference: 'docs/zhihu-caller-scope.md' },
  limits: {
    maxDeliveryLimit: 1000,
    cursorTtlMs: config.cursorTtlMs,
    defaultTimeoutPreset: 'balanced',
    timeoutPresetsMs: presets.timeoutMs,
  },
  unsupported: [
    'legacy v1 results',
    'captcha or human-verification bypass',
    'signature reverse engineering as a default path',
    'account writes',
    'download',
    'claims about anonymous or authorized visibility',
  ],
  limitations: [
    '当前已开放explore、综合cursor搜索及条件R1.3实体/原生article封面输入；评论已证Q根首批与Q root线程签名余项，以及Q-root同一运行三批原生caller seam（该有限三批scope已独立复核闭合，且只属于Q-root；25根加3条声明子回复与平台totals28一致，平台另行过滤未排除，不签第四cursor，不声称完整根评论28）。answer根首批有历史真实正文前缀回放；article由普通UI取得同目标根首批，历史业务投影经生产CLI/MCP复核1根0回复，入库夹具仍是去敏派生。answer指定root父与question非root父已有生产CLI/MCP回执（非root直系批为空，嵌套回复在线程根批）。文章指定根线程、正文DOM图片/视频已有2026-11-14方法与生产回执。图片包括实际显示的动图静态预览，原动图文件另行取证。当前专用原生profile恢复、重登和本地撤销见validation中的含收尾恢复记录。其它原生跨批仍待证。实体约束见docs/zhihu-entity-input.md，搜索见docs/zhihu-search-input.md，列表见docs/zhihu-caller-input.md。',
    '错误分类仅来自 2026-11-06 实际观察到的响应（40352/40353/10003、zse-ck 验证页、/account/unhuman 与 /signin 重定向），原始响应见 tests/fixtures/zhihu/。',
    '发现页两个模块各 4 条，页面未提供续取参数；“查看全部热点问题”指向 /hot，匿名身份下返回登录页。',
    'headed 取证期间浏览器窗口内出现由人工完成的扫码登录；该早期登录态未用于实现或取数且已从旧探针清除；后续用户新授权专用身份的本轮取证与该事故分开记录，服务端不托管此身份。',
  ],
} as const;
