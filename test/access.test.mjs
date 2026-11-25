import test from 'node:test';
import assert from 'node:assert/strict';
import { teamIssuer, listOf, keyStore, verifyAccess, b64uBytes } from '../src/access.js';
import { makeKeys, signToken, DEV } from './access-dev.mjs';

const k = await makeKeys('k1');
const other = await makeKeys('k1'); // same kid, different key: a forged token
const getKey = keyStore(async () => k.jwks);
const opts = { issuer: 'https://' + DEV.team, aud: DEV.aud, emails: [DEV.email], services: [DEV.service], getKey };
const now = Math.floor(Date.now() / 1000);

test('team domain and allowed list are read forgivingly', () => {
  assert.equal(teamIssuer('Team.cloudflareaccess.com'), 'https://team.cloudflareaccess.com');
  assert.equal(teamIssuer(' https://team.cloudflareaccess.com/ '), 'https://team.cloudflareaccess.com');
  assert.equal(teamIssuer(''), '');
  assert.equal(teamIssuer('https://evil.example/path?x'), '');
  assert.equal(teamIssuer('localhost'), '');
  assert.deepEqual(listOf(' A@x.com,b@y.com\n c@z.com '), ['a@x.com', 'b@y.com', 'c@z.com']);
  assert.deepEqual(listOf(undefined), []);
  assert.equal(b64uBytes('a+b'), null);
});

test('a valid Access token for an allowed email signs in', async () => {
  assert.deepEqual(await verifyAccess(await signToken(k.privateJwk, 'k1'), opts), { email: DEV.email });
  assert.deepEqual(await verifyAccess(await signToken(k.privateJwk, 'k1', { email: 'TEST@Example.com', aud: 'notes-dev-aud' }), opts), { email: DEV.email });
});

test('a service token (no email) signs in only when its client id is listed', async () => {
  const svc = await signToken(k.privateJwk, 'k1', { email: undefined, common_name: DEV.service });
  assert.deepEqual(await verifyAccess(svc, opts), { service: DEV.service });
  assert.equal(await verifyAccess(svc, { ...opts, services: [] }), null);
  assert.equal(await verifyAccess(await signToken(k.privateJwk, 'k1', { email: '', common_name: DEV.service }), { ...opts, services: [] }), null);
});

test('everything else is refused', async () => {
  const bad = {
    'email not allowed': await signToken(k.privateJwk, 'k1', { email: 'someone@else.example' }),
    'email allowed only as a service id': await signToken(k.privateJwk, 'k1', { email: DEV.service }),
    'wrong audience': await signToken(k.privateJwk, 'k1', { aud: ['another-app'] }),
    'wrong issuer': await signToken(k.privateJwk, 'k1', { iss: 'https://other.cloudflareaccess.com' }),
    expired: await signToken(k.privateJwk, 'k1', { exp: now - 120 }),
    'no expiry': await signToken(k.privateJwk, 'k1', { exp: undefined }),
    'not yet valid': await signToken(k.privateJwk, 'k1', { nbf: now + 600 }),
    'signed with another key': await signToken(other.privateJwk, 'k1'),
    'unknown key id': await signToken(k.privateJwk, 'nope'),
    'alg none': (await signToken(k.privateJwk, 'k1', {}, { alg: 'none' })),
    garbage: 'not.a.token',
    'two parts': 'abc.def',
    empty: '',
  };
  // a signature-stripped token
  const t = await signToken(k.privateJwk, 'k1');
  bad['no signature'] = t.slice(0, t.lastIndexOf('.') + 1);
  // a token whose claims were changed after signing
  const [h, , s] = t.split('.');
  bad['edited claims'] = [h, Buffer.from(JSON.stringify({ iss: 'https://' + DEV.team, aud: [DEV.aud], email: DEV.email, exp: now + 9e6 })).toString('base64url'), s].join('.');
  for (const [why, tok] of Object.entries(bad)) assert.equal(await verifyAccess(tok, opts), null, why);
  assert.equal(await verifyAccess(t, { ...opts, aud: '' }), null, 'no audience configured');
  assert.equal(await verifyAccess(t, { ...opts, issuer: '' }), null, 'no issuer configured');
});

test('signing keys are cached, refreshed for a new key id at most once a minute, and kept if a refresh fails', async () => {
  let clock = 0, calls = 0, serve = k.jwks, fail = false;
  const get = keyStore(async () => { calls++; if (fail) throw new Error('down'); return serve; }, { now: () => clock });
  assert.ok(await get('k1')); assert.equal(calls, 1);
  assert.ok(await get('k1')); assert.equal(calls, 1, 'cached');
  assert.equal(await get('k2'), null); assert.equal(calls, 1, 'unknown kid within a minute: no refetch');
  clock = 61e3;
  const k2 = await makeKeys('k2'); serve = { keys: [k.publicJwk, k2.publicJwk] };
  assert.ok(await get('k2')); assert.equal(calls, 2, 'unknown kid after a minute: refetched');
  clock = 3700e3; fail = true;
  assert.ok(await get('k1'), 'refresh failed: old keys kept'); assert.equal(calls, 3);
  assert.ok(await get('k1')); assert.equal(calls, 3, 'no retry storm after a failure');
});

test('a list of audiences: a token for any of them passes (Home forwards to this app), any other still fails', async () => {
  const o = { ...opts, aud: listOf(`${DEV.aud}, home-aud`) };
  assert.deepEqual(await verifyAccess(await signToken(k.privateJwk, 'k1', { email: DEV.email, aud: ['home-aud'] }), o), { email: DEV.email });
  assert.deepEqual(await verifyAccess(await signToken(k.privateJwk, 'k1', { email: DEV.email, aud: DEV.aud }), o), { email: DEV.email });
  assert.equal(await verifyAccess(await signToken(k.privateJwk, 'k1', { email: DEV.email, aud: ['another-app'] }), o), null);
  assert.equal(await verifyAccess(await signToken(k.privateJwk, 'k1', { email: 'someone@else.com', aud: ['home-aud'] }), o), null);
  assert.equal(await verifyAccess(await signToken(k.privateJwk, 'k1', { email: DEV.email, aud: ['home-aud'] }), { ...opts, aud: [] }), null);
});
