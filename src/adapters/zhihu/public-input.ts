import { AppError } from '../../core/errors.js';

export type ZhihuContentOperation = 'search' | 'list' | 'detail' | 'resolve_media' | 'comments';
/** The new optional input is never silently consumed by other platforms/primitives. */
export function assertCallerPageTarget(input: Record<string, unknown>, operation: ZhihuContentOperation): void {
  const list = input.platform === 'zhihu' && input.contractVersion === 2 && operation === 'list' && input.surface === 'explore';
  const search = input.platform === 'zhihu' && input.contractVersion === 2 && operation === 'search' && input.paginationMode === 'cursor' && Object.hasOwn(input, 'callerSession');
  const entity = input.platform === 'zhihu' && input.contractVersion === 2 && ['detail', 'resolve_media'].includes(operation) && Object.hasOwn(input, 'callerSession');
  const comments = input.platform === 'zhihu' && input.contractVersion === 2 && operation === 'comments' && Object.hasOwn(input, 'callerSession');
  if (Object.hasOwn(input, 'callerPage') && !list && !search && !entity && !comments) throw new AppError('unsupported', 'callerPage仅支持明确知乎v2 explore列表、cursor搜索或已证实体/评论输入');
  if (Object.hasOwn(input, 'callerSession') && !search && !entity && !comments) throw new AppError('unsupported', '顶层callerSession仅支持知乎v2/cursor搜索或已证实体/评论声明；其它原语不消费');
}
/** Local adapter-specific preflight; shared non-B platform gates are coordinated separately. */
export function assertZhihuInput(input: Record<string, unknown>, operation: ZhihuContentOperation): void {
  assertCallerPageTarget(input, operation);
  if (input.platform !== 'zhihu') return;
  if (input.contractVersion !== 2) throw new AppError('unsupported', '知乎内容需要显式 contractVersion: 2');
  if (operation === 'search' && input.paginationMode !== 'cursor') throw new AppError('unsupported', '知乎搜索需要 paginationMode: cursor，显式提交调用方搜索原料');
  const fields: Record<ZhihuContentOperation, string[]> = {
    search: ['keyword', 'limit', 'paginationMode', 'cursor', 'filters', 'callerSession', 'callerPage'],
    list: ['surface', 'limit', 'cursor', 'parameters', 'callerPage'],
    detail: ['id', 'callerSession', 'callerPage'], resolve_media: ['id', 'callerSession', 'callerPage'], comments: ['id', 'parent', 'limit', 'cursor', 'callerSession', 'callerPage'],
  };
  const allowed = new Set(['platform', 'contractVersion', 'preset', 'timeout_ms', ...fields[operation]]);
  if (Object.keys(input).some(key => !allowed.has(key))) throw new AppError('invalid_argument', '知乎当前原语不接受旧参数或未知字段');
}
