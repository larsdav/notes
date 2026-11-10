// Test-only Cloudflare Access tokens. `node scripts/mk-deploy.mjs devvars` makes a key pair: the public half goes into
// .dev.vars (ACCESS_DEV_CERTS, honoured on localhost only) and the private half into /tmp/wn-dev-access.json, which
// these helpers use to sign tokens the way Access would. Against the live app, use a service token instead
// (CF_ACCESS_CLIENT_ID / CF_ACCESS_CLIENT_SECRET); Access then adds its own token.
import { webcrypto as wc } from 'node:crypto';
import { readFileSync, existsSync } from 'node:fs';

export const DEV_KEY_FILE = '/tmp/wn-dev-access.json';
export const DEV = { team: 'notes-dev.cloudflareaccess.com', aud: 'notes-dev-aud', mcpAud: 'notes-dev-mcp-aud', email: 'test@example.com', service: 'test-service.access' };
const b64u = (b) => Buffer.from(b).toString('base64url');

/** A new RS256 key pair: { kid, publicJwk, privateJwk, jwks }. */
export async function makeKeys(kid = 'dev-' + b64u(wc.getRandomValues(new Uint8Array(6)))) {
  const kp = await wc.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
  const pub = await wc.subtle.exportKey('jwk', kp.publicKey), priv = await wc.subtle.exportKey('jwk', kp.privateKey);
  const publicJwk = { kty: 'RSA', kid, alg: 'RS256', use: 'sig', n: pub.n, e: pub.e };
  return { kid, publicJwk, privateJwk: priv, jwks: { keys: [publicJwk] } };
}

/** Signs `claims` like Access does (RS256, header kid). Defaults: issuer/audience of DEV, valid for an hour. */
export async function signToken(privateJwk, kid, claims = {}, { alg = 'RS256' } = {}) {
  const now = Math.floor(Date.now() / 1000);
  const body = { iss: 'https://' + DEV.team, aud: [DEV.aud], email: DEV.email, iat: now, nbf: now, exp: now + 3600, type: 'app', ...claims };
  for (const k of Object.keys(body)) if (body[k] === undefined) delete body[k];
  const head = b64u(JSON.stringify({ alg, kid, typ: 'JWT' })) + '.' + b64u(JSON.stringify(body));
  const key = await wc.subtle.importKey('jwk', privateJwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  return head + '.' + b64u(await wc.subtle.sign('RSASSA-PKCS1-v1_5', key, Buffer.from(head)));
}

/**
 * Headers that sign a test request in. Live (CF_ACCESS_CLIENT_ID set): the service token headers. Local: a token
 * signed with the dev key (claims override, e.g. { email: 'someone@else.example' }).
 */
export async function authHeaders(claims) {
  if (process.env.CF_ACCESS_CLIENT_ID) return { 'cf-access-client-id': process.env.CF_ACCESS_CLIENT_ID, 'cf-access-client-secret': process.env.CF_ACCESS_CLIENT_SECRET || '' };
  if (!existsSync(DEV_KEY_FILE)) throw new Error(`missing ${DEV_KEY_FILE}: run "node scripts/mk-deploy.mjs devvars" and restart wrangler dev, or set CF_ACCESS_CLIENT_ID/SECRET for the live app`);
  const k = JSON.parse(readFileSync(DEV_KEY_FILE, 'utf8'));
  return { 'cf-access-jwt-assertion': await signToken(k.privateJwk, k.kid, claims) };
}
export const isLive = () => !!process.env.CF_ACCESS_CLIENT_ID;
