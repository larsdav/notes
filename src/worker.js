// Notes: Cloudflare Worker (static assets inlined) + D1 + Workers AI. Single user.
import { ASSETS, ASSET_VERSION } from './assets.gen.js';
import { TZ, LIM, dayOf, validDay, sessionValid, weekView, prepSheet, buildSummaryPrompt, extractText, isQuotaError, insights, ipKey, PHASES, cleanTags, nextSession, nextRepeatDate, REPEATS, TONES, cleanBackup } from './logic.js';
import { b64u, challengeOf, verifyRegistration, verifyAssertion } from './webauthn.js';

const COOKIE = '__Host-wn';
const MAX_FAILS = 5, FAIL_WINDOW_MS = 15 * 60e3;   // per IP (IPv6 grouped by /64)
const TOTAL_FAILS = 10;                             // from any IP, same window
const GLOBAL_FAILS = 20, GLOBAL_WINDOW_MS = 60e3;   // hard throttle
const KEEP_COOKIE_S = 30 * 86400;
const AI_MODEL = '@cf/openai/gpt-oss-120b';
const DRAFTS_PER_DAY = 20;
const VERSIONS_KEPT = 10;                           // earlier summaries per session
const MAX_PASSKEYS = 10, CHALLENGE_MS = 5 * 60e3, MAX_CHALLENGES = 50;
const enc = new TextEncoder();

// ---------- headers ----------
const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; manifest-src 'self'; worker-src 'self'; font-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";
const SEC = {
  'content-security-policy': CSP,
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'x-robots-tag': 'noindex, nofollow, noarchive, nosnippet',
  'strict-transport-security': 'max-age=31536000',
  'permissions-policy': 'camera=(), microphone=(), geolocation=(), interest-cohort=()',
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-resource-policy': 'same-origin',
};
function withSec(res) {
  const r = new Response(res.body, res);
  for (const [k, v] of Object.entries(SEC)) r.headers.set(k, v);
  return r;
}
function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extra } });
}

// ---------- assets ----------
const b64bytes = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
function serveAsset(name, request) {
  if (!Object.hasOwn(ASSETS, name)) return null; // not ASSETS[name]: "/__proto__" or "/constructor" would hit Object.prototype
  const a = ASSETS[name];
  const etag = `"${ASSET_VERSION}-${a.h}"`;
  const cc = name.startsWith('icons/') ? 'public, max-age=86400' : 'no-cache';
  const h = { 'content-type': a.type, 'cache-control': cc, etag };
  if (request.headers.get('if-none-match') === etag) return new Response(null, { status: 304, headers: h });
  return new Response(a.b64 ? b64bytes(a.b64) : a.body, { headers: h });
}

// ---------- crypto ----------
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
const unhex = (h) => Uint8Array.from(h.match(/../g), (x) => parseInt(x, 16));
const sha256 = (s) => crypto.subtle.digest('SHA-256', enc.encode(s));
const CT_METHOD = typeof crypto !== 'undefined' && crypto.subtle && typeof crypto.subtle.timingSafeEqual === 'function' ? 'native' : 'manual';
function sameBytes(a, b) {
  if (CT_METHOD === 'native') return crypto.subtle.timingSafeEqual(a, b);
  const x = new Uint8Array(a), y = new Uint8Array(b);
  let d = 0; for (let i = 0; i < x.length; i++) d |= x[i] ^ y[i];
  return d === 0;
}
// The secret holds a salted hash made by scripts/mk-deploy.mjs, so the plain password is never stored in Cloudflare:
//   v2:<iterations>:<salt hex>:<PBKDF2-SHA256 hex>   (current)
//   v1:<salt hex>:<sha256 hex of salt + password>    (older; still accepted until the secret is rotated)
async function passwordMatches(given, secret) {
  const v2 = /^v2:(\d{4,6}):([0-9a-f]{32}):([0-9a-f]{64})$/.exec(secret || '');
  if (v2) {
    const iterations = Math.min(+v2[1], 100000); // Workers' PBKDF2 limit
    const key = await crypto.subtle.importKey('raw', enc.encode(given), 'PBKDF2', false, ['deriveBits']);
    const got = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: unhex(v2[2]), iterations }, key, 256);
    return sameBytes(got, unhex(v2[3]).buffer);
  }
  const v1 = /^v1:([0-9a-f]{32}):([0-9a-f]{64})$/.exec(secret || '');
  if (!v1) return false;
  return sameBytes(await sha256(v1[1] + given), unhex(v1[2]).buffer);
}
const randomToken = () => b64u(crypto.getRandomValues(new Uint8Array(32)));

// ---------- auth sessions ----------
function cookieToken(request) {
  const m = (request.headers.get('cookie') || '').match(/(?:^|;\s*)__Host-wn=([A-Za-z0-9_-]{43})(?:;|$)/);
  return m ? m[1] : null;
}
const setCookie = (token, keep) => `${COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Strict${keep ? `; Max-Age=${KEEP_COOKIE_S}` : ''}`;
const clearCookie = () => `${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`;

async function getSession(request, env) {
  const t = cookieToken(request);
  if (!t) return null;
  const th = hex(await sha256(t));
  const s = await env.DB.prepare('SELECT token_hash, created_at, last_seen, keep FROM auth_sessions WHERE token_hash = ?').bind(th).first();
  const now = Date.now();
  if (!s) return null;
  if (!sessionValid(s, now)) { await env.DB.prepare('DELETE FROM auth_sessions WHERE token_hash = ?').bind(th).run(); return null; }
  if (now - s.last_seen > 60e3) await env.DB.prepare('UPDATE auth_sessions SET last_seen = ? WHERE token_hash = ?').bind(now, th).run(); // sliding, throttled to save writes
  return { ...s, token: t };
}
const csrfOk = (request, url) => request.headers.get('x-notes') === '1' && request.headers.get('origin') === url.origin;

// A JSON body that is null, a number or an array would otherwise crash `body.x` / `has(body, x)` with a 500.
async function readBody(request) {
  const b = await request.json().catch(() => null);
  return b && typeof b === 'object' && !Array.isArray(b) ? b : {};
}
// A session id from the client: a positive integer, else NaN (so it fails the lookup instead of binding NaN).
const idOf = (v) => (Number.isSafeInteger(Number(v)) && Number(v) > 0 ? Number(v) : NaN);

/**
 * Checks the password under the sign-in limits. Returns null when it is right, else the response to send.
 * `wrongStatus` lets a signed-in caller (adding a passkey) answer 403, so the app doesn't read it as "signed out".
 */
async function checkPassword(request, env, password, wrongStatus = 401) {
  if (typeof password !== 'string' || !password || password.length > 1024) return json({ error: 'Enter your password.' }, 400);
  if (!env.PASSWORD_HASH) return json({ error: 'Sign-in is not configured yet.' }, 503);
  const ip = ipKey(request.headers.get('cf-connecting-ip'));
  const now = Date.now();
  // Record this attempt and count in one batch (a D1 transaction) before checking the password. Counting first and
  // recording only after a wrong password let a burst of parallel requests all read the same count and get through.
  const [ins, mine, total, recent] = await env.DB.batch([
    env.DB.prepare('INSERT INTO login_attempts (ip, at) VALUES (?, ?) RETURNING id').bind(ip, now),
    env.DB.prepare('SELECT COUNT(*) AS n, MIN(at) AS first FROM login_attempts WHERE ip = ? AND at > ?').bind(ip, now - FAIL_WINDOW_MS),
    env.DB.prepare('SELECT COUNT(*) AS n, MIN(at) AS first FROM login_attempts WHERE at > ?').bind(now - FAIL_WINDOW_MS),
    env.DB.prepare('SELECT COUNT(*) AS n FROM login_attempts WHERE at > ?').bind(now - GLOBAL_WINDOW_MS),
  ]);
  const m0 = mine.results[0], t0 = total.results[0]; // both include this attempt
  const busy = recent.results[0].n > GLOBAL_FAILS;
  const lockedBy = m0.n > MAX_FAILS ? m0 : t0.n > TOTAL_FAILS ? t0 : null;
  if (busy || lockedBy) {
    // a refused attempt checks nothing, so it doesn't stretch the lockout
    await env.DB.prepare('DELETE FROM login_attempts WHERE id = ?').bind(ins.results[0].id).run();
    if (busy) return json({ error: 'Too many sign-in attempts right now. Try again in a minute.', locked: true }, 429, { 'retry-after': '60' });
    const wait = Math.max(1, Math.ceil((lockedBy.first + FAIL_WINDOW_MS - now) / 60e3));
    return json({ error: `Too many tries. Please wait about ${wait} minute${wait === 1 ? '' : 's'} and try again.`, locked: true }, 429, { 'retry-after': String(wait * 60) });
  }
  if (!(await passwordMatches(password, env.PASSWORD_HASH))) {
    await env.DB.prepare('DELETE FROM login_attempts WHERE at < ?').bind(now - 86400e3).run();
    const left = Math.min(MAX_FAILS - m0.n, TOTAL_FAILS - t0.n);
    return json({ error: left > 0 ? `That password didn't work. ${left} ${left === 1 ? 'try' : 'tries'} left.` : "That password didn't work. Sign-in is paused for 15 minutes." }, wrongStatus);
  }
  await env.DB.prepare('DELETE FROM login_attempts').run();
  return null;
}
async function signedIn(env, keepIn) {
  const keep = keepIn ? 1 : 0, now = Date.now();
  const token = randomToken();
  await env.DB.batch([
    env.DB.prepare('INSERT INTO auth_sessions (token_hash, created_at, last_seen, keep) VALUES (?, ?, ?, ?)').bind(hex(await sha256(token)), now, now, keep),
    env.DB.prepare('DELETE FROM auth_sessions WHERE created_at < ? OR last_seen < ? OR (keep = 0 AND last_seen < ?)').bind(now - 30 * 86400e3, now - 14 * 86400e3, now - 30 * 60e3),
  ]);
  return json({ ok: true, keep: !!keep }, 200, { 'set-cookie': setCookie(token, keep) });
}
async function login(request, env) {
  const body = await readBody(request);
  return (await checkPassword(request, env, body.password)) || signedIn(env, body.keep);
}

// ---------- passkeys (fingerprint / screen-lock sign-in) ----------
const B64U = (v, max) => typeof v === 'string' && v.length > 0 && v.length <= max && /^[A-Za-z0-9_-]+$/.test(v);
const USER_ID = 'bm90ZXMtdXNlcg'; // "notes-user": one user, so one fixed WebAuthn user handle
async function newChallenge(env, kind) {
  const now = Date.now();
  const [, live] = await env.DB.batch([
    env.DB.prepare('DELETE FROM webauthn_challenges WHERE created_at < ?').bind(now - CHALLENGE_MS),
    env.DB.prepare('SELECT COUNT(*) AS n FROM webauthn_challenges'),
  ]);
  if (live.results[0].n >= MAX_CHALLENGES) return null;
  const challenge = randomToken();
  await env.DB.prepare('INSERT INTO webauthn_challenges (challenge, kind, created_at) VALUES (?, ?, ?)').bind(challenge, kind, now).run();
  return challenge;
}
// One use only: deleting it is what makes a replayed sign-in fail.
async function useChallenge(env, clientDataJSON, kind) {
  let ch = null; try { ch = challengeOf(clientDataJSON); } catch {}
  if (!ch) return null;
  const r = await env.DB.prepare('DELETE FROM webauthn_challenges WHERE challenge = ? AND kind = ? AND created_at > ? RETURNING challenge').bind(ch, kind, Date.now() - CHALLENGE_MS).first();
  return r ? r.challenge : null;
}
const PK_FAIL = "Fingerprint sign-in didn't work. Use your password.";
async function passkeyLogin(request, env, url) {
  const b = await readBody(request);
  if (!B64U(b.id, 512) || !B64U(b.clientDataJSON, 4096) || !B64U(b.authenticatorData, 4096) || !B64U(b.signature, 1024)) return json({ error: PK_FAIL }, 400);
  const challenge = await useChallenge(env, b.clientDataJSON, 'get');
  const pk = await env.DB.prepare('SELECT id, public_key, alg, sign_count FROM passkeys WHERE id = ?').bind(b.id).first();
  if (!challenge || !pk) return json({ error: PK_FAIL }, 400);
  let r;
  try { r = await verifyAssertion(b, { challenge, origin: url.origin, rpId: url.hostname }, { publicKey: pk.public_key, alg: pk.alg, signCount: pk.sign_count }); }
  catch { return json({ error: PK_FAIL }, 400); }
  await env.DB.prepare('UPDATE passkeys SET sign_count = ?, last_used = ? WHERE id = ?').bind(r.signCount, Date.now(), pk.id).run();
  return signedIn(env, b.keep);
}
async function passkeyRegister(env, url, b) {
  if (!B64U(b.id, 512) || !B64U(b.clientDataJSON, 4096) || !B64U(b.authenticatorData, 4096) || !B64U(b.publicKey, 1024) || !Number.isInteger(b.alg)) return json({ error: "That didn't work. Please try again." }, 400);
  const challenge = await useChallenge(env, b.clientDataJSON, 'create');
  if (!challenge) return json({ error: 'That took too long. Please try again.' }, 400);
  let r;
  try { r = await verifyRegistration(b, { challenge, origin: url.origin, rpId: url.hostname }); }
  catch { return json({ error: "That didn't work. Please try again." }, 400); }
  const n = await env.DB.prepare('SELECT COUNT(*) AS n FROM passkeys').first();
  if (n.n >= MAX_PASSKEYS) return json({ error: `You can have up to ${MAX_PASSKEYS} devices. Remove one first.` }, 400);
  const name = (str(b.name, LIM.passkeyName) || '').trim() || 'This device';
  await env.DB.prepare('INSERT OR REPLACE INTO passkeys (id, public_key, alg, name, sign_count, created_at) VALUES (?, ?, ?, ?, ?, ?)').bind(r.id, r.publicKey, r.alg, name, r.signCount, Date.now()).run();
  return json({ ok: true, id: r.id, name }, 201);
}

// ---------- data ----------
const str = (v, max) => (typeof v === 'string' ? v.replace(/\r/g, '').slice(0, max) : null);
const bit = (v) => (v ? 1 : 0);
const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
// The limits keep the app's responses small (the newest rows win); the backup (all = true) never leaves rows out.
async function loadAll(env, all = false) {
  const lim = (n) => (all ? '' : ` LIMIT ${n}`);
  const [n, s, i, st, mo, tg] = await env.DB.batch([
    env.DB.prepare('SELECT id, text, starred, private, covered_at, covered_session_id, created_at, updated_at FROM notes ORDER BY created_at DESC' + lim(2000)),
    env.DB.prepare('SELECT id, date, discussed, discussed_private, summary, summary_tone, summary_at, created_at, updated_at FROM therapy_sessions ORDER BY date DESC, id DESC' + lim(500)),
    env.DB.prepare('SELECT * FROM (SELECT id, session_id, kind, text, private, done, done_at, created_at FROM items ORDER BY id DESC' + lim(5000) + ') ORDER BY id'),
    env.DB.prepare('SELECT key, value FROM settings'),
    env.DB.prepare('SELECT * FROM (SELECT id, day, score, note, private, session_id, phase, created_at FROM mood_checkins ORDER BY day DESC, created_at DESC' + lim(10000) + ') ORDER BY day, created_at'),
    env.DB.prepare('SELECT mood_id, tag FROM mood_tags'),
  ]);
  const tags = new Map();
  for (const t of tg.results) tags.set(t.mood_id, [...(tags.get(t.mood_id) || []), t.tag]);
  const moods = mo.results.map((m) => ({ ...m, tags: cleanTags(tags.get(m.id) || []) }));
  return { notes: n.results, sessions: s.results, items: i.results, moods, settings: Object.fromEntries(st.results.map((r) => [r.key, r.value])) };
}
// A repeating schedule adds the next session once there is no upcoming one. `repeat_made` remembers the date it last
// added, so deleting that session (to skip a week) doesn't bring it straight back.
async function addRepeatSession(env, d, today) {
  const every = Number(d.settings.repeat_every) || 0;
  if (!every || nextSession(d.sessions, d.items, today)) return false;
  const date = nextRepeatDate(d.sessions, every, today);
  if (!date || d.settings.repeat_made === date) return false;
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare('INSERT INTO therapy_sessions (date, created_at, updated_at) SELECT ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM therapy_sessions WHERE date = ?)').bind(date, now, now, date),
    env.DB.prepare("INSERT INTO settings (key, value) VALUES ('repeat_made', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(date),
  ]);
  return true;
}
async function state(env) {
  const now = Date.now(), today = dayOf(now);
  let d = await loadAll(env);
  if (await addRepeatSession(env, d, today)) d = await loadAll(env);
  const [u, pk] = await env.DB.batch([
    env.DB.prepare('SELECT drafts FROM ai_usage WHERE day = ?').bind(today),
    env.DB.prepare('SELECT id, name, created_at, last_used FROM passkeys ORDER BY created_at'),
  ]);
  return {
    tz: TZ, now, today,
    settings: { therapist: d.settings.therapist || '', repeat_every: Number(d.settings.repeat_every) || 0 },
    notes: d.notes, sessions: d.sessions, items: d.items, moods: d.moods,
    week: weekView(d.notes, d.sessions, d.items, today),
    insights: insights(d.moods, d.notes, d.sessions, today),
    passkeys: pk.results,
    ai: { model: AI_MODEL, draftsToday: u.results[0] ? u.results[0].drafts : 0, limit: DRAFTS_PER_DAY, enabled: !!env.AI },
  };
}

/** Keeps `text` as an earlier version of a session's summary (unless empty or the same as the last one kept). */
async function keepVersion(env, sid, text, tone) {
  if (!text || !text.trim()) return;
  const last = await env.DB.prepare('SELECT text FROM summary_versions WHERE session_id = ? ORDER BY id DESC LIMIT 1').bind(sid).first();
  if (last && last.text === text) return;
  await env.DB.batch([
    env.DB.prepare('INSERT INTO summary_versions (session_id, text, tone, created_at) VALUES (?, ?, ?, ?)').bind(sid, text, tone || null, Date.now()),
    env.DB.prepare('DELETE FROM summary_versions WHERE session_id = ? AND id NOT IN (SELECT id FROM summary_versions WHERE session_id = ? ORDER BY id DESC LIMIT ?)').bind(sid, sid, VERSIONS_KEPT),
  ]);
}

async function draft(env, sid, body) {
  const d = await loadAll(env);
  const session = d.sessions.find((s) => s.id === sid);
  if (!session) return json({ error: 'Not found' }, 404);
  const p = buildSummaryPrompt({ session, items: d.items, notes: d.notes, tone: body.tone, exclude: body.exclude || {} });
  if (p.empty) return json({ error: 'There is nothing to summarize yet. Write some notes for this session first (private notes are never included).' }, 400);
  if (!env.AI) return json({ error: 'Drafting is not available here.' }, 503);
  const today = dayOf(Date.now());
  const u = await env.DB.prepare('SELECT drafts FROM ai_usage WHERE day = ?').bind(today).first();
  if (u && u.drafts >= DRAFTS_PER_DAY) return json({ error: `You've made ${DRAFTS_PER_DAY} drafts today, which is the daily limit. It resets at midnight. You can still edit the last draft by hand.`, limit: true }, 429);
  await env.DB.prepare('INSERT INTO ai_usage (day, drafts) VALUES (?, 1) ON CONFLICT(day) DO UPDATE SET drafts = drafts + 1').bind(today).run();
  let res;
  try {
    res = await env.AI.run(AI_MODEL, { messages: p.messages, reasoning_effort: 'low', max_tokens: 1500, temperature: 0.3 });
  } catch (err) {
    const msg = String((err && err.message) || err);
    // nothing came back, so this attempt doesn't count toward the daily cap
    await env.DB.prepare('UPDATE ai_usage SET drafts = MAX(drafts - 1, 0) WHERE day = ?').bind(today).run();
    if (isQuotaError(msg)) {
      const utcMidnight = new Date(); utcMidnight.setUTCHours(24, 0, 0, 0); // the allowance resets at 00:00 UTC: 7 PM CDT, 6 PM CST
      const reset = new Intl.DateTimeFormat('en-US', { timeZone: TZ, hour: 'numeric' }).format(utcMidnight);
      return json({ error: `Today's free AI allowance on Cloudflare is used up. It resets at ${reset} Central. Your notes are safe, and you can try again then.`, quota: true }, 429);
    }
    console.error('ai error');
    return json({ error: "The drafting service didn't answer. Please try again in a minute." }, 502);
  }
  const text = extractText(res);
  if (!text) return json({ error: "The draft came back empty. Please try again." }, 502);
  await keepVersion(env, sid, session.summary, session.summary_tone); // the box is about to be replaced
  const neurons = res && res.usage && typeof res.usage.neurons === 'number' ? res.usage.neurons : null;
  if (neurons != null) await env.DB.prepare('UPDATE ai_usage SET neurons = neurons + ? WHERE day = ?').bind(neurons, today).run();
  return json({ draft: text, tone: p.tone, used: p.used, model: AI_MODEL, neurons, usage: res && res.usage ? { prompt_tokens: res.usage.prompt_tokens, completion_tokens: res.usage.completion_tokens } : null, draftsToday: (u ? u.drafts : 0) + 1, limit: DRAFTS_PER_DAY });
}

// Restore merges: rows keep their ids, and a row whose id is already here is skipped, so nothing is overwritten.
async function restore(env, body) {
  const b = cleanBackup(body);
  if (!b) return json({ error: "That file isn't a Notes backup." }, 400);
  const total = b.notes.length + b.sessions.length + b.items.length + b.moods.length + b.versions.length;
  if (total > 100000) return json({ error: 'That backup is too large to restore here.' }, 413);
  const P = (sql, ...v) => env.DB.prepare(sql).bind(...v);
  const groups = {
    notes: b.notes.map((r) => P('INSERT OR IGNORE INTO notes (id, text, starred, private, covered_at, covered_session_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', r.id, r.text, r.starred, r.private, r.covered_at, r.covered_session_id, r.created_at, r.updated_at)),
    sessions: b.sessions.map((r) => P('INSERT OR IGNORE INTO therapy_sessions (id, date, discussed, discussed_private, summary, summary_tone, summary_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', r.id, r.date, r.discussed, r.discussed_private, r.summary, r.summary_tone, r.summary_at, r.created_at, r.updated_at)),
    items: b.items.map((r) => P('INSERT OR IGNORE INTO items (id, session_id, kind, text, private, done, done_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', r.id, r.session_id, r.kind, r.text, r.private, r.done, r.done_at, r.created_at)),
    checkins: b.moods.map((r) => P('INSERT OR IGNORE INTO mood_checkins (id, day, score, note, private, session_id, phase, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', r.id, r.day, r.score, r.note, r.private, r.session_id, r.phase, r.created_at)),
    versions: b.versions.map((r) => P('INSERT OR IGNORE INTO summary_versions (id, session_id, text, tone, created_at) VALUES (?, ?, ?, ?, ?)', r.id, r.session_id, r.text, r.tone, r.created_at)),
    tags: b.moods.flatMap((r) => r.tags.map((t) => P('INSERT OR IGNORE INTO mood_tags (mood_id, tag) VALUES (?, ?)', r.id, t))),
    settings: Object.entries(b.settings).map(([k, v]) => P('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)', k, v)),
  };
  const added = {};
  for (const [k, stmts] of Object.entries(groups)) {
    added[k] = 0;
    for (let i = 0; i < stmts.length; i += 100) for (const r of await env.DB.batch(stmts.slice(i, i + 100))) added[k] += r.meta.changes;
  }
  const rows = ['notes', 'sessions', 'items', 'checkins', 'versions'];
  const new_ = rows.reduce((t, k) => t + added[k], 0);
  return json({ ok: true, added, alreadyHere: rows.reduce((t, k) => t + groups[k].length, 0) - new_, skippedBad: b.bad });
}

// ---------- router ----------
async function api(request, env, url) {
  const p = url.pathname, m = request.method;
  if (p === '/api/health' && m === 'GET') return json({ ok: true, constantTime: CT_METHOD, tz: TZ });
  const write = m !== 'GET' && m !== 'HEAD';
  if (write && !csrfOk(request, url)) return json({ error: 'Blocked (bad origin or missing header).' }, 403);
  if (p === '/api/login' && m === 'POST') return login(request, env);
  // signed-out passkey sign-in
  if (p === '/api/passkey/available' && m === 'GET') return json({ available: !!(await env.DB.prepare('SELECT 1 FROM passkeys LIMIT 1').first()) });
  if (p === '/api/passkey/login-options' && m === 'POST') {
    const ids = (await env.DB.prepare('SELECT id FROM passkeys').all()).results.map((r) => r.id);
    if (!ids.length) return json({ error: 'No fingerprint sign-in is set up yet. Use your password.' }, 400);
    const challenge = await newChallenge(env, 'get');
    if (!challenge) return json({ error: 'Too many sign-in attempts right now. Try again in a few minutes.' }, 429);
    return json({ challenge, rpId: url.hostname, allow: ids });
  }
  if (p === '/api/passkey/login' && m === 'POST') return passkeyLogin(request, env, url);

  const s = await getSession(request, env);
  if (!s) return json({ error: 'Signed out' }, 401, { 'set-cookie': clearCookie() });
  const body = write ? await readBody(request) : {};
  const now = Date.now();

  if (p === '/api/me' && m === 'GET') return json({ ok: true, keep: !!s.keep });
  if (p === '/api/state' && m === 'GET') return json(await state(env));
  if (p === '/api/logout' && m === 'POST') {
    await env.DB.prepare('DELETE FROM auth_sessions WHERE token_hash = ?').bind(s.token_hash).run();
    return json({ ok: true }, 200, { 'set-cookie': clearCookie() });
  }
  if (p === '/api/logout-all' && m === 'POST') {
    const r = await env.DB.prepare('DELETE FROM auth_sessions').run();
    return json({ ok: true, ended: r.meta.changes }, 200, { 'set-cookie': clearCookie() });
  }
  if (p === '/api/session/keep' && m === 'POST') {
    const keep = bit(body.keep);
    await env.DB.prepare('UPDATE auth_sessions SET keep = ?, last_seen = ? WHERE token_hash = ?').bind(keep, now, s.token_hash).run();
    return json({ ok: true, keep: !!keep }, 200, { 'set-cookie': setCookie(s.token, keep) });
  }
  if (p === '/api/settings' && m === 'PUT') {
    const set = [];
    if (has(body, 'therapist')) { const t = str(body.therapist, LIM.therapist); if (t == null) return json({ error: 'Nothing to save.' }, 400); set.push(['therapist', t.trim()]); }
    if (has(body, 'repeat_every')) { if (!REPEATS.includes(body.repeat_every)) return json({ error: 'Pick how often sessions repeat.' }, 400); set.push(['repeat_every', String(body.repeat_every)]); }
    if (!set.length) return json({ error: 'Nothing to save.' }, 400);
    await env.DB.batch([
      ...set.map(([k, v]) => env.DB.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').bind(k, v)),
      ...(has(body, 'repeat_every') ? [env.DB.prepare("DELETE FROM settings WHERE key = 'repeat_made'")] : []), // a new schedule starts fresh
    ]);
    return json({ ok: true, ...Object.fromEntries(set.map(([k, v]) => [k, k === 'repeat_every' ? Number(v) : v])) });
  }
  if (p === '/api/prep' && m === 'GET') {
    const d = await loadAll(env);
    return json(prepSheet(d.notes, d.sessions, d.items, dayOf(now), d.settings.therapist || '', d.moods));
  }
  if (p === '/api/export' && m === 'GET') {
    const d = await loadAll(env, true);
    const v = await env.DB.prepare('SELECT id, session_id, text, tone, created_at FROM summary_versions ORDER BY id').all();
    const stamp = dayOf(now);
    return json({ app: 'Notes', exported_at: new Date(now).toISOString(), tz: TZ, settings: d.settings, notes: d.notes, sessions: d.sessions, items: d.items, mood_checkins: d.moods, summary_versions: v.results }, 200, { 'content-disposition': `attachment; filename="notes-backup-${stamp}.json"` });
  }
  if (p === '/api/import' && m === 'POST') return restore(env, body);

  // passkeys (signed in): adding one needs the password again
  if (p === '/api/passkey/register-options' && m === 'POST') {
    const bad = await checkPassword(request, env, body.password, 403);
    if (bad) return bad;
    const challenge = await newChallenge(env, 'create');
    if (!challenge) return json({ error: 'Too many attempts right now. Try again in a few minutes.' }, 429);
    const ids = (await env.DB.prepare('SELECT id FROM passkeys').all()).results.map((r) => r.id);
    return json({ challenge, rpId: url.hostname, userId: USER_ID, exclude: ids });
  }
  if (p === '/api/passkey/register' && m === 'POST') return passkeyRegister(env, url, body);
  const pm = p.match(/^\/api\/passkeys\/([A-Za-z0-9_-]{1,512})$/);
  if (pm && m === 'DELETE') {
    const r = await env.DB.prepare('DELETE FROM passkeys WHERE id = ?').bind(pm[1]).run();
    return r.meta.changes ? json({ ok: true }) : json({ error: 'Not found' }, 404);
  }

  // notes
  if (p === '/api/notes' && m === 'POST') {
    const text = (str(body.text, LIM.note) || '').trim();
    if (!text) return json({ error: 'Write something first.' }, 400);
    const r = await env.DB.prepare('INSERT INTO notes (text, starred, private, created_at, updated_at) VALUES (?, ?, ?, ?, ?) RETURNING id, created_at')
      .bind(text, bit(body.starred), bit(body.private), now, now).first();
    return json({ ok: true, id: r.id, created_at: r.created_at }, 201);
  }
  const nm = p.match(/^\/api\/notes\/(\d{1,12})$/);
  if (nm) {
    const id = Number(nm[1]);
    const n = await env.DB.prepare('SELECT * FROM notes WHERE id = ?').bind(id).first();
    if (!n) return json({ error: 'Not found' }, 404);
    if (m === 'DELETE') { await env.DB.prepare('DELETE FROM notes WHERE id = ?').bind(id).run(); return json({ ok: true }); }
    if (m === 'PUT') {
      const u = { text: n.text, starred: n.starred, private: n.private, covered_at: n.covered_at, covered_session_id: n.covered_session_id };
      if (has(body, 'text')) { const t = (str(body.text, LIM.note) || '').trim(); if (!t) return json({ error: "A note can't be empty. Delete it instead." }, 400); u.text = t; }
      if (has(body, 'starred')) u.starred = bit(body.starred);
      if (has(body, 'private')) u.private = bit(body.private);
      if (has(body, 'covered')) {
        if (body.covered) {
          const sid = body.session_id == null ? null : idOf(body.session_id);
          if (sid != null && (Number.isNaN(sid) || !(await env.DB.prepare('SELECT id FROM therapy_sessions WHERE id = ?').bind(sid).first()))) return json({ error: 'Unknown session.' }, 400);
          u.covered_at = n.covered_at || now; u.covered_session_id = sid ?? n.covered_session_id;
        } else { u.covered_at = null; u.covered_session_id = null; }
      }
      await env.DB.prepare('UPDATE notes SET text = ?, starred = ?, private = ?, covered_at = ?, covered_session_id = ?, updated_at = ? WHERE id = ?')
        .bind(u.text, u.starred, u.private, u.covered_at, u.covered_session_id, now, id).run();
      return json({ ok: true, note: { id, ...u, updated_at: now } });
    }
  }

  // mood check-ins. A before/after check-in replaces that session's earlier one for the same phase.
  const tagRows = (id, tags) => [env.DB.prepare('DELETE FROM mood_tags WHERE mood_id = ?').bind(id), ...tags.map((t) => env.DB.prepare('INSERT INTO mood_tags (mood_id, tag) VALUES (?, ?)').bind(id, t))];
  if (p === '/api/moods' && m === 'POST') {
    const score = Number(body.score);
    if (!Number.isInteger(score) || score < 1 || score > 5) return json({ error: 'Pick a mood from 1 to 5.' }, 400);
    const today = dayOf(now);
    const day = body.day == null ? today : body.day;
    if (!validDay(day) || day > today) return json({ error: 'Pick a valid day (not in the future).' }, 400);
    const phase = body.phase == null ? null : PHASES.includes(body.phase) ? body.phase : undefined;
    if (phase === undefined) return json({ error: 'Unknown phase.' }, 400);
    const sid = body.session_id == null ? null : idOf(body.session_id);
    if ((phase == null) !== (sid == null)) return json({ error: 'A before/after check-in needs a session.' }, 400);
    if (sid != null && (Number.isNaN(sid) || !(await env.DB.prepare('SELECT id FROM therapy_sessions WHERE id = ?').bind(sid).first()))) return json({ error: 'Unknown session.' }, 400);
    const note = (str(body.note, LIM.mood) || '').replace(/\s+/g, ' ').trim();
    const tags = cleanTags(body.tags);
    const ins = env.DB.prepare('INSERT INTO mood_checkins (day, score, note, private, session_id, phase, created_at) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id')
      .bind(day, score, note, bit(body.private), sid, phase, now);
    const r = sid != null
      ? (await env.DB.batch([env.DB.prepare('DELETE FROM mood_tags WHERE mood_id IN (SELECT id FROM mood_checkins WHERE session_id = ? AND phase = ?)').bind(sid, phase), env.DB.prepare('DELETE FROM mood_checkins WHERE session_id = ? AND phase = ?').bind(sid, phase), ins]))[2].results[0]
      : await ins.first();
    if (tags.length) await env.DB.batch(tagRows(r.id, tags));
    return json({ ok: true, id: r.id, day, score, phase, session_id: sid, tags }, 201);
  }
  const mm = p.match(/^\/api\/moods\/(\d{1,12})$/);
  if (mm) {
    const id = Number(mm[1]);
    const mo = await env.DB.prepare('SELECT * FROM mood_checkins WHERE id = ?').bind(id).first();
    if (!mo) return json({ error: 'Not found' }, 404);
    if (m === 'DELETE') { await env.DB.batch([env.DB.prepare('DELETE FROM mood_tags WHERE mood_id = ?').bind(id), env.DB.prepare('DELETE FROM mood_checkins WHERE id = ?').bind(id)]); return json({ ok: true }); }
    if (m === 'PUT') {
      const u = { score: mo.score, note: mo.note, private: mo.private };
      if (has(body, 'score')) { const sc = Number(body.score); if (!Number.isInteger(sc) || sc < 1 || sc > 5) return json({ error: 'Pick a mood from 1 to 5.' }, 400); u.score = sc; }
      if (has(body, 'note')) u.note = (str(body.note, LIM.mood) || '').replace(/\s+/g, ' ').trim();
      if (has(body, 'private')) u.private = bit(body.private);
      await env.DB.batch([
        env.DB.prepare('UPDATE mood_checkins SET score = ?, note = ?, private = ? WHERE id = ?').bind(u.score, u.note, u.private, id),
        ...(has(body, 'tags') ? tagRows(id, cleanTags(body.tags)) : []),
      ]);
      return json({ ok: true, mood: { ...mo, ...u, ...(has(body, 'tags') ? { tags: cleanTags(body.tags) } : {}) } });
    }
  }

  // therapy sessions
  if (p === '/api/sessions' && m === 'POST') {
    const date = validDay(body.date) ? body.date : dayOf(now);
    const r = await env.DB.prepare('INSERT INTO therapy_sessions (date, created_at, updated_at) VALUES (?, ?, ?) RETURNING id').bind(date, now, now).first();
    return json({ ok: true, id: r.id, date }, 201);
  }
  const sm = p.match(/^\/api\/sessions\/(\d{1,12})(\/items|\/draft|\/versions|\/versions\/(\d{1,12})\/restore)?$/);
  if (sm) {
    const id = Number(sm[1]);
    const ses = await env.DB.prepare('SELECT * FROM therapy_sessions WHERE id = ?').bind(id).first();
    if (!ses) return json({ error: 'Not found' }, 404);
    if (sm[2] === '/draft' && m === 'POST') return draft(env, id, body);
    if (sm[2] === '/versions' && m === 'GET') {
      const v = await env.DB.prepare('SELECT id, text, tone, created_at FROM summary_versions WHERE session_id = ? ORDER BY id DESC').bind(id).all();
      return json({ versions: v.results });
    }
    if (sm[3] && m === 'POST') {
      const v = await env.DB.prepare('SELECT id, text, tone FROM summary_versions WHERE id = ? AND session_id = ?').bind(Number(sm[3]), id).first();
      if (!v) return json({ error: 'Not found' }, 404);
      await keepVersion(env, id, ses.summary, ses.summary_tone); // the summary being replaced becomes a version too
      await env.DB.prepare('UPDATE therapy_sessions SET summary = ?, summary_tone = ?, summary_at = ?, updated_at = ? WHERE id = ?').bind(v.text, v.tone, now, now, id).run();
      return json({ ok: true, summary: v.text, summary_tone: v.tone, summary_at: now });
    }
    if (sm[2] === '/items' && m === 'POST') {
      const kind = body.kind === 'homework' ? 'homework' : body.kind === 'takeaway' ? 'takeaway' : null;
      const text = (str(body.text, LIM.item) || '').trim();
      if (!kind || !text) return json({ error: 'Write something first.' }, 400);
      const r = await env.DB.prepare('INSERT INTO items (session_id, kind, text, private, created_at) VALUES (?, ?, ?, ?, ?) RETURNING id').bind(id, kind, text, bit(body.private), now).first();
      return json({ ok: true, id: r.id }, 201);
    }
    if (!sm[2] && m === 'PUT') {
      const u = { date: ses.date, discussed: ses.discussed, discussed_private: ses.discussed_private, summary: ses.summary, summary_tone: ses.summary_tone, summary_at: ses.summary_at };
      if (has(body, 'date')) { if (!validDay(body.date)) return json({ error: 'Pick a valid date.' }, 400); u.date = body.date; }
      if (has(body, 'discussed')) u.discussed = str(body.discussed, LIM.discussed) ?? u.discussed;
      if (has(body, 'discussed_private')) u.discussed_private = bit(body.discussed_private);
      if (has(body, 'summary')) { u.summary = str(body.summary, LIM.summary) ?? u.summary; u.summary_at = now; if (typeof body.summary_tone === 'string' && Object.hasOwn(TONES, body.summary_tone)) u.summary_tone = body.summary_tone; }
      await env.DB.prepare('UPDATE therapy_sessions SET date = ?, discussed = ?, discussed_private = ?, summary = ?, summary_tone = ?, summary_at = ?, updated_at = ? WHERE id = ?')
        .bind(u.date, u.discussed, u.discussed_private, u.summary, u.summary_tone, u.summary_at, now, id).run();
      return json({ ok: true, session: { id, ...u, updated_at: now } });
    }
    if (!sm[2] && m === 'DELETE') {
      await env.DB.batch([
        env.DB.prepare('DELETE FROM items WHERE session_id = ?').bind(id),
        env.DB.prepare('DELETE FROM summary_versions WHERE session_id = ?').bind(id),
        env.DB.prepare('UPDATE notes SET covered_session_id = NULL WHERE covered_session_id = ?').bind(id),
        env.DB.prepare('UPDATE mood_checkins SET session_id = NULL, phase = NULL WHERE session_id = ?').bind(id), // keep the mood history
        env.DB.prepare('DELETE FROM therapy_sessions WHERE id = ?').bind(id),
      ]);
      return json({ ok: true });
    }
  }
  const im = p.match(/^\/api\/items\/(\d{1,12})$/);
  if (im) {
    const id = Number(im[1]);
    const it = await env.DB.prepare('SELECT * FROM items WHERE id = ?').bind(id).first();
    if (!it) return json({ error: 'Not found' }, 404);
    if (m === 'DELETE') { await env.DB.prepare('DELETE FROM items WHERE id = ?').bind(id).run(); return json({ ok: true }); }
    if (m === 'PUT') {
      const u = { text: it.text, private: it.private, done: it.done, done_at: it.done_at };
      if (has(body, 'text')) { const t = (str(body.text, LIM.item) || '').trim(); if (!t) return json({ error: "This can't be empty. Delete it instead." }, 400); u.text = t; }
      if (has(body, 'private')) u.private = bit(body.private);
      if (has(body, 'done')) { u.done = bit(body.done); u.done_at = u.done ? (it.done_at || now) : null; }
      await env.DB.prepare('UPDATE items SET text = ?, private = ?, done = ?, done_at = ? WHERE id = ?').bind(u.text, u.private, u.done, u.done_at, id).run();
      return json({ ok: true, item: { id, ...u } });
    }
  }
  return json({ error: 'Not found' }, 404);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    try {
      if (url.pathname.startsWith('/api/')) return withSec(await api(request, env, url));
      if (request.method !== 'GET' && request.method !== 'HEAD') return withSec(new Response('Method not allowed', { status: 405 }));
      const name = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
      const res = serveAsset(name, request);
      return withSec(res || new Response('Not found', { status: 404, headers: { 'content-type': 'text/plain' } }));
    } catch (err) {
      console.error('error', err && err.name);
      return withSec(json({ error: 'Something went wrong.' }, 500));
    }
  },
};
