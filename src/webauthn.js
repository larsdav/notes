// Passkey (WebAuthn) checks for one user, no libraries. Runs in the Worker and in `node --test`.
// Attestation is not checked ("none"): a passkey can only be added by someone who is signed in and re-enters the
// password, so the public key the browser reports for it is trusted. Every sign-in is then a real signature check.
const enc = new TextEncoder();

export const b64u = (buf) => {
  const b = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = ''; for (const x of b) s += String.fromCharCode(x);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};
export const unb64u = (s) => {
  if (typeof s !== 'string' || !/^[A-Za-z0-9_-]*$/.test(s)) throw new Error('bad base64url');
  const t = s.replace(/-/g, '+').replace(/_/g, '/');
  return Uint8Array.from(atob(t + '='.repeat((4 - (t.length % 4)) % 4)), (c) => c.charCodeAt(0));
};
const sha256 = async (b) => new Uint8Array(await crypto.subtle.digest('SHA-256', b));
const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

// COSE algorithm ids the app asks for: ES256 (most phones) and RS256 (Windows Hello).
export const ALGS = {
  [-7]: { key: { name: 'ECDSA', namedCurve: 'P-256' }, verify: { name: 'ECDSA', hash: 'SHA-256' } },
  [-257]: { key: { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, verify: { name: 'RSASSA-PKCS1-v1_5' } },
};
const importKey = (spkiB64u, alg) => crypto.subtle.importKey('spki', unb64u(spkiB64u), ALGS[alg].key, false, ['verify']);

/** WebAuthn ECDSA signatures are ASN.1 DER; WebCrypto wants the raw r||s form. */
export function derToRaw(der, n = 32) {
  if (der[0] !== 0x30) throw new Error('bad signature');
  let i = der[1] & 0x80 ? 2 + (der[1] & 0x7f) : 2;
  const out = new Uint8Array(2 * n);
  for (let k = 0; k < 2; k++) {
    if (der[i] !== 0x02) throw new Error('bad signature');
    const len = der[i + 1];
    let v = der.slice(i + 2, i + 2 + len); i += 2 + len;
    while (v.length > n && v[0] === 0) v = v.slice(1);
    if (v.length > n) throw new Error('bad signature');
    out.set(v, (k + 1) * n - v.length);
  }
  return out;
}

/** The challenge inside clientDataJSON, so the server can look it up (and use it up) before verifying. */
export function challengeOf(clientDataB64u) {
  const c = JSON.parse(new TextDecoder().decode(unb64u(clientDataB64u)));
  return typeof c.challenge === 'string' ? c.challenge : null;
}
function checkClient(clientDataB64u, type, challenge, origin) {
  const raw = unb64u(clientDataB64u);
  const c = JSON.parse(new TextDecoder().decode(raw));
  if (c.type !== type) throw new Error('wrong type');
  if (c.challenge !== challenge) throw new Error('wrong challenge');
  if (c.origin !== origin) throw new Error('wrong origin');
  return raw;
}
async function checkAuthData(authB64u, rpId) {
  const a = unb64u(authB64u);
  if (a.length < 37) throw new Error('short authenticator data');
  if (!same(a.slice(0, 32), await sha256(enc.encode(rpId)))) throw new Error('wrong site');
  const flags = a[32];
  if (!(flags & 0x01)) throw new Error('user not present');
  if (!(flags & 0x04)) throw new Error('user not verified'); // fingerprint, face or screen lock was required
  return { bytes: a, signCount: new DataView(a.buffer, a.byteOffset + 33, 4).getUint32(0) };
}

/** A new passkey: { id, clientDataJSON, authenticatorData, publicKey (SPKI), alg }, all base64url but alg. */
export async function verifyRegistration(cred, { challenge, origin, rpId }) {
  checkClient(cred.clientDataJSON, 'webauthn.create', challenge, origin);
  const a = await checkAuthData(cred.authenticatorData, rpId);
  if (!Object.hasOwn(ALGS, cred.alg)) throw new Error('unsupported key type');
  await importKey(cred.publicKey, cred.alg); // must be a usable key of that type
  unb64u(cred.id);
  return { id: cred.id, publicKey: cred.publicKey, alg: cred.alg, signCount: a.signCount };
}

/** A sign-in: { clientDataJSON, authenticatorData, signature } against a stored { publicKey, alg, signCount }. */
export async function verifyAssertion(cred, { challenge, origin, rpId }, stored) {
  const client = checkClient(cred.clientDataJSON, 'webauthn.get', challenge, origin);
  const a = await checkAuthData(cred.authenticatorData, rpId);
  const signed = new Uint8Array(a.bytes.length + 32);
  signed.set(a.bytes); signed.set(await sha256(client), a.bytes.length);
  let sig = unb64u(cred.signature);
  if (stored.alg === -7) sig = derToRaw(sig);
  const key = await importKey(stored.publicKey, stored.alg);
  if (!(await crypto.subtle.verify(ALGS[stored.alg].verify, key, sig, signed))) throw new Error('bad signature');
  // Synced passkeys always report 0. A counter that goes backwards means a copied authenticator.
  if ((a.signCount || stored.signCount) && a.signCount <= stored.signCount) throw new Error('signature counter went backwards');
  return { signCount: a.signCount };
}
