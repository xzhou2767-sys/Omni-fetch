import { createHash } from 'node:crypto';
import type { AuthenticationMaterial } from './authentication.js';

/** Irreversible domain-separated principal digest; never stores raw user IDs or cookies. */
export function hashPrincipal(platform: string, domain: string, principalId: string): string {
  const trimmed = principalId.trim();
  if (!trimmed) throw new Error('empty principal');
  return createHash('sha256')
    .update(JSON.stringify(['omni-principal-v1', platform, domain, trimmed]), 'utf8')
    .digest('hex');
}

interface CookieLike {
  name?: unknown;
  value?: unknown;
  domain?: unknown;
}

function findCookie(material: AuthenticationMaterial, name: string, domainSuffix: string): string | null {
  const cookies = material.state.cookies;
  if (!Array.isArray(cookies)) return null;
  for (const item of cookies) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const c = item as CookieLike;
    if (c.name !== name || typeof c.value !== 'string' || !c.value.trim() || typeof c.domain !== 'string') continue;
    const normalized = c.domain.replace(/^\./, '').toLowerCase();
    if (normalized === domainSuffix || normalized.endsWith('.' + domainSuffix)) return c.value.trim();
  }
  return null;
}

/** Best-effort static principal identity extracted from verified authentication material.
 * Returns null when the material has no stable principal ID (in which case same-principal
 * refresh requires an explicit live-probe principal digest). */
export function extractMaterialPrincipalDigest(platform: string, material: AuthenticationMaterial): string | null {
  switch (platform) {
    case 'bilibili': {
      const uid = findCookie(material, 'DedeUserID', 'bilibili.com');
      return uid ? hashPrincipal('bilibili', 'bilibili.dedeuserid.v1', uid) : null;
    }
    case 'douyin': {
      // Opaque uid_tt is not the positive native self actor.
      return null;
    }
    case 'instagram': {
      const subject = (material.state as Record<string, unknown>).subject;
      if (typeof subject === 'string' && /^[a-f0-9]{64}$/.test(subject)) {
        return hashPrincipal('instagram', 'instagram.subject.v1', subject);
      }
      const dsUserId = findCookie(material, 'ds_user_id', 'instagram.com');
      return dsUserId ? hashPrincipal('instagram', 'instagram.ds_user_id.v1', dsUserId) : null;
    }
    case 'x': {
      const twid = findCookie(material, 'twid', 'x.com');
      if (twid) {
        const m = /u%3D(\d+)|u=(\d+)/i.exec(twid);
        const uid = m?.[1] ?? m?.[2];
        if (uid) return hashPrincipal('x', 'x.twid.v1', uid);
      }
      return null;
    }
    case 'xiaohongshu': {
      // a1/webId identify a device/session, never the authenticated user.
      // Same-principal renewal needs the native user/me user_id evidence.
      return null;
    }
    case 'reddit': {
      const subject = (material.state as Record<string, unknown>).principalId;
      if (typeof subject === 'string' && subject.trim()) {
        return hashPrincipal('reddit', 'reddit.user.v1', subject.trim());
      }
      return null;
    }
    default: {
      const explicit = (material.state as Record<string, unknown>).principalId;
      if (typeof explicit === 'string' && explicit.trim()) {
        return hashPrincipal(platform, `${platform}.explicit.v1`, explicit.trim());
      }
      return null;
    }
  }
}
