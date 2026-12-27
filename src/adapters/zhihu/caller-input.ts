import { createHash } from 'node:crypto';
import { z } from 'zod';
import { AppError } from '../../core/errors.js';

/** Shared producer/consumer ceiling for page-owned response URL strings (UTF-16 characters). */
export const ZHIHU_RESPONSE_URL_MAX_CHARS = 8192;
export const ZHIHU_INPUT_LIMITS = Object.freeze({ bytes: 2 * 1024 * 1024, depth: 32, nodes: 50_000, actions: 32, positions: 1000, timeoutMs: 90_000 });
const opaqueId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
export const zhihuCallerSessionSchema = z.object({ kind: z.enum(['anonymous', 'authorized']), id: opaqueId, generation: opaqueId }).strict();
export type ZhihuCallerSession = z.infer<typeof zhihuCallerSessionSchema>;
const legacyCallerPageSchema = z.object({
  schemaVersion: z.literal(1),
  execution: z.literal('caller-local-browser'),
  pageUrl: z.string().min(1).max(2048),
  collectedAt: z.string().datetime({ offset: true }),
  httpStatus: z.number().int().min(100).max(599),
  actions: z.array(z.object({
    kind: z.enum(['navigate', 'click', 'scroll', 'wait', 'read', 'fill', 'press']),
    at: z.string().datetime({ offset: true }),
    target: z.string().min(1).max(1024).optional(),
  }).strict()).min(1).max(ZHIHU_INPUT_LIMITS.actions),
  representation: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('page_state'), value: z.unknown() }).strict(),
    z.object({ kind: z.literal('html'), value: z.string() }).strict(),
    z.object({ kind: z.literal('page_response'), responseUrl: z.string().min(1).max(ZHIHU_RESPONSE_URL_MAX_CHARS), value: z.unknown() }).strict(),
  ]),
}).strict();
const nativeIdSchema=z.string().regex(/^[1-9][0-9]{0,19}$/);
const exactCount=z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const documentObservation=z.object({url:z.string().min(1).max(8192),status:z.number().int().min(100).max(599),observedAt:z.string().datetime({offset:true})}).strict();
export const zhihuDomValueSchema=z.object({
  subject:z.object({kind:z.enum(['question','answer','article']),nativeId:nativeIdSchema,questionId:nativeIdSchema.optional()}).strict().superRefine((s,ctx)=>{if(s.kind==='answer'&&!s.questionId)ctx.addIssue({code:'custom',message:'answer DOM subject requires its native questionId'});if(s.kind!=='answer'&&s.questionId!==undefined)ctx.addIssue({code:'custom',message:'questionId is only valid for an answer subject'});}),
  text:z.string(),title:z.string().max(2048).optional(),
  links:z.array(z.object({href:z.string().min(1).max(8192),text:z.string().optional()}).strict()).max(1000).optional(),
  media:z.array(z.object({type:z.enum(['image','video','unknown']),url:z.string().min(1).max(8192),role:z.enum(['body','cover','decoration']),nativeId:z.string().min(1).max(128).optional()}).strict()).max(1000).optional(),
  readMetadata:z.object({author:z.string().max(256).optional(),publishedAt:z.string().datetime({offset:true}).optional(),stats:z.object({play:exactCount.optional(),like:exactCount.optional(),favorite:exactCount.optional(),share:exactCount.optional(),reply:exactCount.optional()}).strict().optional()}).strict().optional(),
  observation:z.object({binding:z.enum(['canonical-question-url-title-unique-richtext','literal-answer-id-and-parent','canonical-article-title-unique-richtext']).optional(),normalFreeVisible:z.boolean().optional(),clipped:z.boolean().optional(),restricted:z.boolean().optional(),freeExpanded:z.boolean().optional(),document:documentObservation.optional()}).strict().optional(),
}).strict();
const domCallerPageSchema=legacyCallerPageSchema.omit({httpStatus:true,representation:true}).extend({httpStatus:z.number().int().min(100).max(599).optional(),representation:z.object({kind:z.literal('dom'),value:zhihuDomValueSchema}).strict()}).strict().superRefine((page,ctx)=>{
  const doc=page.representation.value.observation?.document;
  if(doc&&(doc.url!==page.pageUrl||Date.parse(doc.observedAt)>Date.parse(page.collectedAt)))ctx.addIssue({code:'custom',message:'DOM document fact must identify this page and precede capture'});
  if(page.httpStatus!==undefined&&(!doc||doc.status!==page.httpStatus))ctx.addIssue({code:'custom',message:'DOM cannot invent HTTP status; supply an explicit matching document fact or omit'});
});
export type ZhihuDomValue = z.infer<typeof zhihuDomValueSchema>;
export const zhihuCallerPageSchema=z.union([legacyCallerPageSchema,domCallerPageSchema]);
export type ZhihuCallerPage = z.infer<typeof zhihuCallerPageSchema>;

/** Bounded JSON data only: never execute page text, getters, toJSON or scripts. */
export function boundedZhihuJson(value: unknown, check: () => void = () => {}): unknown {
  let nodes = 0, bytes = 0;
  const seen = new Set<object>();
  const add = (size: number) => { bytes += size; if (bytes > ZHIHU_INPUT_LIMITS.bytes) throw new AppError('invalid_argument', 'callerPage 超过 2 MiB JSON 上限'); };
  function visit(item: unknown, depth: number): unknown {
    check();
    if (++nodes > ZHIHU_INPUT_LIMITS.nodes || depth > ZHIHU_INPUT_LIMITS.depth) throw new AppError('invalid_argument', 'callerPage 超过 JSON 节点或深度上限');
    if (item === null || typeof item === 'string' || typeof item === 'boolean' || typeof item === 'number' && Number.isFinite(item) && !Object.is(item, -0)) {
      // Reject large individual strings before JSON escaping allocates a second copy.
      if (typeof item === 'string' && Buffer.byteLength(item) > ZHIHU_INPUT_LIMITS.bytes) throw new AppError('invalid_argument', 'callerPage 超过 2 MiB JSON 上限');
      add(Buffer.byteLength(JSON.stringify(item))); return item;
    }
    if (!item || typeof item !== 'object' || seen.has(item)) throw new AppError('invalid_argument', 'callerPage 必须是无循环、无损 JSON 数据');
    const keys = Reflect.ownKeys(item);
    if (keys.length > ZHIHU_INPUT_LIMITS.nodes) throw new AppError('invalid_argument', 'callerPage 超过 JSON 节点上限');
    seen.add(item);
    let result: unknown;
    if (Array.isArray(item)) {
      if (keys.length !== item.length + 1) throw new AppError('invalid_argument', 'callerPage 不接受稀疏数组或额外属性');
      const array: unknown[] = [];
      for (let index = 0; index < item.length; index++) {
        const d = Object.getOwnPropertyDescriptor(item, String(index));
        if (!d || !d.enumerable || !('value' in d)) throw new AppError('invalid_argument', 'callerPage 不接受访问器或稀疏数组');
        array.push(visit(d.value, depth + 1));
      }
      result = array;
      add(2 + item.length);
    } else {
      const proto = Object.getPrototypeOf(item);
      if (proto !== Object.prototype && proto !== null) throw new AppError('invalid_argument', 'callerPage 不接受非 JSON 对象');
      const entries: [string, unknown][] = [];
      for (const key of keys) {
        const d = Object.getOwnPropertyDescriptor(item, key);
        if (typeof key !== 'string' || !d || !d.enumerable || !('value' in d)) throw new AppError('invalid_argument', 'callerPage 不接受访问器或隐藏属性');
        add(Buffer.byteLength(JSON.stringify(key)) + 2); entries.push([key, visit(d.value, depth + 1)]);
      }
      add(2); result = Object.fromEntries(entries);
    }
    seen.delete(item); return result;
  }
  return visit(value, 0);
}

export function parseZhihuCallerPage(input: unknown, check: () => void = () => {}, now = Date.now()): ZhihuCallerPage {
  const parsed = zhihuCallerPageSchema.safeParse(boundedZhihuJson(input, check));
  if (!parsed.success) throw new AppError('invalid_argument', 'callerPage 不符合有界页面输入 schema', { hint: '仅接受已支持的内联page_state/html、带representation.responseUrl的page_response或严格主体DOM投影、最终pageUrl、ISO采集时间及1..32动作数据；旧表示必须真实HTTP观察，DOM未知时省略；不接受路径、Cookie或执行脚本' });
  const page = parsed.data;
  const collected = Date.parse(page.collectedAt);
  if (collected > now + 60_000) throw new AppError('invalid_argument', 'callerPage 采集时间在未来');
  let previous = -Infinity;
  for (const action of page.actions) {
    const at = Date.parse(action.at);
    if (at < previous || at > collected) throw new AppError('invalid_argument', 'callerPage 动作时间必须有序且不晚于采集时间');
    previous = at;
  }
  return page;
}

/** Deliberately no credential or platform-identity verification claim. */
export function zhihuCallerBinding(session: ZhihuCallerSession): string {
  return 'caller-input:' + session.kind + ':' + createHash('sha256').update(JSON.stringify(session)).digest('hex');
}
