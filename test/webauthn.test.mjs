// Passkey checks against a simulated authenticator (Node WebCrypto). Run: node --test test/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { b64u, unb64u, derToRaw, challengeOf, verifyRegistration, verifyAssertion } from '../src/webauthn.js';

const enc = new TextEncoder();
const sha = async (b) => new Uint8Array(await crypto.subtle.digest('SHA-256', b));
const ORIGIN = 'https://notes.example', RP = 'notes.example';
const clientData = (type, challenge, origin = ORIGIN) => b64u(enc.encode(JSON.stringify({ type, challenge, origin, crossOrigin: false })));
async function authData(rp = RP, flags = 0x05, count = 0) {
  const a = new Uint8Array(37);
  a.set(await sha(enc.encode(rp))); a[32] = flags; new DataView(a.buffer).setUint32(33, count);
  return a;
}
// raw r||s -> DER, the way authenticators send ECDSA signatures
function rawToDer(raw) {
  const int = (b) => { let i = 0; while (i < b.length - 1 && b[i] === 0) i++; b = b.slice(i); return b[0] & 0x80 ? [0x02, b.length + 1, 0, ...b] : [0x02, b.length, ...b]; };
  const body = [...int(raw.slice(0, 32)), ...int(raw.slice(32))];
  return new Uint8Array([0x30, body.length, ...body]);
}
async function device() {
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const publicKey = b64u(await crypto.subtle.exportKey('spki', kp.publicKey));
  const id = b64u(crypto.getRandomValues(new Uint8Array(16)));
  const sign = async (challenge, { rp = RP, flags = 0x05, count = 0, origin = ORIGIN, type = 'webauthn.get' } = {}) => {
    const a = await authData(rp, flags, count), cd = clientData(type, challenge, origin);
    const msg = new Uint8Array([...a, ...(await sha(unb64u(cd)))]);
    const raw = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, kp.privateKey, msg));
    return { id, clientDataJSON: cd, authenticatorData: b64u(a), signature: b64u(rawToDer(raw)) };
  };
  return { id, publicKey, sign };
}
const ctx = (challenge) => ({ challenge, origin: ORIGIN, rpId: RP });

test('base64url round trip and DER -> raw', () => {
  const b = Uint8Array.from({ length: 70 }, (_, i) => (i * 37) & 255);
  assert.deepEqual(unb64u(b64u(b)), b);
  assert.throws(() => unb64u('a+b'));
  const raw = Uint8Array.from({ length: 64 }, (_, i) => (i === 0 || i === 32 ? 0x80 : i));
  assert.deepEqual(derToRaw(rawToDer(raw)), raw);
  const small = new Uint8Array(64); small[31] = 1; small[63] = 2; // leading zeros get stripped in DER
  assert.deepEqual(derToRaw(rawToDer(small)), small);
});

test('registration: checks type, challenge, origin, site, presence and verification', async () => {
  const d = await device();
  const reg = async (o = {}) => ({ id: d.id, publicKey: d.publicKey, alg: -7, clientDataJSON: clientData(o.type || 'webauthn.create', o.ch || 'C1', o.origin), authenticatorData: b64u(await authData(o.rp, o.flags ?? 0x05)) });
  const r = await verifyRegistration(await reg(), ctx('C1'));
  assert.equal(r.id, d.id); assert.equal(r.alg, -7);
  await assert.rejects(verifyRegistration(await reg({ ch: 'other' }), ctx('C1')), /challenge/);
  await assert.rejects(verifyRegistration(await reg({ type: 'webauthn.get' }), ctx('C1')), /type/);
  await assert.rejects(verifyRegistration(await reg({ origin: 'https://evil.example' }), ctx('C1')), /origin/);
  await assert.rejects(verifyRegistration(await reg({ rp: 'evil.example' }), ctx('C1')), /site/);
  await assert.rejects(verifyRegistration(await reg({ flags: 0x01 }), ctx('C1')), /verified/);
  await assert.rejects(verifyRegistration({ ...(await reg()), alg: -8 }, ctx('C1')), /unsupported/);
  await assert.rejects(verifyRegistration({ ...(await reg()), publicKey: b64u(enc.encode('not a key')) }, ctx('C1')));
});

test('sign-in: a real signature passes; tampering, the wrong key, or a reused/backwards counter fail', async () => {
  const d = await device(), other = await device();
  const stored = { publicKey: d.publicKey, alg: -7, signCount: 0 };
  assert.deepEqual(await verifyAssertion(await d.sign('C2'), ctx('C2'), stored), { signCount: 0 });
  assert.equal(challengeOf((await d.sign('C9')).clientDataJSON), 'C9');
  await assert.rejects(verifyAssertion(await other.sign('C2'), ctx('C2'), stored), /signature/);
  const a = await d.sign('C2');
  await assert.rejects(verifyAssertion({ ...a, authenticatorData: b64u(await authData(RP, 0x05, 9)) }, ctx('C2'), stored), /signature/);
  await assert.rejects(verifyAssertion(await d.sign('C2', { origin: 'https://evil.example' }), ctx('C2'), stored), /origin/);
  await assert.rejects(verifyAssertion(await d.sign('C2', { flags: 0x01 }), ctx('C2'), stored), /verified/);
  await assert.rejects(verifyAssertion(await d.sign('C2', { type: 'webauthn.create' }), ctx('C2'), stored), /type/);
  // counters: going up is fine; equal or lower than the stored one is refused
  assert.deepEqual(await verifyAssertion(await d.sign('C3', { count: 5 }), ctx('C3'), { ...stored, signCount: 4 }), { signCount: 5 });
  await assert.rejects(verifyAssertion(await d.sign('C3', { count: 4 }), ctx('C3'), { ...stored, signCount: 4 }), /counter/);
  await assert.rejects(verifyAssertion(await d.sign('C3', { count: 0 }), ctx('C3'), { ...stored, signCount: 4 }), /counter/);
});

test('RS256 (Windows Hello) keys verify too', async () => {
  const kp = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
  const a = await authData(), cd = clientData('webauthn.get', 'R1');
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', kp.privateKey, new Uint8Array([...a, ...(await sha(unb64u(cd)))]));
  const stored = { publicKey: b64u(await crypto.subtle.exportKey('spki', kp.publicKey)), alg: -257, signCount: 0 };
  assert.deepEqual(await verifyAssertion({ clientDataJSON: cd, authenticatorData: b64u(a), signature: b64u(sig) }, ctx('R1'), stored), { signCount: 0 });
});
