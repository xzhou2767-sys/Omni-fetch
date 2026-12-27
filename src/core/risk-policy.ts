import { AppError } from './errors.js';
import { MESSAGE_PLATFORMS, type MessagePlatform } from './message-analysis.js';

export const RISK_RULES_VERSION = 'f09-risk-2026-11-22.1';

export type RiskCategory =
  | 'ok' | 'login_required' | 'verification_required' | 'account_locked'
  | 'rate_limited' | 'permission_limited' | 'network_error' | 'parse_failed' | 'unknown';

export interface RiskRule {
  id: string;
  title: string;
  status: 'enabled' | 'advisory';
  kind: 'universal' | 'official' | 'project-observation' | 'unofficial';
  appliesTo: string;
  source: string;
  checkedAt: string;
  signals: string[];
  action: string;
  recovery: string;
  controls: string;
}

const CHECKED = '2026-11-22';

/** Universal rules have explicit positive and negative controls in tests/tests/f09-risk-policy.test.ts. */
const universalRules: RiskRule[] = [
  {
    id: 'universal.rate-limit.retry-after',
    title: 'HTTP 429 与 Retry-After 仅按响应事实解释',
    status: 'enabled',
    kind: 'universal',
    appliesTo: '任何返回 429 的入口',
    source: 'https://www.rfc-editor.org/rfc/rfc6585.html#section-4 ; https://www.rfc-editor.org/rfc/rfc9110.html#section-10.2.3',
    checkedAt: CHECKED,
    signals: ['httpStatus=429', 'Retry-After: seconds or HTTP-date'],
    action: '停止相应范围的新请求，回报来源、单位、观察时间和最早可再试时间',
    recovery: '仅在调用方显式请求且授权预算允许时到期重试',
    controls: '秒数、HTTP 日期、缺失、坏值、已过时间各有受控样本；缺失/坏值记为未知',
  },
  {
    id: 'universal.auth.positive-evidence',
    title: '登录失效只在平台正向证据下成立',
    status: 'enabled',
    kind: 'universal',
    appliesTo: '受管身份入口',
    source: 'F03/F05 现行契约',
    checkedAt: CHECKED,
    signals: ['explicit login wall for the selected managed entry', 'live probe returned logged_out'],
    action: '提示需要登录或交接人工登录；读取失败、403 或挑战本身不撤销身份',
    recovery: '按平台受管登录流程重新授权并重新探测',
    controls: '正向登出与普通 403/空壳反例分开；无平台证据保留未知',
  },
  {
    id: 'universal.verification.explicit',
    title: '明确挑战或核验控件才请求本人操作',
    status: 'enabled',
    kind: 'universal',
    appliesTo: '目标页面或响应明确提供交互挑战/核验控件',
    source: 'F09 R4 人工核验条款',
    checkedAt: CHECKED,
    signals: ['explicit challenge/captcha control', 'explicit verification requirement for the selected target'],
    action: '停止受影响目标，回报受阻入口和所需人工动作；显式人工模式中由本人操作',
    recovery: '本人完成后在同一授权域核对该目标的新业务批次',
    controls: '正常标题含“验证码”、脚本出现挑战词、平台自行放行后取得内容均不得触发',
  },
  {
    id: 'universal.verification.no-keyword-inference',
    title: '页面或标题包含“验证码”字样不构成核验要求',
    status: 'enabled',
    kind: 'universal',
    appliesTo: '任何页面文本',
    source: 'F09 R4 易混淆反例',
    checkedAt: CHECKED,
    signals: ['title or body contains 验证码', 'no explicit challenge/captcha control'],
    action: '不请求人工核验；按实际内容与响应分类',
    recovery: '有明确挑战控件或人工核验入口时才进入 verification_required',
    controls: '正常视频标题含“验证码”必须正常取回；挑战词出现在脚本中不单独触发',
  },
  {
    id: 'universal.account.lock',
    title: '账号安全锁由本人按平台流程复核',
    status: 'enabled',
    kind: 'universal',
    appliesTo: '已观察账号安全锁提示的受管身份',
    source: 'F09 R4 账号安全锁条款',
    checkedAt: CHECKED,
    signals: ['explicit account-lock or security-lock statement for the selected account'],
    action: '停止受影响账号的自动操作，报告安全锁与所需人工复核',
    recovery: '本人在平台完成恢复后重新进行正向身份探测',
    controls: '安全锁与普通限流/挑战/权限限制分开；未观察提示不推断锁定',
  },
  {
    id: 'universal.unknown.plain-403',
    title: '普通 403、200 空壳与解析失败保留未知',
    status: 'enabled',
    kind: 'universal',
    appliesTo: '任何入口',
    source: 'F09 R4 未知边界',
    checkedAt: CHECKED,
    signals: ['httpStatus=403 without permission evidence', 'empty shell', 'network or parse failure'],
    action: '保留目标、阶段和实际响应；能定位网络/解析错误就按既有类别报告',
    recovery: '同目标业务批次正向依据出现前不推断账号或栏目状态',
    controls: '栏目权限 403 与未知 403 分开；空结果需同目标业务批次正向依据',
  },
];

const official = (title: string, appliesTo: string, source: string, signals: string[], action: string, recovery: string): RiskRule => ({
  id: '', title, status: 'advisory', kind: 'official', appliesTo, source, checkedAt: CHECKED, signals, action, recovery,
  controls: '平台专属条目当前仅为可审阅清单；以真实正向/反例样本通过后才接入运行时',
});
const observed = (title: string, appliesTo: string, source: string, signals: string[], action: string, recovery: string): RiskRule => ({
  id: '', title, status: 'advisory', kind: 'project-observation', appliesTo, source, checkedAt: CHECKED, signals, action, recovery,
  controls: '来自既有功能实测或公开用户报告；个案只作待核假设，未接入运行时',
});

const platformRules: Record<MessagePlatform, RiskRule[]> = {
  bilibili: [
    official('用户协议限制自动程序获取数据', '固定读取入口', 'https://www.bilibili.com/blackboard/protocal/licence.html', ['适用入口与许可范围'], '按入口许可评估；未知时停止新增自动取数', '选择许可允许的入口或记录阻塞'),
    observed('评论限流与风控信号不同', '评论读取', 'F03/F09 历史验证', ['412 与明确风控提示同现', '429 或等待提示'], '按实际信号停止受影响范围', '等待值可解释才重试；否则记未知'),
    observed('视频标题含“验证码”曾误报', '视频读取', 'F01/F03 历史验证', ['标题含验证码但目标内容正常'], '正常取回目标，不提示登录或人工核验', '保留该反例回归'),
  ],
  x: [
    official('自动化规则限制非 API 网站脚本与绕过限流', '网页读取与账号使用', 'https://help.x.com/en/rules-and-policies/x-automation', ['入口属于非 API 浏览器自动化', '请求频率'], '按许可选择入口；不实施绕过', '记录许可允许的替代入口'),
    observed('限制页与限流需分开', '搜索/详情/评论', 'F04 验证', ['限制页', '429', '未知 403'], '保留原响应与原因未知', '单一成功不推广到其他入口'),
    official('安全锁与限制账号须本人复核', '账号状态', 'https://help.x.com/en/managing-your-account/locked-and-limited-accounts', ['安全锁提示', '所有者确认要求'], '停止受影响的自动操作并交接本人复核', '平台恢复后重新探测'),
  ],
  xiaohongshu: [
    official('专业号协议账号保管与异常处理', '授权账号', 'https://agree.xiaohongshu.com/h5/terms/ZXXY20220316001/-1', ['异常登录/账号安全提示'], '按平台流程由本人处理', '处理后重新探测'),
    observed('登录墙、原生挑战与限流分开', '搜索/评论', 'F07A 验证', ['登录墙', '挑战控件', '限流提示', '匿名空壳'], '按可见事实分类；挑战不撤销有效身份', '真实入口与身份条件下复核'),
  ],
  youtube: [
    official('服务条款限制自动手段访问', '公开网页与媒体入口', 'https://www.youtube.com/t/terms', ['适用入口与自动化方式'], '按许可选择匿名公开路径', '记录阻塞或许可允许的替代'),
    observed('HTTP 429 与内容权限含义取决于入口', '匿名搜索/媒体', 'F07B 验证', ['429', 'LOGIN_REQUIRED', '机器人挑战'], '停止相应范围；未证登录要求不推断账号失效', '按同入口正向证据复核'),
  ],
  zhihu: [
    official('个人信息保护指引说明设备与手机号用于身份验证或风控', '调用方本机身份', 'https://www.zhihu.com/term/privacy', ['设备验证', '近期登录设备提示'], '由调用方本人在本机处理', '服务端始终标 caller-declared-not-attested'),
    observed('主体探测阳性而文章 403 并存', '调用方本机入口', 'F07C 验证', ['/me 200 但目标文档 403', 'need_login/40352/验证路径并存'], '按目标与页面区分，不统一映射', '同入口同身份复核'),
  ],
  douyin: [
    official('用户协议限制爬虫抓取和模拟下载', '原生搜索/评论', 'https://www.douyin.com/draft/douyin_agreement/douyin_agreement_user.html?id=6773906068725565448', ['适用入口与自动化方式'], '按许可选择入口', '记录阻塞'),
    observed('登录有效时原生搜索仍可能要求本人核验', '原生搜索', 'F07D 验证', ['滑块/验证页面', '人已完成但采集器无原批次'], '显式人工模式由本人操作；分别记录人工完成与取数通过', '核同查询新批次后才交付'),
  ],
  reddit: [
    official('Responsible Builder Policy 规定 API 批准条件', 'Data API 与网页入口', 'https://support.reddithelp.com/hc/en-us/articles/42728983564564-Responsible-Builder-Policy', ['入口类型', '批准范围'], '未经批准不启用 Data API；沿用已证网页范围', '获批准后重新评估'),
    official('账号安全锁须本人恢复', '账号状态', 'https://support.reddithelp.com/hc/en-us/articles/360045735031-My-account-has-been-locked-as-a-security-precaution', ['安全锁提示'], '停止自动操作并交接本人', '恢复后重新探测'),
    observed('访客挑战、拦截页与等待提示并存', '匿名/受管入口', 'F07E 验证', ['访客挑战', '拦截页', '等待提示'], '按实际入口分类；身份仍为访客时单独记录', '恢复后核同帖原生根批次'),
  ],
  instagram: [
    official('Meta 账号安全指引提示陌生设备或浏览器登录请求', '授权账号', 'https://about.fb.com/news/2021/07/keeping-instagram-safe-and-secure/', ['新设备/可疑活动提示'], '停止受影响操作并交由本人复核', '恢复后正向探测'),
    observed('429、登录重定向与 checkpoint 须结合目标', '搜索/评论/详情', 'F07F 验证', ['429', '登录重定向', 'checkpoint_required', '匿名空壳'], '按当次目标与身份分类，不推断全部重定向为 checkpoint', '同入口同身份复核'),
  ],
};

const platformRuleSets = Object.fromEntries(Object.entries(platformRules).map(([platform, rules]) => [
  platform, rules.map((rule, index) => ({ ...rule, id: `${platform}.rule-${index + 1}` })),
])) as Record<MessagePlatform, RiskRule[]>;

function rulesFor(platform: MessagePlatform): RiskRule[] {
  return [...universalRules, ...(platformRuleSets[platform] ?? [])];
}

function withIds(platform: MessagePlatform): RiskRule[] {
  return rulesFor(platform);
}

export function riskPolicy(platformInput: string): { rulesVersion: string; platform: MessagePlatform; rules: RiskRule[]; note: string } {
  const platform = platformInput as MessagePlatform;
  if (!(MESSAGE_PLATFORMS as readonly string[]).includes(platform)) throw new AppError('unsupported', '未知平台: ' + platformInput);
  return {
    rulesVersion: RISK_RULES_VERSION,
    platform,
    rules: withIds(platform),
    note: 'status=enabled 的通用规则有正负对照；status=advisory 的平台专属条目仅为可审阅清单，未接入运行时。个案不构成平台普遍事实。',
  };
}

export interface RiskObservation {
  platform: string;
  observedAt: string;
  identity?: 'anonymous' | 'managed';
  target?: { url?: string; operation?: string; query?: string; parent?: string };
  httpStatus?: number;
  retryAfter?: { value: number | string; unit: 'seconds' | 'http-date' | 'epoch-ms' | 'unknown'; source?: 'http-retry-after' | 'platform-body' | 'local-advisory' };
  facts?: {
    loginWall?: boolean;
    challenge?: boolean;
    captcha?: boolean;
    verificationRequired?: boolean;
    permissionDenied?: boolean;
    accountLocked?: boolean;
    rateLimitMessage?: boolean;
    emptyShell?: boolean;
    contentPresent?: boolean;
    networkFailure?: boolean;
    parseFailure?: boolean;
    titleContainsVerificationWord?: boolean;
  };
  liveProbe?: 'logged_in' | 'logged_out' | 'unknown';
}

export interface RiskClassification {
  rulesVersion: string;
  platform: MessagePlatform;
  category: RiskCategory;
  action: string;
  scope: 'none' | 'target' | 'quota-scope' | 'identity';
  stopNewRequests: boolean;
  identityEffect: 'none' | 'stop-use' | 'unknown';
  humanAction: null | 'login' | 'verify' | 'review-lock' | 'report-scope';
  wait: null | { source: string; unit: string; observedAt: string; earliestRetryAt: string | null; seconds: number | null; known: boolean };
  evidence: Array<{ ruleId: string; status: RiskRule['status']; source: string }>;
  facts: Record<string, unknown>;
  notes: string[];
}

export function parseRetryAfter(observation: Pick<RiskObservation, 'observedAt' | 'retryAfter'>): RiskClassification['wait'] {
  const raw = observation.retryAfter;
  if (!raw) return null;
  const source = raw.source ?? 'http-retry-after';
  const observedAt = observation.observedAt;
  let seconds: number | null = null;
  let earliest: string | null = null;
  if (raw.unit === 'seconds') {
    const value = typeof raw.value === 'number' ? raw.value : Number.parseInt(String(raw.value), 10);
    if (Number.isFinite(value) && value >= 0 && String(raw.value).trim() !== '' && /^\d+$/.test(String(raw.value).trim())) seconds = value;
  } else if (raw.unit === 'http-date') {
    const value = Date.parse(String(raw.value));
    if (!Number.isNaN(value)) { seconds = Math.max(0, Math.ceil((value - Date.parse(observedAt)) / 1000)); earliest = new Date(value).toISOString(); }
  } else if (raw.unit === 'epoch-ms') {
    const value = Number(raw.value);
    if (value >= 0 && Number.isFinite(new Date(value).getTime())) { seconds = Math.max(0, Math.ceil((value - Date.parse(observedAt)) / 1000)); earliest = new Date(value).toISOString(); }
  }
  if (seconds !== null && earliest === null) {
    const date = new Date(Date.parse(observedAt) + seconds * 1000);
    if (Number.isFinite(date.getTime())) earliest = date.toISOString();
  }
  const known = earliest !== null && seconds !== null && Number.isFinite(seconds) && seconds >= 0;
  return { source, unit: raw.unit, observedAt, earliestRetryAt: known ? earliest : null, seconds: known ? seconds : null, known };
}

export function retryAfterHeader(raw: string | undefined, now = Date.now()): { retryAt?: number; retryAfterMs?: number } {
  const value = raw?.trim();
  if (!value || value.length > 128) return {};
  const observedAt = new Date(now).toISOString();
  const unit = /^\d+$/.test(value) ? 'seconds' : 'http-date';
  if (unit === 'http-date' && !/^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(value)) return {};
  const wait = parseRetryAfter({ observedAt, retryAfter: { value, unit } });
  if (!wait?.earliestRetryAt) return {};
  const retryAt = Date.parse(wait.earliestRetryAt);
  return { retryAt, retryAfterMs: Math.max(0, retryAt - now) };
}

function validIso(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 64 && !Number.isNaN(Date.parse(value));
}

export function classifyRisk(input: RiskObservation): RiskClassification {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new AppError('invalid_argument', '观察输入必须是对象');
  const allowed = new Set(['platform', 'observedAt', 'identity', 'target', 'httpStatus', 'retryAfter', 'facts', 'liveProbe']);
  if (Object.keys(input).some(key => !allowed.has(key))) throw new AppError('invalid_argument', '观察输入包含未声明字段');
  const platform = input.platform as MessagePlatform;
  if (typeof input.platform !== 'string' || !(MESSAGE_PLATFORMS as readonly string[]).includes(platform)) throw new AppError('unsupported', '未知平台: ' + String(input.platform));
  if (!validIso(input.observedAt)) throw new AppError('invalid_argument', 'observedAt 必须为 ISO 时间');
  if (input.identity !== undefined && input.identity !== 'anonymous' && input.identity !== 'managed') throw new AppError('invalid_argument', 'identity 仅支持 anonymous/managed');
  if (input.liveProbe !== undefined && !['logged_in', 'logged_out', 'unknown'].includes(input.liveProbe)) throw new AppError('invalid_argument', 'liveProbe 仅支持 logged_in/logged_out/unknown');
  if (input.httpStatus !== undefined && (!Number.isSafeInteger(input.httpStatus) || input.httpStatus < 100 || input.httpStatus > 599)) throw new AppError('invalid_argument', 'httpStatus 必须为 100..599 的安全整数');
  const facts = input.facts ?? {};
  if (!facts || typeof facts !== 'object' || Array.isArray(facts)) throw new AppError('invalid_argument', 'facts 必须是对象');
  const knownFacts = new Set(['loginWall', 'challenge', 'captcha', 'verificationRequired', 'permissionDenied', 'accountLocked', 'rateLimitMessage', 'emptyShell', 'contentPresent', 'networkFailure', 'parseFailure', 'titleContainsVerificationWord']);
  for (const [key, value] of Object.entries(facts)) {
    if (!knownFacts.has(key)) throw new AppError('invalid_argument', 'facts 包含未声明字段: ' + key);
    if (typeof value !== 'boolean') throw new AppError('invalid_argument', 'facts.' + key + ' 必须是布尔值');
  }
  if (input.retryAfter !== undefined) {
    const retry = input.retryAfter;
    if (!retry || typeof retry !== 'object' || Array.isArray(retry) || Object.keys(retry).some(key => !['value', 'unit', 'source'].includes(key))) throw new AppError('invalid_argument', 'retryAfter 仅支持 value/unit/source');
    if (!['seconds', 'http-date', 'epoch-ms', 'unknown'].includes(retry.unit)) throw new AppError('invalid_argument', 'retryAfter.unit 仅支持 seconds/http-date/epoch-ms/unknown');
    if (retry.source !== undefined && !['http-retry-after', 'platform-body', 'local-advisory'].includes(retry.source)) throw new AppError('invalid_argument', 'retryAfter.source 仅支持 http-retry-after/platform-body/local-advisory');
    if (retry.unit !== 'unknown' && (typeof retry.value !== 'number' && typeof retry.value !== 'string')) throw new AppError('invalid_argument', 'retryAfter.value 必须是数字或字符串');
  }
  if (input.target !== undefined) {
    if (!input.target || typeof input.target !== 'object' || Array.isArray(input.target) || Object.keys(input.target).some(key => !['url', 'operation', 'query', 'parent'].includes(key))) throw new AppError('invalid_argument', 'target 仅支持 url/operation/query/parent');
    for (const [key, value] of Object.entries(input.target)) if (value !== undefined && (typeof value !== 'string' || value.length > 2_048)) throw new AppError('invalid_argument', 'target.' + key + ' 必须是不超过 2048 字符的字符串');
  }
  const evidence = new Map<string, { ruleId: string; status: RiskRule['status']; source: string }>();
  const addEvidence = (ruleId: string) => {
    const rule = withIds(platform).find(item => item.id === ruleId);
    if (rule) evidence.set(rule.id, { ruleId: rule.id, status: rule.status, source: rule.source });
  };
  const build = (category: RiskCategory, action: string, options: Partial<Omit<RiskClassification, 'rulesVersion' | 'platform' | 'category' | 'action' | 'evidence' | 'facts'>> = {}): RiskClassification => {
    const rules = withIds(platform);
    return {
      rulesVersion: RISK_RULES_VERSION,
      platform,
      category,
      action,
      scope: options.scope ?? 'target',
      stopNewRequests: options.stopNewRequests ?? false,
      identityEffect: options.identityEffect ?? 'none',
      humanAction: options.humanAction ?? null,
      wait: options.wait ?? null,
      evidence: [...evidence.values()],
      facts: { ...facts, ...(input.httpStatus !== undefined ? { httpStatus: input.httpStatus } : {}), ...(input.liveProbe ? { liveProbe: input.liveProbe } : {}) },
      notes: options.notes ?? [],
    };
  };
  if (facts.contentPresent) {
    addEvidence('universal.verification.no-keyword-inference');
    return build('ok', '按原任务交付已取得的目标内容；标题或正文含挑战词不单独触发人工', {
      scope: 'none',
      notes: facts.challenge || facts.captcha || facts.verificationRequired ? ['页面出现检查控件但已取得原目标内容，记为平台自行放行，不记为人或模型答题。'] : [],
    });
  }
  if (facts.accountLocked) {
    addEvidence('universal.account.lock');
    return build('account_locked', '停止受影响账号的自动操作并报告安全锁；不尝试绕过', { scope: 'identity', stopNewRequests: true, identityEffect: 'stop-use', humanAction: 'review-lock' });
  }
  if (facts.verificationRequired || facts.challenge || facts.captcha) {
    addEvidence('universal.verification.explicit');
    return build('verification_required', '返回受阻入口和所需人工动作；仅在显式人工模式中由本人操作，不代答、不重放挑战令牌', { stopNewRequests: true, humanAction: 'verify', notes: ['标题/正文含“验证码”本身不触发此分类。'] });
  }
  if (input.liveProbe === 'logged_out') {
    addEvidence('universal.auth.positive-evidence');
    return build('login_required', '已证平台登出；提示受管登录，旧引用按各自契约失效', { scope: 'identity', stopNewRequests: true, identityEffect: 'stop-use', humanAction: 'login' });
  }
  if (facts.loginWall) {
    addEvidence('universal.auth.positive-evidence');
    return build('login_required', '所选入口返回登录墙；提示登录或改用获准入口，不推断账号失效', { stopNewRequests: true, identityEffect: 'unknown', humanAction: 'login' });
  }
  if (facts.rateLimitMessage || input.httpStatus === 429) {
    addEvidence('universal.rate-limit.retry-after');
    const wait = parseRetryAfter(input);
    return build('rate_limited', wait?.known ? '停止相应范围的新请求并回报最早可再试时间；到期后由调用方决定是否重试' : '停止相应范围的新请求；等待值缺失或无效，记为未知', {
      scope: 'quota-scope', stopNewRequests: true, wait,
      notes: [input.retryAfter?.source === 'local-advisory' ? '本地建议不是平台等待值。' : '只共享已证配额范围内的等待信息。'],
    });
  }
  if (facts.permissionDenied) {
    addEvidence('universal.unknown.plain-403');
    return build('permission_limited', '报告实际权限或栏目范围；不撤销仍有效的账号身份', { scope: 'target', humanAction: 'report-scope', notes: ['普通 403 未提供权限证据时保留 unknown。'] });
  }
  if (facts.networkFailure) {
    addEvidence('universal.unknown.plain-403');
    return build('network_error', '按既有网络错误类别报告并保留目标和阶段；不据此注销或重新登录', {});
  }
  if (facts.parseFailure) {
    addEvidence('universal.unknown.plain-403');
    return build('parse_failed', '保留实际响应并按解析失败报告；缺样本时记未知', {});
  }
  if (facts.emptyShell || facts.titleContainsVerificationWord || input.httpStatus === 403) {
    addEvidence('universal.unknown.plain-403');
    addEvidence('universal.verification.no-keyword-inference');
    return build('unknown', '保留目标、阶段和实际响应；空结果需同目标业务批次正向依据，不提示登录或人工核验', { notes: ['200 空壳、普通 403 与挑战词均不构成登录失效或核验要求。'] });
  }
  return build('unknown', '证据不足，保留实际响应与未知；不推断账号、栏目或平台状态', {});
}
