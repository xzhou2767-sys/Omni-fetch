/** Best-effort known authentication material only; unknown secrets cannot be detected. */
const REDACTED = "[REDACTED]";
const SECRET_NAMES = new Set([
  "cookie", "cookies", "setcookie", "authorization", "proxyauthorization",
  "token", "accesstoken", "refreshtoken", "idtoken", "authtoken", "authenticationtoken", "bearertoken",
  "apikey", "xapikey", "accesskey", "secret", "apisecret", "clientsecret", "password", "passwd", "credential", "credentials",
  "ct0", "twid", "jwt", "jwttoken", "grokaccountjwt", "flowtoken",
  "redditsession", "tokenv2",
  "sessdata", "bilijct", "dedeuseridckmd5", "csrf", "csrftoken",
  "ciphertext", "dpapiciphertext", "challengetoken", "captchatoken", "verifytoken",
]);
function secretName(name: string): boolean {
  try { name = decodeURIComponent(name.replace(/\+/g, " ")); } catch { /* retain literal */ }
  const normalized = name.toLowerCase().replace(/[^a-z0-9]/g, "");
  return SECRET_NAMES.has(normalized) || /cookie|authorization|sessdata|credential|password|passwd|secret|csrf|apikey|ciphertext|challengetoken|captchatoken/.test(normalized);
}

/** Preserve ordinary query bytes and playback signatures; only known auth keys are masked. */
function scrubString(value: string): string {
  value = value.replace(/(https?:\/\/)[^\s/@]+@/gi, "$1[REDACTED]@");
  value = value.replace(/([?&#;])([^=&#;\s]+)=([^&#;\s]*)/g, (all, prefix: string, key: string) =>
    secretName(key) ? prefix + key + "=" + REDACTED : all);
  return value.replace(/\b(cookie|set-cookie|authorization|proxy-authorization)\s*:\s*[^\r\n]*/gi,
    (_all, key: string) => key + ": " + REDACTED);
}

function assignmentKey(key: string): boolean {
  const match = /^\s*([^\s:=/?#&]+)\s*[:=]/.exec(key);
  return !!match && secretName(match[1]!);
}
function scrubKey(key: string): string {
  if (assignmentKey(key)) {
    const match = /^(\s*[^\s:=/?#&]+\s*[:=])/.exec(key)!;
    return match[1] + REDACTED;
  }
  return scrubString(key);
}

/** Non-mutating projection used at public serialization boundaries. */
export function publicOutput(value: unknown): unknown {
  const seen = new WeakSet<object>();
  function visit(item: unknown): unknown {
    if (typeof item === "string") return scrubString(item);
    if (item === null || typeof item !== "object") return item;
    if (seen.has(item)) return "[Circular]";
    seen.add(item);
    let result: unknown;
    if (Array.isArray(item)) result = item.map(visit);
    else {
      const record = item as Record<string, unknown>;
      const header = typeof record.name === "string" && secretName(record.name);
      const entries = Object.entries(record);
      // Reserve unchanged keys first, so a redacted key can never shadow one.
      const reserved = new Set(entries.map(([key]) => key).filter((key) => scrubKey(key) === key));
      const used = new Set<string>();
      result = Object.fromEntries(entries.map(([key, val]) => {
        const safeKey = scrubKey(key);
        let outputKey = safeKey;
        if (used.has(outputKey) || (safeKey !== key && reserved.has(safeKey))) {
          let suffix = 2;
          do { outputKey = `${safeKey} [redacted-key-${suffix++}]`; }
          while (used.has(outputKey) || reserved.has(outputKey));
        }
        used.add(outputKey);
        return [outputKey, (assignmentKey(key) || (!/[:/?#=&]/.test(key) && secretName(key)) || (header && key.toLowerCase() === "value")) ? REDACTED : visit(val)];
      }));
    }
    seen.delete(item);
    return result;
  }
  return visit(value);
}
