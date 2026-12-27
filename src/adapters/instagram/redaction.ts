import { publicOutput } from '../../core/public-output.js';

const REDACTED = '[REDACTED]';
const PROBE = '__instagram_public_field_probe__';
const INSTAGRAM_AUTH = new Set(['sessionid', 'dsuserid', 'csrftoken', 'mid', 'igdid', 'rur', 'shbid', 'shbts', 'igdirectregion', 'xigwwwclaim', 'lsd', 'xfblsd', 'xcsrftoken', 'authenticationtoken']);
const ASSIGNMENT = /\b(sessionid|ds_user_id|csrftoken|ig_did|ig_direct_region|shbid|shbts|mid|rur|x-ig-www-claim|x-fb-lsd|lsd|access_token|authentication_token)\s*[:=]\s*(?:\[REDACTED\]|"[^"\r\n]*"|'[^'\r\n]*'|[^\s;&,}\]\r\n]+)/gi;
const OMIT = new Set(['organic_tracking_token', 'profile_pic_url', 'logging_info', 'tracking_token']);

function decoded(value: string): string { try { return decodeURIComponent(value.replace(/\+/g, ' ')); } catch { return value; } }
function credentialKey(name: string): boolean {
  const plain = decoded(name);
  const assignment = /^\s*([^\s:=/?#&]+)\s*[:=]/.exec(plain);
  const label = assignment?.[1] ?? plain;
  if (INSTAGRAM_AUTH.has(label.toLowerCase().replace(/[^a-z0-9]/g, ''))) return true;
  // Reuse generic field policy with a shallow sentinel, never recursively hand
  // the entire native tree to an unbounded generic visitor before our depth cap.
  const projection = publicOutput({ [label]: PROBE }) as Record<string, unknown>;
  return Object.values(projection)[0] !== PROBE;
}

function scrubString(value: string, depth: number): string {
  if (depth > 40) return '[depth-limit]';
  const trimmed = value.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(value);
      const projected = visit(parsed, depth + 1, new WeakSet(), false);
      if (JSON.stringify(projected) !== JSON.stringify(parsed)) return JSON.stringify(projected);
    } catch { /* not an embedded JSON document */ }
  }
  if (!/^https?:\/\//.test(value) && /%(?:7b|5b|22|3a|3d|2f)/i.test(value)) {
    const plain = decoded(value);
    if (plain !== value && (/^\s*[\[{]/.test(plain) || /^https?:\/\//.test(plain))) {
      const projected = scrubString(plain, depth + 1);
      if (projected !== plain) return encodeURIComponent(projected);
    }
  }
  const generic = publicOutput(value) as string;
  const urls = generic.replace(/([?&#;])([^=&#;\s]+)=([^&#;\s]*)/g, (all, prefix: string, key: string, val: string) => {
    if (credentialKey(key)) return prefix + key + '=' + REDACTED;
    const plain = decoded(val);
    if (plain !== val && (/^\s*[\[{]/.test(plain) || /^https?:\/\//.test(plain))) {
      const projected = scrubString(plain, depth + 1);
      if (projected !== plain) return prefix + key + '=' + encodeURIComponent(projected);
    }
    return all; // Preserve every byte of ordinary playback signatures/parameters.
  });
  return urls.replace(ASSIGNMENT, (_all, name: string) => name + '=' + REDACTED);
}

function visit(value: unknown, depth: number, seen: WeakSet<object>, stripTracking = true): unknown {
  if (depth > 40) return '[depth-limit]';
  if (typeof value === 'string') return scrubString(value, depth);
  if (!value || typeof value !== 'object') return value;
  if (seen.has(value)) return '[Circular]';
  seen.add(value);
  let projected: unknown;
  if (Array.isArray(value)) projected = value.map(item => visit(item, depth + 1, seen, stripTracking));
  else {
    const record = value as Record<string, unknown>;
    const tuple = [record.name, record.key, record.headerName, record.cookieName].some(name => typeof name === 'string' && credentialKey(name));
    const entries = Object.entries(record).filter(([key]) => !stripTracking || (!OMIT.has(key) && !key.startsWith('__module_')) );
    const reserved = new Set(entries.map(([key]) => key).filter(key => scrubString(key, depth + 1) === key));
    const used = new Set<string>();
    projected = Object.fromEntries(entries.map(([key, item]) => {
      const safe = scrubString(key, depth + 1);
      let outputKey = safe, suffix = 2;
      while (used.has(outputKey) || (outputKey !== key && reserved.has(outputKey))) outputKey = safe + ' [redacted-key-' + suffix++ + ']';
      used.add(outputKey);
      return [outputKey, credentialKey(key) || (tuple && ['value', 'content', 'headervalue', 'cookievalue'].includes(key.toLowerCase())) ? REDACTED : visit(item, depth + 1, seen, stripTracking)];
    }));
  }
  seen.delete(value);
  return projected;
}

/** Platform-private, non-mutating projection BEFORE raw/snapshot/public output.
 * Known auth material is removed; ordinary IDs and playback signatures remain.
 * This is not a guarantee to identify arbitrary unknown secrets or encodings. */
export function projectInstagram(value: unknown): unknown { return visit(value, 0, new WeakSet()); }
