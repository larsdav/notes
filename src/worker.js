// Notes: Cloudflare Worker (static assets inlined) + D1 + Workers AI. Single user.
import { ASSETS, ASSET_VERSION } from './assets.gen.js';
import { TZ, dayOf, validDay, sessionValid, weekView, prepSheet, buildSummaryPrompt, extractText, isQuotaError, insights, ipKey, PHASES } from './logic.js';

const COOKIE = '__Host-wn';
const MAX_FAILS = 5, FAIL_WINDOW_MS = 15 * 60e3;   // per IP (IPv6 grouped by /64)
const TOTAL_FAILS = 10;                             // from any IP, same window
const GLOBAL_FAILS = 20, GLOBAL_WINDOW_MS = 60e3;   // hard throttle
const KEEP_COOKIE_S = 30 * 86400;
const AI_MODEL = '@cf/openai/gpt-oss-120b';
const DRAFTS_PER_DAY = 20;
const LIM = { note: 4000, discussed: 20000, item: 1000, summary: 10000, therapist: 80, mood: 200 };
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
const sha256 = (s) => crypto.subtle.digest('SHA-256', enc.encode(s));
const CT_METHOD = typeof crypto !== 'undefined' && crypto.subtle && typeof crypto.subtle.timingSafeEqual === 'function' ? 'native' : 'manual';
// The secret holds "v1:<salt hex>:<sha256 hex of salt + password>" (scripts/mk-deploy.mjs), so the plain
// password is never stored in Cloudflare or passed through the deploy tool.
async function passwordMatches(given, secret) {
  const m = /^v1:([0-9a-f]{32}):([0-9a-f]{64})$/.exec(secret || '');
  if (!m) return false;
  const a = await sha256(m[1] + given);
  const b = Uint8Array.from(m[2].match(/../g), (h) => parseInt(h, 16)).buffer;
  if (CT_METHOD === 'native') return crypto.subtle.timingSafeEqual(a, b);
  const x = new Uint8Array(a), y = new Uint8Array(b);
  let d = 0; for (let i = 0; i < x.length; i++) d |= x[i] ^ y[i];
  return d === 0;
}
function randomToken() {
  const b = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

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

async function login(request, env) {
  const body = await readBody(request);
  if (typeof body.password !== 'string' || !body.password || body.password.length > 1024) return json({ error: 'Enter your password.' }, 400);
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
  if (!(await passwordMatches(body.password, env.PASSWORD_HASH))) {
    await env.DB.prepare('DELETE FROM login_attempts WHERE at < ?').bind(now - 86400e3).run();
    const left = Math.min(MAX_FAILS - m0.n, TOTAL_FAILS - t0.n);
    return json({ error: left > 0 ? `That password didn't work. ${left} ${left === 1 ? 'try' : 'tries'} left.` : "That password didn't work. Sign-in is paused for 15 minutes." }, 401);
  }
  const keep = body.keep ? 1 : 0;
  const token = randomToken();
  await env.DB.batch([
    env.DB.prepare('INSERT INTO auth_sessions (token_hash, created_at, last_seen, keep) VALUES (?, ?, ?, ?)').bind(hex(await sha256(token)), now, now, keep),
    env.DB.prepare('DELETE FROM login_attempts'),
    env.DB.prepare('DELETE FROM auth_sessions WHERE created_at < ? OR last_seen < ? OR (keep = 0 AND last_seen < ?)').bind(now - 30 * 86400e3, now - 14 * 86400e3, now - 30 * 60e3),
  ]);
  return json({ ok: true, keep: !!keep }, 200, { 'set-cookie': setCookie(token, keep) });
}

// ---------- data ----------
const str = (v, max) => (typeof v === 'string' ? v.replace(/\r/g, '').slice(0, max) : null);
const bit = (v) => (v ? 1 : 0);
const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
// The limits keep the app's responses small; the backup (all = true) must never leave rows out.
async function loadAll(env, all = false) {
  const lim = (n) => (all ? '' : ` LIMIT ${n}`);
  const [n, s, i, st, mo] = await env.DB.batch([
    env.DB.prepare('SELECT id, text, starred, private, covered_at, covered_session_id, created_at, updated_at FROM notes ORDER BY created_at DESC' + lim(2000)),
    env.DB.prepare('SELECT id, date, discussed, discussed_private, summary, summary_tone, summary_at, created_at, updated_at FROM therapy_sessions ORDER BY date DESC, id DESC' + lim(500)),
    env.DB.prepare('SELECT id, session_id, kind, text, private, done, done_at, created_at FROM items ORDER BY id' + lim(5000)),
    env.DB.prepare('SELECT key, value FROM settings'),
    env.DB.prepare('SELECT id, day, score, note, private, session_id, phase, created_at FROM mood_checkins ORDER BY day, created_at' + lim(10000)),
  ]);
  return { notes: n.results, sessions: s.results, items: i.results, moods: mo.results, settings: Object.fromEntries(st.results.map((r) => [r.key, r.value])) };
}
async function state(env) {
  const d = await loadAll(env);
  const now = Date.now(), today = dayOf(now);
  const u = await env.DB.prepare('SELECT drafts FROM ai_usage WHERE day = ?').bind(today).first();
  return {
    tz: TZ, now, today,
    settings: { therapist: d.settings.therapist || '' },
    notes: d.notes, sessions: d.sessions, items: d.items, moods: d.moods,
    week: weekView(d.notes, d.sessions, d.items, today),
    insights: insights(d.moods, d.notes, d.sessions, today),
    ai: { model: AI_MODEL, draftsToday: u ? u.drafts : 0, limit: DRAFTS_PER_DAY, enabled: !!env.AI },
  };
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
  const neurons = res && res.usage && typeof res.usage.neurons === 'number' ? res.usage.neurons : null;
  if (neurons != null) await env.DB.prepare('UPDATE ai_usage SET neurons = neurons + ? WHERE day = ?').bind(neurons, today).run();
  return json({ draft: text, tone: p.tone, used: p.used, model: AI_MODEL, neurons, usage: res && res.usage ? { prompt_tokens: res.usage.prompt_tokens, completion_tokens: res.usage.completion_tokens } : null, draftsToday: (u ? u.drafts : 0) + 1, limit: DRAFTS_PER_DAY });
}

// ---------- router ----------
async function api(request, env, url) {
  const p = url.pathname, m = request.method;
  if (p === '/api/health' && m === 'GET') return json({ ok: true, constantTime: CT_METHOD, tz: TZ });
  const write = m !== 'GET' && m !== 'HEAD';
  if (write && !csrfOk(request, url)) return json({ error: 'Blocked (bad origin or missing header).' }, 403);
  if (p === '/api/login' && m === 'POST') return login(request, env);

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
    const t = str(body.therapist, LIM.therapist);
    if (t == null) return json({ error: 'Nothing to save.' }, 400);
    await env.DB.prepare("INSERT INTO settings (key, value) VALUES ('therapist', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(t.trim()).run();
    return json({ ok: true, therapist: t.trim() });
  }
  if (p === '/api/prep' && m === 'GET') {
    const d = await loadAll(env);
    return json(prepSheet(d.notes, d.sessions, d.items, dayOf(now), d.settings.therapist || '', d.moods));
  }
  if (p === '/api/export' && m === 'GET') {
    const d = await loadAll(env, true);
    const stamp = dayOf(now);
    return json({ app: 'Notes', exported_at: new Date(now).toISOString(), tz: TZ, settings: d.settings, notes: d.notes, sessions: d.sessions, items: d.items, mood_checkins: d.moods }, 200, { 'content-disposition': `attachment; filename="notes-backup-${stamp}.json"` });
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
    const ins = env.DB.prepare('INSERT INTO mood_checkins (day, score, note, private, session_id, phase, created_at) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id')
      .bind(day, score, note, bit(body.private), sid, phase, now);
    const r = sid != null
      ? (await env.DB.batch([env.DB.prepare('DELETE FROM mood_checkins WHERE session_id = ? AND phase = ?').bind(sid, phase), ins]))[1].results[0]
      : await ins.first();
    return json({ ok: true, id: r.id, day, score, phase, session_id: sid }, 201);
  }
  const mm = p.match(/^\/api\/moods\/(\d{1,12})$/);
  if (mm) {
    const id = Number(mm[1]);
    const mo = await env.DB.prepare('SELECT * FROM mood_checkins WHERE id = ?').bind(id).first();
    if (!mo) return json({ error: 'Not found' }, 404);
    if (m === 'DELETE') { await env.DB.prepare('DELETE FROM mood_checkins WHERE id = ?').bind(id).run(); return json({ ok: true }); }
    if (m === 'PUT') {
      const u = { score: mo.score, note: mo.note, private: mo.private };
      if (has(body, 'score')) { const sc = Number(body.score); if (!Number.isInteger(sc) || sc < 1 || sc > 5) return json({ error: 'Pick a mood from 1 to 5.' }, 400); u.score = sc; }
      if (has(body, 'note')) u.note = (str(body.note, LIM.mood) || '').replace(/\s+/g, ' ').trim();
      if (has(body, 'private')) u.private = bit(body.private);
      await env.DB.prepare('UPDATE mood_checkins SET score = ?, note = ?, private = ? WHERE id = ?').bind(u.score, u.note, u.private, id).run();
      return json({ ok: true, mood: { ...mo, ...u } });
    }
  }

  // therapy sessions
  if (p === '/api/sessions' && m === 'POST') {
    const date = validDay(body.date) ? body.date : dayOf(now);
    const r = await env.DB.prepare('INSERT INTO therapy_sessions (date, created_at, updated_at) VALUES (?, ?, ?) RETURNING id').bind(date, now, now).first();
    return json({ ok: true, id: r.id, date }, 201);
  }
  const sm = p.match(/^\/api\/sessions\/(\d{1,12})(\/items|\/draft)?$/);
  if (sm) {
    const id = Number(sm[1]);
    const ses = await env.DB.prepare('SELECT * FROM therapy_sessions WHERE id = ?').bind(id).first();
    if (!ses) return json({ error: 'Not found' }, 404);
    if (sm[2] === '/draft' && m === 'POST') return draft(env, id, body);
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
      if (has(body, 'summary')) { u.summary = str(body.summary, LIM.summary) ?? u.summary; u.summary_at = now; if (typeof body.summary_tone === 'string' && /^(warm|short|detailed)$/.test(body.summary_tone)) u.summary_tone = body.summary_tone; }
      await env.DB.prepare('UPDATE therapy_sessions SET date = ?, discussed = ?, discussed_private = ?, summary = ?, summary_tone = ?, summary_at = ?, updated_at = ? WHERE id = ?')
        .bind(u.date, u.discussed, u.discussed_private, u.summary, u.summary_tone, u.summary_at, now, id).run();
      return json({ ok: true, session: { id, ...u, updated_at: now } });
    }
    if (!sm[2] && m === 'DELETE') {
      await env.DB.batch([
        env.DB.prepare('DELETE FROM items WHERE session_id = ?').bind(id),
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
