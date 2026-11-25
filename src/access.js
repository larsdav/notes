// Cloudflare Access sign-in. Access sits in front of the Worker and signs people in (an emailed one-time code); every
// request that gets through carries a signed token in the Cf-Access-Jwt-Assertion header. The Worker checks that
// token itself too (signature, issuer, audience, expiry, and an allowed email), so a misconfigured Access policy or a
// route that skips Access fails closed. WebCrypto only, no libraries.
const enc = new TextEncoder(), dec = new TextDecoder();
const SKEW_S = 60; // clock leeway for exp / nbf

/** base64url -> bytes; null when it isn't valid base64url. */
export function b64uBytes(s) {
  if (typeof s !== 'string' || !/^[A-Za-z0-9_-]*$/.test(s)) return null;
  try { return Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4)), (c) => c.charCodeAt(0)); }
  catch { return null; }
}
const jsonPart = (s) => { const b = b64uBytes(s); if (!b) return null; try { const v = JSON.parse(dec.decode(b)); return v && typeof v === 'object' ? v : null; } catch { return null; } };

/** "team.cloudflareaccess.com" or "https://team.cloudflareaccess.com/" -> "https://team.cloudflareaccess.com"; '' if unusable. */
export function teamIssuer(v) {
  const h = String(v || '').trim().replace(/^https:\/\//i, '').replace(/\/+$/, '').toLowerCase();
  return /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(h) ? 'https://' + h : '';
}
/** "a@x.com, b@y.com" -> ['a@x.com', 'b@y.com'] (lower case; commas, spaces or new lines between). */
export const listOf = (v) => String(v || '').split(/[\s,]+/).map((s) => s.trim().toLowerCase()).filter(Boolean);

/**
 * Keeps the team's signing keys (JWKS), fetched with `fetchJwks()`. Refreshes after an hour, or sooner when a token
 * names a key it hasn't seen (Cloudflare rotates them), but at most once a minute so bad tokens can't force fetches.
 */
export function keyStore(fetchJwks, { ttlMs = 3600e3, minRefetchMs = 60e3, now = () => Date.now() } = {}) {
  let keys = new Map(), at = -Infinity, loading = null;
  const load = () => (loading ||= (async () => {
    try {
      const body = await fetchJwks();
      const next = new Map();
      for (const k of (body && Array.isArray(body.keys) ? body.keys : [])) {
        if (!k || k.kty !== 'RSA' || typeof k.kid !== 'string' || typeof k.n !== 'string' || typeof k.e !== 'string') continue;
        try { next.set(k.kid, await crypto.subtle.importKey('jwk', { kty: 'RSA', n: k.n, e: k.e, alg: 'RS256', ext: true }, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify'])); } catch {}
      }
      keys = next; at = now();
    } catch { at = Math.max(at, now() - ttlMs + minRefetchMs); } // fetch failed: keep old keys, retry in a minute
    finally { loading = null; }
  })());
  return async (kid) => {
    const age = now() - at;
    if (age >= ttlMs || (!keys.has(kid) && age >= minRefetchMs)) await load();
    return keys.get(kid) || null;
  };
}

/**
 * Checks an Access token. Returns { email } for an allowed person, { service } for an allowed service token (used by
 * the live tests), or null for anything else: bad format or signature, wrong issuer or audience, expired, not allowed.
 * `aud` may list several audiences: the app's own Access application and Home's, which forwards to this app.
 */
export async function verifyAccess(token, { issuer, aud, emails = [], services = [], getKey, now = Date.now() }) {
  const auds = (Array.isArray(aud) ? aud : [aud]).filter(Boolean).map((a) => String(a).toLowerCase()); // tags are hex: compare in one case
  if (typeof token !== 'string' || token.length > 16384 || !issuer || !auds.length) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const h = jsonPart(parts[0]), p = jsonPart(parts[1]), sig = b64uBytes(parts[2]);
  if (!h || !p || !sig || h.alg !== 'RS256' || typeof h.kid !== 'string') return null;
  const key = await getKey(h.kid);
  if (!key) return null;
  let good = false;
  try { good = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, sig, enc.encode(parts[0] + '.' + parts[1])); } catch {}
  if (!good) return null;
  const t = now / 1000;
  if (p.iss !== issuer) return null;
  if (!(Array.isArray(p.aud) ? p.aud : [p.aud]).some((a) => typeof a === 'string' && auds.includes(a.toLowerCase()))) return null;
  if (typeof p.exp !== 'number' || p.exp + SKEW_S < t) return null;
  if (typeof p.nbf === 'number' && p.nbf - SKEW_S > t) return null;
  if (typeof p.email === 'string' && p.email) return emails.includes(p.email.toLowerCase()) ? { email: p.email.toLowerCase() } : null;
  if (typeof p.common_name === 'string' && p.common_name && services.includes(p.common_name.toLowerCase())) return { service: p.common_name };
  return null;
}
