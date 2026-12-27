import { publicOutput } from '../../core/public-output.js';

const AUTH = /^(?:zc0|qc1|dc0|zseck|captchaticketv2|xzse93|xzse96|xs|xscommon|session|authenticationtoken)$/i;
function authName(name: string): boolean {
  try { name = decodeURIComponent(name.replace(/\+/g, ' ')); } catch {}
  return AUTH.test(name.toLowerCase().replace(/[^a-z0-9]/g, ''));
}
function assignment(key: string): boolean {
  const match = /^\s*([^\s:=/?#&]+)\s*[:=]/.exec(key);
  return Boolean(match && authName(match[1]!));
}
function scrubString(value: string): string {
  return value
    .replace(/(\b(?:z_c0|q_c1|d_c0|__zse_ck|captcha_ticket_v2|x-zse-93|x-zse-96|session|authentication[_-]?token)(?:["'])?\s*[:=]\s*(?:["'])?)[^\s;,&<>"']+/gi, '$1[REDACTED]')
    .replace(/([?&#;])([^=&#;\s]+)=([^&#;\s]*)/g, (all, prefix: string, key: string) => authName(key) ? prefix + key + '=[REDACTED]' : all);
}
/** Known credential projection only, before public output AND snapshot persistence. */
export function zhihuPublicOutput(value: unknown): unknown {
  function scrub(item: unknown): unknown {
    if (typeof item === 'string') return scrubString(item);
    if (item === null || typeof item !== 'object') return item;
    if (Array.isArray(item)) return item.map(scrub);
    const record = item as Record<string, unknown>;
    const header = typeof record.name === 'string' && authName(record.name);
    const entries = Object.entries(record);
    const reserved = new Set(entries.map(([key]) => key).filter(key => scrubString(key) === key));
    const used = new Set<string>();
    return Object.fromEntries(entries.map(([key, val]) => {
      const safe = scrubString(key); let outputKey = safe;
      if (used.has(outputKey) || safe !== key && reserved.has(safe)) {
        let suffix = 2; do { outputKey = safe + ' [zhihu-redacted-key-' + suffix++ + ']'; } while (used.has(outputKey) || reserved.has(outputKey));
      }
      used.add(outputKey);
      return [outputKey, authName(key) || assignment(key) || header && key.toLowerCase() === 'value' ? '[REDACTED]' : scrub(val)];
    }));
  }
  // Shared token-name redaction also masks question.token, an alias of the
  // retained native id. Disclose that loss; never weaken the public boundary.
  return scrub(publicOutput(value));
}
