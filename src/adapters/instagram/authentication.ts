import type { AuthenticationStrategy } from '../../core/authentication.js';
import { AppError } from '../../core/errors.js';

/** 通用交互登录/主动probe仍未接入；此stub不描述另行安装的关键词读策略。
 * 已配置managed reader的本地绑定观察使用同一verified inspector，不能用本stub
 * 推断其已保存代次无效，也不把保存材料存在当作实时登录。 */
export type InstagramSession = never;

export const INSTAGRAM_UNBLOCKED_BY =
  '恢复条件见 docs/f07f-instagram-method-evidence.md：关键词搜索可选择已有受管default代次，但默认公开search与通用人工登录/主动probe分别按已验证程度声明；指定父回复先取得正常页面可证父链与展开响应，不把匿名样本缺失推断成必须登录；授权路径另需身份探测与代次绑定，未获证前保持未实现';

function unavailable(operation: string): AppError {
  return new AppError('unsupported', 'Instagram 通用交互认证方法尚未接入，无法' + operation, { hint: INSTAGRAM_UNBLOCKED_BY });
}

export function createInstagramAuthenticationStrategy(): AuthenticationStrategy<InstagramSession> {
  return {
    // 本stub不认可通用交互认证材料；已安装的关键词策略另行核验其保存代次。
    inspector: Object.freeze({
      bindingDomain: 'instagram.web.v1',
      inspect: () => ({ valid: false, bindingMaterial: null }),
    }),
    capture: () => Promise.reject(unavailable('读取认证材料')),
    restore: () => Promise.reject(unavailable('恢复认证材料')),
    openVerification: () => Promise.reject(unavailable('打开验证会话')),
    probe: () => Promise.reject(unavailable('探测登录状态')),
    closeVerification: () => Promise.reject(unavailable('关闭验证会话')),
  };
}
