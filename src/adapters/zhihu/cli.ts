import type { Readable } from 'node:stream';
import { AppError } from '../../core/errors.js';
import { Deadline } from '../../core/deadline.js';
import type { CallOptions, TimeoutPreset } from '../../core/types.js';
import { ZHIHU_INPUT_LIMITS, zhihuCallerSessionSchema } from './caller-input.js';
import { readZhihuCallerSearch } from './caller-search.js';
import { readZhihuCallerComments } from './caller-comments.js';
import { readZhihuCallerDetail, readZhihuCallerMedia } from './caller-entity.js';
import { parseZhihuInput } from './refs.js';
import { revokeZhihuCallerScope } from './caller-scope.js';
import { readZhihuCallerList, zhihuTimeoutMs } from './caller-page.js';

function parseJson(raw: string, label: string): unknown {
  if (Buffer.byteLength(raw) > ZHIHU_INPUT_LIMITS.bytes) throw new AppError('invalid_argument', label + ' 超过 2 MiB 上限');
  try { return JSON.parse(raw); } catch { throw new AppError('invalid_argument', label + ' 必须是内联合法 JSON；不接受本机路径'); }
}

/** stdin is a bounded data channel, not a file/path or executable source. */
export async function readZhihuCallerArgument(raw: string, options: CallOptions, deadline: Deadline, stream: Readable = process.stdin): Promise<unknown> {
  deadline.remaining();
  if (options.signal?.aborted) throw new AppError('timeout', '知乎输入已取消');
  if (raw !== '-') return parseJson(raw, '--caller-page');
  const text = await new Promise<string>((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    const cleanup = () => { clearTimeout(timer); stream.removeListener('data', data); stream.removeListener('end', end); stream.removeListener('error', fail); options.signal?.removeEventListener('abort', cancel); stream.pause(); };
    const fail = (error: unknown) => { cleanup(); reject(error instanceof AppError ? error : new AppError('invalid_argument', '无法读取 callerPage stdin')); };
    const cancel = () => fail(new AppError('timeout', '知乎 callerPage stdin 已取消'));
    const data = (chunk: Buffer | string) => {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk); size += bytes.length;
      if (size > ZHIHU_INPUT_LIMITS.bytes) { fail(new AppError('invalid_argument', 'callerPage stdin 超过 2 MiB 上限')); return; }
      chunks.push(bytes);
    };
    const end = () => {
      cleanup();
      try { resolve(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))); }
      catch { reject(new AppError('invalid_argument', 'callerPage stdin 必须是有效 UTF-8')); }
    };
    const timer = setTimeout(() => fail(new AppError('timeout', '等待 callerPage stdin 超时')), deadline.remaining());
    stream.on('data', data); stream.once('end', end); stream.once('error', fail); options.signal?.addEventListener('abort', cancel, { once: true });
    if (options.signal?.aborted) cancel();
    else if (stream.readableEnded) end();
  });
  deadline.remaining();
  return parseJson(text, 'callerPage stdin');
}

/** Isolated new command path; does not alter B站/X budget or argument behavior. */
export async function runZhihuContentCLI(command: string, values: Record<string, string | undefined>, rest: string[]) {
  if (values['contract-version'] !== '2') throw new AppError('unsupported', '知乎内容需要显式 --contract-version 2');
  if (command === 'detail' || command === 'sources') return runZhihuEntityCLI(command, values, rest);
  if (command === 'comments') return runZhihuCommentsCLI(values, rest);
  const search = command === 'search';
  if (search && values['pagination-mode'] !== 'cursor') throw new AppError('unsupported', '知乎搜索需要 --pagination-mode cursor');
  if (!search && command !== 'list') throw new AppError('unsupported', '知乎当前原语未交付生产解析，不会启动浏览器；实体仅接明确已证caller输入');
  const common = ['platform','contract-version','caller-page','limit','cursor','cursor-file','preset','timeout'];
  const allowed = new Set([...common, ...(search ? ['caller-session','pagination-mode','filters'] : ['surface','parameters'])]);
  if (Object.keys(values).some(key => !allowed.has(key)) || !search && rest.length) throw new AppError('invalid_argument', '知乎原语不接受旧参数或未知选项');
  if (values['cursor-file'] !== undefined) throw new AppError('invalid_argument', '知乎caller-input只接受内联--cursor，不读取cursor-file路径');
  if (!search && values.surface !== 'explore') throw new AppError('unsupported', '知乎列表仅支持已取证explore，不读取其它入口stdin');
  const keyword = rest.join(' ');
  if (search && (!keyword.trim() || keyword.length > 1024)) throw new AppError('invalid_argument', '知乎搜索需要1..1024字符非空keyword');
  const preset = values.preset;
  if (preset !== undefined && !['fast','balanced','patient'].includes(preset)) throw new AppError('invalid_argument', '未知知乎时延预设');
  if (values.timeout !== undefined && !values.timeout.trim()) throw new AppError('invalid_argument', '知乎--timeout必须为有限正数');
  const options: CallOptions = {...(preset ? {preset:preset as TimeoutPreset} : {}),...(values.timeout === undefined ? {} : {timeoutMs:Number(values.timeout)})};
  const deadline = new Deadline(zhihuTimeoutMs(options)), controller = new AbortController();options.signal=controller.signal;
  const cancel=()=>controller.abort();process.on('SIGINT',cancel);process.on('SIGTERM',cancel);
  try {
    const limit=values.limit===undefined?undefined:Number(values.limit);
    if(values.limit!==undefined&&(!values.limit.trim()||!Number.isSafeInteger(limit)||limit!<1||limit!>1000))throw new AppError('invalid_argument','知乎--limit必须为1..1000安全整数');
    if(values.cursor!==undefined&&!values.cursor.trim())throw new AppError('invalid_argument','知乎--cursor必须非空');
    if(!search&&values.cursor!==undefined&&values['caller-page']!==undefined)throw new AppError('invalid_argument','列表余项不接受新callerPage');
    const parameters=values.parameters===undefined?undefined:parseJson(values.parameters,'--parameters') as Record<string,unknown>;
    let declared: unknown;let filters: Record<string,unknown>|undefined;
    if(search){
      if(values['caller-session']===undefined||values['caller-session']==='-')throw new AppError('invalid_argument','知乎搜索--caller-session必须内联JSON，不接受路径或第二stdin');
      declared=parseJson(values['caller-session'],'--caller-session');
      if(!zhihuCallerSessionSchema.safeParse(declared).success)throw new AppError('invalid_argument','知乎搜索callerSession只能是kind/id/generation非凭据声明');
      if(values.filters!==undefined){const parsed=parseJson(values.filters,'--filters');if(!parsed||typeof parsed!=='object'||Array.isArray(parsed)||Object.keys(parsed).length)throw new AppError('unsupported','知乎搜索仅支持已取证默认综合入口，无额外filters');filters=parsed as Record<string,unknown>;}
    }
    const callerPage=values['caller-page']===undefined?undefined:await readZhihuCallerArgument(values['caller-page'],options,deadline);
    if(search)return await readZhihuCallerSearch({keyword,paginationMode:'cursor',callerSession:declared,...(filters===undefined?{}:{filters}),...(callerPage===undefined?{}:{callerPage}),...(limit===undefined?{}:{limit}),...(values.cursor===undefined?{}:{cursor:values.cursor}),...options},{deadline});
    return await readZhihuCallerList({surface:values.surface??'',...(parameters===undefined?{}:{parameters}),...(callerPage===undefined?{}:{callerPage}),...(limit===undefined?{}:{limit}),...(values.cursor===undefined?{}:{cursor:values.cursor}),...options},{deadline});
  } finally {process.removeListener('SIGINT',cancel);process.removeListener('SIGTERM',cancel);}
}

async function runZhihuEntityCLI(command: 'detail' | 'sources', values: Record<string, string | undefined>, rest: string[]) {
  const allowed = new Set(['platform', 'contract-version', 'caller-session', 'caller-page', 'preset', 'timeout']);
  if (Object.keys(values).some(key => !allowed.has(key)) || rest.length !== 1) throw new AppError('invalid_argument', '知乎实体只接受单一明确目标及证据/预算，不接受cursor/旧参数/其它路径');
  const ref = { platform: 'zhihu', id: rest[0]! }, target = parseZhihuInput(ref);
  if (command === 'sources' && target.kind !== 'article') throw new AppError('unsupported', '知乎媒体当前仅已证article原生cover，不读取其它类型stdin');
  if (values['caller-session'] === undefined || values['caller-session'] === '-') throw new AppError('invalid_argument', '--caller-session必须是内联kind/id/generation声明，不接受文件路径或第二stdin');
  const declared = parseJson(values['caller-session'], '--caller-session');
  if (!zhihuCallerSessionSchema.safeParse(declared).success) throw new AppError('invalid_argument', '实体callerSession只接受非凭据kind/id/generation');
  const preset = values.preset;
  if (preset !== undefined && !['fast', 'balanced', 'patient'].includes(preset)) throw new AppError('invalid_argument', '未知知乎时延预设');
  if (values.timeout !== undefined && !values.timeout.trim()) throw new AppError('invalid_argument', '--timeout必须为有限正数');
  if (values['caller-page'] === undefined) throw new AppError('invalid_argument', '知乎实体必须显式--caller-page，不自动访问页面');
  const options: CallOptions = { ...(preset ? { preset: preset as TimeoutPreset } : {}), ...(values.timeout === undefined ? {} : { timeoutMs: Number(values.timeout) }) };
  const deadline = new Deadline(zhihuTimeoutMs(options)), controller = new AbortController(); options.signal = controller.signal;
  const cancel = () => controller.abort(); process.on('SIGINT', cancel); process.on('SIGTERM', cancel);
  try {
    const callerPage = await readZhihuCallerArgument(values['caller-page'], options, deadline);
    const input = { ...options, callerSession: declared, callerPage };
    return command === 'detail' ? await readZhihuCallerDetail(ref, input, { deadline }) : await readZhihuCallerMedia(ref, input, { deadline });
  } finally { process.removeListener('SIGINT', cancel); process.removeListener('SIGTERM', cancel); }
}

/** Same bounded JSON/stdin channel; Q-root native next is signed cursor + a new page. */
async function runZhihuCommentsCLI(values: Record<string, string | undefined>, rest: string[]) {
  const allowed = new Set(['platform', 'contract-version', 'caller-session', 'caller-page', 'parent', 'parent-root', 'limit', 'cursor', 'preset', 'timeout']);
  if (values.platform !== 'zhihu' || rest.length !== 1 || Object.keys(values).some(key => !allowed.has(key))) throw new AppError('invalid_argument', '知乎评论只接受单一内容、parent及内联证据/游标/预算，不读文件路径');
  const ref = { platform: 'zhihu', id: rest[0]! }, target = parseZhihuInput(ref);
  if (values.parent !== undefined && (!/^[1-9][0-9]{0,19}$/.test(values.parent))) throw new AppError('invalid_argument', '--parent必须是原生数字字符串，不接受JSON或路径');
  if (values['parent-root'] !== undefined && (!/^[1-9][0-9]{0,19}$/.test(values['parent-root']) || values.parent === undefined)) throw new AppError('invalid_argument', '--parent-root必须是原生数字字符串且只能与--parent同用');
  if (values['parent-root'] !== undefined && target.kind !== 'question') throw new AppError('unsupported', '非根父目前仅支持已验证的问题线程');
  // Q-root native next may carry cursor + a new page; readZhihuCallerComments validates the signed next and rejects snapshot remainder + page.
  if (values['caller-session'] === undefined || values['caller-session'] === '-') throw new AppError('invalid_argument', '--caller-session必须是内联声明，不读文件或第二stdin');
  const declared = parseJson(values['caller-session'], '--caller-session');
  if (!zhihuCallerSessionSchema.safeParse(declared).success) throw new AppError('invalid_argument', '评论callerSession只接受非凭据kind/id/generation');
  const preset = values.preset;
  if (preset !== undefined && !['fast', 'balanced', 'patient'].includes(preset)) throw new AppError('invalid_argument', '未知知乎时延预设');
  if (values.timeout !== undefined && !values.timeout.trim()) throw new AppError('invalid_argument', '--timeout必须为有限正数');
  const limit = values.limit === undefined ? undefined : Number(values.limit);
  if (limit !== undefined && (!values.limit!.trim() || !Number.isSafeInteger(limit) || limit < 1 || limit > 1000)) throw new AppError('invalid_argument', '--limit必须为1..1000安全整数');
  if (values.cursor !== undefined && !values.cursor.trim()) throw new AppError('invalid_argument', '--cursor必须非空');
  const options: CallOptions = { ...(preset ? { preset: preset as TimeoutPreset } : {}), ...(values.timeout === undefined ? {} : { timeoutMs: Number(values.timeout) }) };
  const deadline = new Deadline(zhihuTimeoutMs(options)), controller = new AbortController(); options.signal = controller.signal;
  const cancel = () => controller.abort(); process.on('SIGINT', cancel); process.on('SIGTERM', cancel);
  try {
    const callerPage = values['caller-page'] === undefined ? undefined : await readZhihuCallerArgument(values['caller-page'], options, deadline);
    return await readZhihuCallerComments(ref, { ...options, callerSession: declared, ...(callerPage === undefined ? {} : { callerPage }), ...(values.parent === undefined ? {} : { parent: { platform: 'zhihu', id: values.parent, content: target.ref, ...(values['parent-root'] === undefined ? {} : { parent: { platform: 'zhihu', id: values['parent-root'], content: target.ref } }) } }), ...(limit === undefined ? {} : { limit }), ...(values.cursor === undefined ? {} : { cursor: values.cursor }) }, { deadline });
  } finally { process.removeListener('SIGINT', cancel); process.removeListener('SIGTERM', cancel); }
}

/** Explicit data control, deliberately separate from account revocation and content stdin. */
export async function runZhihuScopeCLI(values: Record<string, string | undefined>, rest: string[]) {
  if (values.platform !== 'zhihu' || values['contract-version'] !== '2') throw new AppError('unsupported', '数据域控制需要明确--platform zhihu --contract-version 2，不注销平台账号');
  const allowed = new Set(['platform', 'contract-version', 'caller-session', 'reason', 'preset', 'timeout']);
  if (rest.length || Object.keys(values).some(key => !allowed.has(key))) throw new AppError('invalid_argument', '数据域控制不接受内容、callerPage、stdin、路径或未知参数');
  if (values['caller-session'] === undefined || values['caller-session'] === '-') throw new AppError('invalid_argument', '--caller-session必须为内联非凭据JSON，不读文件或stdin');
  const declared = parseJson(values['caller-session'], '--caller-session');
  const preset = values.preset;
  if (preset !== undefined && !['fast', 'balanced', 'patient'].includes(preset)) throw new AppError('invalid_argument', '未知数据域预算预设');
  if (values.timeout !== undefined && !values.timeout.trim()) throw new AppError('invalid_argument', '--timeout必须是有限正数');
  const options: CallOptions = { ...(preset ? { preset: preset as TimeoutPreset } : {}), ...(values.timeout === undefined ? {} : { timeoutMs: Number(values.timeout) }) };
  const deadline = new Deadline(zhihuTimeoutMs(options)), controller = new AbortController(); options.signal = controller.signal;
  const cancel = () => controller.abort(); process.on('SIGINT', cancel); process.on('SIGTERM', cancel);
  try { return await revokeZhihuCallerScope({ platform: 'zhihu', contractVersion: 2, callerSession: declared, ...(values.reason === undefined ? {} : { reason: values.reason }) }, options, { deadline }); }
  finally { process.removeListener('SIGINT', cancel); process.removeListener('SIGTERM', cancel); }
}
