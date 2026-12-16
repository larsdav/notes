// Notes: Cloudflare Worker (static assets inlined) + D1 + Workers AI. Single user, signed in through Cloudflare Access.
import { ASSETS, ASSET_VERSION } from './assets.gen.js';
import { TZ, LIM, dayOf, validDay, atDay, lastHeld, moodPoints, onThisDay, isScore, prepSheet, buildSummaryPrompt, extractText, isQuotaError, insights, PHASES, cleanTags, nextSession, nextRepeatDate, prefixOf, manifestFor, REPEATS, TONES, cleanBackup, BACKUPS_KEPT, backupName, isBackupName, sessionReminder, addDays, customTags, CUSTOM_TAGS_MAX, MOOD_TAGS, TRASH_DAYS, validMonth, journalText, checkField } from './logic.js';
import { teamIssuer, listOf, keyStore, verifyAccess } from './access.js';
import { mcpFetch } from './mcp.js';

const AI_MODEL = '@cf/openai/gpt-oss-120b';
const DRAFTS_PER_DAY = 20;
const VERSIONS_KEPT = 10;                           // earlier summaries per session
const MAIL_FROM = 'notes@loonharbor.com';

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

// ---------- sign-in (Cloudflare Access) ----------
// Settings (Worker variables, not secrets): ACCESS_TEAM_DOMAIN (<team>.cloudflareaccess.com), ACCESS_AUD (the Access
// application's AUD tag), ACCESS_EMAILS (who may use the app) and, optionally, ACCESS_SERVICE_TOKENS (service token
// client ids, for the live tests) and ACCESS_MCP_AUD (the AUD tag of the separate Access application that covers /mcp,
// the AI connection; without it /mcp doesn't exist). Local dev only: ACCESS_DEV_CERTS holds test signing keys, and is refused anywhere
// but localhost so it can never open the real app.
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const keyStores = new Map(); // issuer -> key lookup, kept while the isolate lives
function accessKeys(issuer, env, dev) {
  const id = dev ? 'dev:' + env.ACCESS_DEV_CERTS : issuer;
  if (!keyStores.has(id)) {
    keyStores.set(id, keyStore(dev ? async () => JSON.parse(env.ACCESS_DEV_CERTS) : async () => {
      const r = await fetch(issuer + '/cdn-cgi/access/certs');
      if (!r.ok) throw new Error('certs ' + r.status);
      return r.json();
    }));
  }
  return keyStores.get(id);
}
/**
 * { user } when the request carries a valid Access token for an allowed email; { error, status } otherwise.
 * `mcp`: the token must be for the AI connection's own Access application (ACCESS_MCP_AUD) and for a person, never a
 * service token. Each audience opens only its own side: an app sign-in can't call /mcp, and an AI's token can't call /api.
 */
async function accessUser(request, env, url, mcp = false) {
  // ACCESS_AUD may list several audiences: this app's own Access application and Home's (larsdav/home), which
  // forwards /notes/ here. The AI connection's audience stays its own.
  const issuer = teamIssuer(env.ACCESS_TEAM_DOMAIN), aud = mcp ? String(env.ACCESS_MCP_AUD || '').trim() : listOf(env.ACCESS_AUD);
  const emails = listOf(env.ACCESS_EMAILS), services = mcp ? [] : listOf(env.ACCESS_SERVICE_TOKENS);
  const dev = !!env.ACCESS_DEV_CERTS;
  if (!issuer || !aud.length || !(emails.length || services.length) || (dev && !LOCAL_HOSTS.has(url.hostname))) return { error: 'Sign-in is not configured yet.', status: 503 };
  const token = request.headers.get('cf-access-jwt-assertion');
  if (!token) return { error: 'Signed out', status: 401 };
  let user = null;
  try { user = await verifyAccess(token, { issuer, aud, emails, services, getKey: accessKeys(issuer, env, dev) }); } catch {}
  return user ? { user } : { error: 'Signed out', status: 401 };
}
const csrfOk = (request, url) => request.headers.get('x-notes') === '1' && request.headers.get('origin') === url.origin;

// A JSON body that is null, a number or an array would otherwise crash `body.x` / `has(body, x)` with a 500.
async function readBody(request) {
  const b = await request.json().catch(() => null);
  return b && typeof b === 'object' && !Array.isArray(b) ? b : {};
}
// A session id from the client: a positive integer, else NaN (so it fails the lookup instead of binding NaN).
const idOf = (v) => (Number.isSafeInteger(Number(v)) && Number(v) > 0 ? Number(v) : NaN);

// ---------- data ----------
const str = (v, max) => (typeof v === 'string' ? v.replace(/\r/g, '').slice(0, max) : null);
const bit = (v) => (v ? 1 : 0);
const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
// An edit writes only the columns it changes (`ch`), never the whole row it read: an autosave and a quick toggle
// (star, private, covered) can arrive together, and rewriting the full row would put back the other's old value.
const updateRow = (env, table, id, ch) => {
  const cols = Object.keys(ch);
  return cols.length ? env.DB.prepare(`UPDATE ${table} SET ${cols.map((c) => c + ' = ?').join(', ')} WHERE id = ?`).bind(...cols.map((c) => ch[c]), id) : null;
};
// The journal's own tables (mood and tags on an entry) are made here, once per isolate, so the code never runs against
// a database that doesn't have them yet. The same statements are in schema.sql.
let schemaReady = null;
const ensureSchema = (env) => (schemaReady ||= env.DB.batch([
  env.DB.prepare('CREATE TABLE IF NOT EXISTS entry_mood (note_id INTEGER PRIMARY KEY, score INTEGER NOT NULL) WITHOUT ROWID'),
  env.DB.prepare('CREATE TABLE IF NOT EXISTS entry_tags (note_id INTEGER NOT NULL, tag TEXT NOT NULL, PRIMARY KEY (note_id, tag)) WITHOUT ROWID'),
  env.DB.prepare('CREATE TABLE IF NOT EXISTS entry_passage (note_id INTEGER PRIMARY KEY, text TEXT NOT NULL) WITHOUT ROWID'),
  env.DB.prepare('CREATE TABLE IF NOT EXISTS ai_shared (kind TEXT NOT NULL, ref_id INTEGER NOT NULL, PRIMARY KEY (kind, ref_id)) WITHOUT ROWID'),
  env.DB.prepare('CREATE TABLE IF NOT EXISTS trash (id INTEGER PRIMARY KEY, kind TEXT NOT NULL, ref_id INTEGER NOT NULL, data TEXT NOT NULL, deleted_at INTEGER NOT NULL)'),
  env.DB.prepare('CREATE TABLE IF NOT EXISTS ai_log (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, tool TEXT NOT NULL, ok INTEGER NOT NULL)'),
]).catch((err) => { schemaReady = null; throw err; }));
// An entry's optional mood and tags: the statements that set them (null / [] clears).
const entryMood = (env, id, mood) => (mood == null ? env.DB.prepare('DELETE FROM entry_mood WHERE note_id = ?').bind(id) : env.DB.prepare('INSERT INTO entry_mood (note_id, score) VALUES (?, ?) ON CONFLICT(note_id) DO UPDATE SET score = excluded.score').bind(id, mood));
const entryTags = (env, id, tags) => [env.DB.prepare('DELETE FROM entry_tags WHERE note_id = ?').bind(id), ...tags.map((t) => env.DB.prepare('INSERT INTO entry_tags (note_id, tag) VALUES (?, ?)').bind(id, t))];
// The passage picked out of an entry for a session (null / '' clears), and whether a connected AI may read a thing.
const entryPassage = (env, id, text) => (text ? env.DB.prepare('INSERT INTO entry_passage (note_id, text) VALUES (?, ?) ON CONFLICT(note_id) DO UPDATE SET text = excluded.text').bind(id, text) : env.DB.prepare('DELETE FROM entry_passage WHERE note_id = ?').bind(id));
const aiShare = (env, kind, id, on) => (on ? env.DB.prepare('INSERT OR IGNORE INTO ai_shared (kind, ref_id) VALUES (?, ?)').bind(kind, id) : env.DB.prepare('DELETE FROM ai_shared WHERE kind = ? AND ref_id = ?').bind(kind, id));
const NOTE_COLS = 'id, text, starred, private, covered_at, covered_session_id, created_at, updated_at';
/** Entry rows with their mood, tags, passage and AI flag added (for the reads that don't go through loadAll). */
async function decorate(env, rows) {
  if (!rows.length) return [];
  await ensureSchema(env);
  const [em, et, ep, sh] = await env.DB.batch([
    env.DB.prepare('SELECT note_id, score FROM entry_mood'), env.DB.prepare('SELECT note_id, tag FROM entry_tags'),
    env.DB.prepare('SELECT note_id, text FROM entry_passage'), env.DB.prepare("SELECT ref_id FROM ai_shared WHERE kind = 'note'"),
  ]);
  const mood = new Map(em.results.map((r) => [r.note_id, r.score])), pas = new Map(ep.results.map((r) => [r.note_id, r.text])), ai = new Set(sh.results.map((r) => r.ref_id)), tags = new Map();
  for (const t of et.results) tags.set(t.note_id, [...(tags.get(t.note_id) || []), t.tag]);
  return rows.map((x) => ({ ...x, mood: mood.get(x.id) ?? null, tags: cleanTags(tags.get(x.id) || []), passage: pas.get(x.id) || null, ai: ai.has(x.id) ? 1 : 0 }));
}
/** Every entry of one Chicago month ('YYYY-MM'), oldest first. Reads a day either side in UTC, then keeps the month's own days. */
async function monthNotes(env, month) {
  const y = +month.slice(0, 4), mo = +month.slice(5, 7);
  const r = await env.DB.prepare(`SELECT ${NOTE_COLS} FROM notes WHERE created_at >= ? AND created_at < ? ORDER BY created_at, id`).bind(Date.UTC(y, mo - 1, 1) - 864e5, Date.UTC(y, mo, 1) + 2 * 864e5).all();
  return decorate(env, r.results.filter((n) => dayOf(n.created_at).startsWith(month)));
}
/** mood from a request body: undefined when absent, null to clear, 1-5, or NaN when it isn't one of those. */
const moodOf = (body) => (!has(body, 'mood') ? undefined : body.mood == null ? null : isScore(body.mood) ? body.mood : NaN);

// The limits keep the app's responses small (the newest rows win); the backup (all = true) never leaves rows out.
async function loadAll(env, all = false) {
  const lim = (n) => (all ? '' : ` LIMIT ${n}`);
  await ensureSchema(env);
  const [n, s, i, st, mo, tg, em, et, ep, sh] = await env.DB.batch([
    env.DB.prepare('SELECT id, text, starred, private, covered_at, covered_session_id, created_at, updated_at FROM notes ORDER BY created_at DESC' + lim(2000)),
    env.DB.prepare('SELECT id, date, discussed, discussed_private, summary, summary_tone, summary_at, created_at, updated_at FROM therapy_sessions ORDER BY date DESC, id DESC' + lim(500)),
    env.DB.prepare('SELECT * FROM (SELECT id, session_id, kind, text, private, done, done_at, created_at FROM items ORDER BY id DESC' + lim(5000) + ') ORDER BY id'),
    env.DB.prepare('SELECT key, value FROM settings'),
    env.DB.prepare('SELECT * FROM (SELECT id, day, score, note, private, session_id, phase, created_at FROM mood_checkins ORDER BY day DESC, created_at DESC' + lim(10000) + ') ORDER BY day, created_at'),
    env.DB.prepare('SELECT mood_id, tag FROM mood_tags'),
    env.DB.prepare('SELECT note_id, score FROM entry_mood'),
    env.DB.prepare('SELECT note_id, tag FROM entry_tags'),
    env.DB.prepare('SELECT note_id, text FROM entry_passage'),
    env.DB.prepare('SELECT kind, ref_id FROM ai_shared'),
  ]);
  const tags = new Map();
  for (const t of tg.results) tags.set(t.mood_id, [...(tags.get(t.mood_id) || []), t.tag]);
  const moods = mo.results.map((m) => ({ ...m, tags: cleanTags(tags.get(m.id) || []) }));
  const eMood = new Map(em.results.map((r) => [r.note_id, r.score])), eTags = new Map();
  for (const t of et.results) eTags.set(t.note_id, [...(eTags.get(t.note_id) || []), t.tag]);
  const pas = new Map(ep.results.map((r) => [r.note_id, r.text])), shared = new Set(sh.results.map((r) => r.kind + ':' + r.ref_id));
  const notes = n.results.map((x) => ({ ...x, mood: eMood.get(x.id) ?? null, tags: cleanTags(eTags.get(x.id) || []), passage: pas.get(x.id) || null, ai: shared.has('note:' + x.id) ? 1 : 0 }));
  const sessions = s.results.map((x) => ({ ...x, ai: shared.has('session:' + x.id) ? 1 : 0 }));
  return { notes, sessions, items: i.results, moods, settings: Object.fromEntries(st.results.map((r) => [r.key, r.value])) };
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
// The AI connection (/mcp) exists only once its Access application's AUD tag is set. What it may do is the owner's
// choice in Settings, all off by default: read at all (ai_connect), add entries (ai_write), and how much it reads
// (ai_scope: 'marked' = only entries and sessions marked for it, 'all' = everything not private).
const mcpOn = (env) => !!String(env.ACCESS_MCP_AUD || '').trim();
const AI_SCOPES = ['marked', 'all'];
const aiScope = (settings) => (settings.ai_scope === 'all' ? 'all' : 'marked');
const AI_LOG_KEPT = 200;
const mcpCtx = (env) => ({
  now: () => Date.now(),
  load: () => loadAll(env),
  settings: async () => {
    const r = await env.DB.prepare("SELECT key, value FROM settings WHERE key IN ('ai_connect', 'ai_write', 'ai_scope')").all();
    const st = Object.fromEntries(r.results.map((x) => [x.key, x.value]));
    return { read: st.ai_connect === '1', write: st.ai_connect === '1' && st.ai_write === '1', scope: aiScope(st) };
  },
  // which tool ran and when, never what was asked or answered
  log: async (tool, ok) => {
    await ensureSchema(env);
    await env.DB.batch([
      env.DB.prepare('INSERT INTO ai_log (at, tool, ok) VALUES (?, ?, ?)').bind(Date.now(), String(tool).slice(0, 40), bit(ok)),
      env.DB.prepare('DELETE FROM ai_log WHERE id NOT IN (SELECT id FROM ai_log ORDER BY id DESC LIMIT ?)').bind(AI_LOG_KEPT),
    ]);
  },
  // an entry the assistant wrote is one it may read back
  addEntry: async (text, starred, mood) => {
    await ensureSchema(env);
    const now = Date.now();
    const r = await env.DB.prepare('INSERT INTO notes (text, starred, private, created_at, updated_at) VALUES (?, ?, 0, ?, ?) RETURNING id, created_at').bind(text, bit(starred), now, now).first();
    await env.DB.batch([aiShare(env, 'note', r.id, true), ...(mood != null ? [entryMood(env, r.id, mood)] : [])]);
    return r;
  },
});
// The app is sent the recent entries in full, plus the ones a session needs (flagged or covered); older months are
// fetched as they are opened (/api/notes?month=) and search asks the server (/api/search).
const RECENT_DAYS = 62;
async function state(env) {
  const now = Date.now(), today = dayOf(now);
  let d = await loadAll(env);
  if (await addRepeatSession(env, d, today)) d = await loadAll(env);
  const [u, all, last] = await env.DB.batch([
    env.DB.prepare('SELECT drafts FROM ai_usage WHERE day = ?').bind(today),
    env.DB.prepare('SELECT created_at FROM notes'),
    env.DB.prepare('SELECT MAX(at) AS at FROM ai_log'),
  ]);
  const days = {};
  for (const r of all.results) { const k = dayOf(r.created_at); days[k] = (days[k] || 0) + 1; }
  const from = addDays(today, -RECENT_DAYS);
  return {
    tz: TZ, now, today,
    settings: { therapist: d.settings.therapist || '', repeat_every: Number(d.settings.repeat_every) || 0, remind: d.settings.remind !== '0', ai_connect: d.settings.ai_connect === '1', ai_write: d.settings.ai_write === '1', ai_scope: aiScope(d.settings), tags: customTags(d.settings.tags) },
    features: { email: !!env.EMAIL, backups: !!env.BACKUPS, mcp: mcpOn(env) },
    notes: d.notes.filter((n) => dayOf(n.created_at) >= from || n.starred || n.covered_session_id != null), notesFrom: from, days,
    sessions: d.sessions, items: d.items, moods: d.moods,
    lastSession: lastHeld(d.sessions, d.items, today), nextSession: nextSession(d.sessions, d.items, today),
    onThisDay: onThisDay(d.notes, today),
    insights: insights(moodPoints(d.notes, d.moods), d.notes, d.sessions, today),
    ai: { model: AI_MODEL, draftsToday: u.results[0] ? u.results[0].drafts : 0, limit: DRAFTS_PER_DAY, enabled: !!env.AI, lastUsed: (last.results[0] && last.results[0].at) || null },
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

/** Takes one of today's drafts in one statement: the row is added, or raised, only while it is under DRAFTS_PER_DAY, and
 * it hands back the new count when it was. A read and a separate add would let drafts asked for together all pass at
 * 19. The count with this draft; 0 when the day's drafts are used up; null when the count could not be read or written
 * (the draft is refused then, never let through). */
async function takeDraft(env, today) {
  try {
    const r = await env.DB.prepare('INSERT INTO ai_usage (day, drafts) SELECT ?, 1 WHERE ? > 0 ON CONFLICT(day) DO UPDATE SET drafts = drafts + 1 WHERE drafts < ? RETURNING drafts')
      .bind(today, DRAFTS_PER_DAY, DRAFTS_PER_DAY).first();
    return r ? Number(r.drafts) || 0 : 0;
  } catch {
    return null;
  }
}

async function draft(env, sid, body) {
  const d = await loadAll(env);
  const session = d.sessions.find((s) => s.id === sid);
  if (!session) return json({ error: 'Not found' }, 404);
  const p = buildSummaryPrompt({ session, items: d.items, notes: d.notes, tone: body.tone, exclude: body.exclude || {} });
  if (p.empty) return json({ error: 'There is nothing to summarize yet. Write some notes for this session first (private notes are never included).' }, 400);
  if (!env.AI) return json({ error: 'Drafting is not available here.' }, 503);
  const today = dayOf(Date.now());
  const took = await takeDraft(env, today);
  if (took === null) return json({ error: "Couldn't check today's drafting limit just now. Please try again in a minute." }, 503);
  if (!took) return json({ error: `You've made ${DRAFTS_PER_DAY} drafts today, which is the daily limit. It resets at midnight. You can still edit the last draft by hand.`, limit: true }, 429);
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
  return json({ draft: text, tone: p.tone, used: p.used, model: AI_MODEL, neurons, usage: res && res.usage ? { prompt_tokens: res.usage.prompt_tokens, completion_tokens: res.usage.completion_tokens } : null, draftsToday: took, limit: DRAFTS_PER_DAY });
}

// Restore merges: rows keep their ids, and a row whose id is already here is skipped, so nothing is overwritten.
async function restore(env, body) {
  await ensureSchema(env);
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
    settings: Object.entries(b.settings).map(([k, v]) => P('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)', k, v)),
  };
  const added = {};
  const insertedMoods = new Set(), insertedNotes = new Set(), insertedSessions = new Set(); // check-in and entry ids this restore actually added
  for (const [k, stmts] of Object.entries(groups)) {
    added[k] = 0;
    for (let i = 0; i < stmts.length; i += 100) {
      const res = await env.DB.batch(stmts.slice(i, i + 100));
      res.forEach((r, j) => { added[k] += r.meta.changes; if (k === 'checkins' && r.meta.changes) insertedMoods.add(b.moods[i + j].id); if (k === 'notes' && r.meta.changes) insertedNotes.add(b.notes[i + j].id); if (k === 'sessions' && r.meta.changes) insertedSessions.add(b.sessions[i + j].id); });
    }
  }
  // tags only for the check-ins added above: a check-in that was already here keeps its own tags (restore never changes rows)
  // the same for an entry's mood and tags
  const mine = b.notes.filter((r) => insertedNotes.has(r.id));
  const tagStmts = [
    ...b.moods.filter((r) => insertedMoods.has(r.id)).flatMap((r) => r.tags.map((t) => P('INSERT OR IGNORE INTO mood_tags (mood_id, tag) VALUES (?, ?)', r.id, t))),
    ...mine.filter((r) => r.mood != null).map((r) => P('INSERT OR IGNORE INTO entry_mood (note_id, score) VALUES (?, ?)', r.id, r.mood)),
    ...mine.flatMap((r) => r.tags.map((t) => P('INSERT OR IGNORE INTO entry_tags (note_id, tag) VALUES (?, ?)', r.id, t))),
    ...mine.filter((r) => r.passage).map((r) => P('INSERT OR IGNORE INTO entry_passage (note_id, text) VALUES (?, ?)', r.id, r.passage)),
    ...mine.filter((r) => r.ai).map((r) => P("INSERT OR IGNORE INTO ai_shared (kind, ref_id) VALUES ('note', ?)", r.id)),
    ...b.sessions.filter((r) => r.ai && insertedSessions.has(r.id)).map((r) => P("INSERT OR IGNORE INTO ai_shared (kind, ref_id) VALUES ('session', ?)", r.id)),
  ];
  added.tags = 0;
  for (let i = 0; i < tagStmts.length; i += 100) for (const r of await env.DB.batch(tagStmts.slice(i, i + 100))) added.tags += r.meta.changes;
  const rows = ['notes', 'sessions', 'items', 'checkins', 'versions'];
  const new_ = rows.reduce((t, k) => t + added[k], 0);
  return json({ ok: true, added, alreadyHere: rows.reduce((t, k) => t + groups[k].length, 0) - new_, skippedBad: b.bad });
}

// ---------- daily backup (R2), emptying the trash, and the evening-before reminder (email), from the daily cron ----------
async function exportData(env, now) {
  const d = await loadAll(env, true);
  const v = await env.DB.prepare('SELECT id, session_id, text, tone, created_at FROM summary_versions ORDER BY id').all();
  return { app: 'Notes', exported_at: new Date(now).toISOString(), tz: TZ, settings: d.settings, notes: d.notes, sessions: d.sessions, items: d.items, mood_checkins: d.moods, summary_versions: v.results };
}
/** Newest first: [{ name, day, size }]. */
async function listBackups(env) {
  if (!env.BACKUPS) return [];
  const { objects } = await env.BACKUPS.list({ prefix: 'notes-backup-' });
  return objects.filter((o) => isBackupName(o.key)).map((o) => ({ name: o.key, day: o.key.slice(13, 23), size: o.size })).sort((a, b) => (a.name < b.name ? 1 : -1));
}
/** Writes today's copy (the same file as "Download my data"; a second one the same day replaces it) and keeps the newest BACKUPS_KEPT. */
async function saveBackup(env, now) {
  const name = backupName(dayOf(now)), body = JSON.stringify(await exportData(env, now));
  await env.BACKUPS.put(name, body, { httpMetadata: { contentType: 'application/json; charset=utf-8' } });
  const old = (await listBackups(env)).slice(BACKUPS_KEPT).map((b) => b.name);
  if (old.length) await env.BACKUPS.delete(old);
  return { name, size: body.length };
}
const mailTo = (env) => listOf(env.ACCESS_EMAILS)[0] || '';
async function sendMail(env, mail) {
  const to = mailTo(env);
  if (!to) throw new Error('no address');
  await env.EMAIL.send({ to, from: { email: env.MAIL_FROM || MAIL_FROM, name: 'Notes' }, subject: mail.subject, text: mail.text, html: mail.html });
}
/** Once a day (early evening, Central). Logs what it did, never what the notes say. */
async function daily(env, now = Date.now()) {
  const today = dayOf(now), done = [];
  try { // entries deleted more than TRASH_DAYS ago go for good
    await ensureSchema(env);
    const r = await env.DB.prepare('DELETE FROM trash WHERE deleted_at < ?').bind(now - TRASH_DAYS * 864e5).run();
    if (r.meta.changes) done.push('trash emptied of ' + r.meta.changes);
  } catch (err) { console.error('trash failed', err && err.name); }
  if (env.BACKUPS) {
    try { const b = await saveBackup(env, now); done.push('backup ' + b.name); } catch (err) { console.error('backup failed', err && err.name); done.push('backup failed'); }
  }
  if (env.EMAIL) {
    try {
      const d = await loadAll(env);
      const mail = d.settings.remind !== '0' ? sessionReminder(d.notes, d.sessions, d.items, today, env.APP_URL || '') : null;
      // one reminder per session date: the marker is written only once the email has gone
      if (mail && d.settings.reminded_for !== mail.for) {
        await sendMail(env, mail);
        await env.DB.prepare("INSERT INTO settings (key, value) VALUES ('reminded_for', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(mail.for).run();
        done.push('reminder');
      }
    } catch (err) { console.error('reminder failed', err && err.name); done.push('reminder failed'); }
  }
  return done;
}

// ---------- router ----------
async function api(request, env, url, user) {
  const p = url.pathname, m = request.method;
  if (p === '/api/health' && m === 'GET') return json({ ok: true, tz: TZ });
  const write = m !== 'GET' && m !== 'HEAD';
  if (write && !csrfOk(request, url)) return json({ error: 'Blocked (bad origin or missing header).' }, 403);
  const body = write ? await readBody(request) : {};
  const now = Date.now();

  if (p === '/api/me' && m === 'GET') return json({ ok: true, email: user.email || null });
  if (p === '/api/state' && m === 'GET') return json(await state(env));
  if (p === '/api/settings' && m === 'PUT') {
    const set = [];
    if (has(body, 'therapist')) { const t = str(body.therapist, LIM.therapist); if (t == null) return json({ error: 'Nothing to save.' }, 400); set.push(['therapist', t.trim()]); }
    if (has(body, 'remind')) set.push(['remind', body.remind ? '1' : '0']);
    if (has(body, 'ai_connect')) set.push(['ai_connect', body.ai_connect ? '1' : '0']);
    if (has(body, 'ai_write')) set.push(['ai_write', body.ai_write ? '1' : '0']);
    if (has(body, 'ai_scope')) { if (!AI_SCOPES.includes(body.ai_scope)) return json({ error: 'Pick what the AI may read.' }, 400); set.push(['ai_scope', body.ai_scope]); }
    if (has(body, 'tags')) { // the owner's own tags (the built-in ones are always there)
      if (!Array.isArray(body.tags)) return json({ error: checkField('tag', '_') }, 400);
      for (const t of body.tags) { const bad = checkField('tag', t, {}); if (bad) return json({ error: bad }, 400); }
      const own = cleanTags(body.tags, 1000).filter((t) => !MOOD_TAGS.includes(t));
      if (own.length > CUSTOM_TAGS_MAX) return json({ error: checkField('tag', own[own.length - 1], { ownCount: own.length - 1 }) }, 400);
      set.push(['tags', JSON.stringify(customTags(JSON.stringify(body.tags)))]);
    }
    if (has(body, 'repeat_every')) { if (!REPEATS.includes(body.repeat_every)) return json({ error: 'Pick how often sessions repeat.' }, 400); set.push(['repeat_every', String(body.repeat_every)]); }
    if (!set.length) return json({ error: 'Nothing to save.' }, 400);
    await env.DB.batch([
      ...set.map(([k, v]) => env.DB.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').bind(k, v)),
      ...(has(body, 'repeat_every') ? [env.DB.prepare("DELETE FROM settings WHERE key = 'repeat_made'")] : []), // a new schedule starts fresh
    ]);
    return json({ ok: true, ...Object.fromEntries(set.map(([k, v]) => [k, k === 'repeat_every' ? Number(v) : k === 'tags' ? JSON.parse(v) : k === 'remind' || k === 'ai_connect' || k === 'ai_write' ? v === '1' : v])) });
  }
  if (p === '/api/prep' && m === 'GET') {
    const d = await loadAll(env);
    return json(prepSheet(d.notes, d.sessions, d.items, dayOf(now), d.settings.therapist || '', moodPoints(d.notes, d.moods)));
  }
  if (p === '/api/export' && m === 'GET') {
    return json(await exportData(env, now), 200, { 'content-disposition': `attachment; filename="${backupName(dayOf(now))}"` });
  }
  // the weekly copies in R2: list them, make one now, download one by its exact name
  if (p === '/api/backups' && m === 'GET') return json({ available: !!env.BACKUPS, kept: BACKUPS_KEPT, backups: await listBackups(env) });
  if (p === '/api/backups' && m === 'POST') {
    if (!env.BACKUPS) return json({ error: 'Automatic backups are not set up here.' }, 503);
    const made = await saveBackup(env, now);
    return json({ ok: true, ...made, backups: await listBackups(env) });
  }
  const bm = p.match(/^\/api\/backups\/([\w.-]{1,40})$/);
  if (bm && m === 'GET') {
    const o = isBackupName(bm[1]) && env.BACKUPS ? await env.BACKUPS.get(bm[1]) : null;
    if (!o) return json({ error: 'Not found' }, 404);
    return new Response(o.body, { headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'content-disposition': `attachment; filename="${bm[1]}"` } });
  }
  if (p === '/api/remind/test' && m === 'POST') {
    if (!env.EMAIL) return json({ error: 'Email is not set up here.' }, 503);
    // sends tomorrow's reminder as it would read; with no session tomorrow, a short note that says so
    const d = await loadAll(env);
    const mail = sessionReminder(d.notes, d.sessions, d.items, dayOf(now), env.APP_URL || url.origin) || { subject: 'Notes: test reminder', text: `Reminders work. There is no session tomorrow, so this is only a test.\n${env.APP_URL || url.origin}`, html: `<p>Reminders work. There is no session tomorrow, so this is only a test.</p>` };
    try { await sendMail(env, mail); } catch (err) { console.error('reminder test', err && err.name); return json({ error: "The email couldn't be sent. Check Email Routing in Cloudflare." }, 502); }
    return json({ ok: true, to: mailTo(env).replace(/^(.).*@/, '$1***@') });
  }
  if (p === '/api/import' && m === 'POST') return restore(env, body);

  // journal entries (the `notes` table). An entry has text, and optionally a mood (1-5), tags, a "bring to session"
  // star and a day other than today (back-dated; never the future).
  const dayArg = (v) => (validDay(v) && v <= dayOf(now) ? v : null);
  if (p === '/api/notes' && m === 'GET') { // one month of the journal
    const month = url.searchParams.get('month');
    if (!validMonth(month)) return json({ error: 'Pick a month.' }, 400);
    return json({ month, notes: await monthNotes(env, month) });
  }
  const jm = p.match(/^\/api\/journal\/(\d{4}-\d{2})\.md$/);
  if (jm && m === 'GET') { // the same month as a text file to keep
    if (!validMonth(jm[1])) return json({ error: 'Not found' }, 404);
    return new Response(journalText(await monthNotes(env, jm[1]), jm[1]), { headers: { 'content-type': 'text/markdown; charset=utf-8', 'cache-control': 'no-store', 'content-disposition': `attachment; filename="journal-${jm[1]}.md"` } });
  }
  if (p === '/api/search' && m === 'POST') { // entries with every word, newest first (sessions and homework are searched in the app)
    const words = [...new Set((str(body.q, 200) || '').toLowerCase().split(/\s+/).filter(Boolean))].slice(0, 8);
    if (!words.length) return json({ notes: [] });
    const r = await env.DB.prepare(`SELECT ${NOTE_COLS} FROM notes WHERE ${words.map(() => "text LIKE ? ESCAPE '\\'").join(' AND ')} ORDER BY created_at DESC, id DESC LIMIT 100`).bind(...words.map((w) => '%' + w.replace(/[\\%_]/g, '\\$&') + '%')).all();
    return json({ notes: await decorate(env, r.results) });
  }
  if (p === '/api/notes' && m === 'POST') {
    const text = (str(body.text, LIM.note) || '').trim();
    const bad = checkField('entryText', text);
    if (bad) return json({ error: bad }, 400);
    const mood = moodOf(body) ?? null;
    if (Number.isNaN(mood)) return json({ error: 'Pick a mood from 1 to 5.' }, 400);
    const badDay = body.day == null ? null : typeof body.day !== 'string' || !body.day ? 'Pick today or an earlier day.' : checkField('entryDay', body.day, { today: dayOf(now) });
    if (badDay) return json({ error: badDay }, 400);
    const day = body.day == null ? null : body.day;
    await ensureSchema(env);
    const at = day && day !== dayOf(now) ? atDay(day, now) : now;
    const r = await env.DB.prepare('INSERT INTO notes (text, starred, private, created_at, updated_at) VALUES (?, ?, ?, ?, ?) RETURNING id, created_at')
      .bind(text, bit(body.starred), bit(body.private), at, now).first();
    const tags = cleanTags(body.tags);
    const extra = [...(mood != null ? [entryMood(env, r.id, mood)] : []), ...(tags.length ? entryTags(env, r.id, tags) : []), ...(body.ai ? [aiShare(env, 'note', r.id, true)] : [])];
    if (extra.length) await env.DB.batch(extra);
    return json({ ok: true, id: r.id, created_at: r.created_at, mood, tags }, 201);
  }
  const nm = p.match(/^\/api\/notes\/(\d{1,12})$/);
  if (nm) {
    const id = Number(nm[1]);
    const n = await env.DB.prepare('SELECT * FROM notes WHERE id = ?').bind(id).first();
    if (!n) return json({ error: 'Not found' }, 404);
    await ensureSchema(env);
    if (m === 'DELETE') {
      // kept in Recently deleted for TRASH_DAYS, unless it is a draft the writing box is throwing away (discard)
      const keep = body.discard ? [] : [env.DB.prepare("INSERT INTO trash (kind, ref_id, data, deleted_at) VALUES ('note', ?, ?, ?)").bind(id, JSON.stringify((await decorate(env, [n]))[0]), now)];
      await env.DB.batch([...keep, entryMood(env, id, null), entryTags(env, id, [])[0], entryPassage(env, id, null), aiShare(env, 'note', id, false), env.DB.prepare('DELETE FROM notes WHERE id = ?').bind(id)]);
      return json({ ok: true, trashed: !body.discard });
    }
    if (m === 'PUT') {
      const ch = {};
      if (has(body, 'text')) { const t = (str(body.text, LIM.note) || '').trim(); if (!t) return json({ error: "An entry can't be empty. Delete it instead." }, 400); ch.text = t; }
      if (has(body, 'starred')) ch.starred = bit(body.starred);
      if (has(body, 'private')) ch.private = bit(body.private);
      // a passage picked out of the entry for the session: setting one flags the entry, un-flagging clears it
      let passage;
      if (has(body, 'passage')) {
        if (body.passage != null && typeof body.passage !== 'string') return json({ error: 'Pick some text.' }, 400);
        passage = (str(body.passage || '', LIM.passage) || '').trim() || null;
        if (passage) ch.starred = 1;
      }
      if (ch.starred === 0) passage = null;
      if (has(body, 'day')) { const day = dayArg(body.day); if (!day) return json({ error: 'Pick a valid day (not in the future).' }, 400); if (day !== dayOf(n.created_at)) ch.created_at = atDay(day, n.created_at); }
      const mood = moodOf(body);
      if (Number.isNaN(mood)) return json({ error: 'Pick a mood from 1 to 5.' }, 400);
      if (has(body, 'covered')) {
        if (body.covered) {
          const sid = body.session_id == null ? null : idOf(body.session_id);
          if (sid != null && (Number.isNaN(sid) || !(await env.DB.prepare('SELECT id FROM therapy_sessions WHERE id = ?').bind(sid).first()))) return json({ error: 'Unknown session.' }, 400);
          ch.covered_at = n.covered_at || now; ch.covered_session_id = sid ?? n.covered_session_id;
        } else { ch.covered_at = null; ch.covered_session_id = null; }
      }
      const tags = has(body, 'tags') ? cleanTags(body.tags) : undefined;
      await env.DB.batch([updateRow(env, 'notes', id, { ...ch, updated_at: now }), ...(mood !== undefined ? [entryMood(env, id, mood)] : []), ...(tags ? entryTags(env, id, tags) : []),
        ...(passage !== undefined ? [entryPassage(env, id, passage)] : []), ...(has(body, 'ai') ? [aiShare(env, 'note', id, !!body.ai)] : [])]);
      const u = { text: n.text, starred: n.starred, private: n.private, covered_at: n.covered_at, covered_session_id: n.covered_session_id, created_at: n.created_at, ...ch };
      return json({ ok: true, note: { id, ...u, updated_at: now, ...(mood !== undefined ? { mood } : {}), ...(tags ? { tags } : {}), ...(passage !== undefined ? { passage } : {}), ...(has(body, 'ai') ? { ai: bit(body.ai) } : {}) } });
    }
  }

  // recently deleted entries: listed, put back, or removed for good
  const trashRow = (r) => { let d = {}; try { d = JSON.parse(r.data); } catch {} return { r, d }; };
  if (p === '/api/trash' && m === 'GET') {
    await ensureSchema(env);
    const rows = await env.DB.prepare('SELECT id, data, deleted_at FROM trash WHERE deleted_at >= ? ORDER BY deleted_at DESC, id DESC LIMIT 200').bind(now - TRASH_DAYS * 864e5).all();
    return json({ days: TRASH_DAYS, items: rows.results.map(trashRow).map(({ r, d }) => ({ id: r.id, deleted_at: r.deleted_at, created_at: d.created_at || null, text: String(d.text || '').slice(0, 400), long: String(d.text || '').length > 400, days_left: Math.max(0, TRASH_DAYS - Math.floor((now - r.deleted_at) / 864e5)) })) });
  }
  if (p === '/api/trash' && m === 'DELETE') { await ensureSchema(env); const r = await env.DB.prepare('DELETE FROM trash').run(); return json({ ok: true, removed: r.meta.changes }); }
  const tm = p.match(/^\/api\/trash\/(\d{1,12})(\/restore)?$/);
  if (tm) {
    await ensureSchema(env);
    const row = await env.DB.prepare('SELECT id, data, deleted_at FROM trash WHERE id = ?').bind(Number(tm[1])).first();
    if (!row) return json({ error: 'Not found' }, 404);
    if (!tm[2] && m === 'DELETE') { await env.DB.prepare('DELETE FROM trash WHERE id = ?').bind(row.id).run(); return json({ ok: true }); }
    if (tm[2] && m === 'POST') {
      const one = cleanBackup({ app: 'Notes', notes: [trashRow(row).d] }); // the same checks as a restore from a file
      const e = one && one.notes[0];
      if (!e) return json({ error: "That entry can't be put back." }, 400);
      // its old id if that is still free, else a new one
      const free = !(await env.DB.prepare('SELECT 1 FROM notes WHERE id = ?').bind(e.id).first());
      const ses = e.covered_session_id != null && (await env.DB.prepare('SELECT id FROM therapy_sessions WHERE id = ?').bind(e.covered_session_id).first()) ? e.covered_session_id : null;
      const ins = await env.DB.prepare(`INSERT INTO notes (${free ? 'id, ' : ''}text, starred, private, covered_at, covered_session_id, created_at, updated_at) VALUES (${free ? '?, ' : ''}?, ?, ?, ?, ?, ?, ?) RETURNING id`)
        .bind(...(free ? [e.id] : []), e.text, e.starred, e.private, e.covered_at, ses, e.created_at, e.updated_at).first();
      await env.DB.batch([entryMood(env, ins.id, e.mood), ...entryTags(env, ins.id, e.tags), entryPassage(env, ins.id, e.passage), aiShare(env, 'note', ins.id, !!e.ai), env.DB.prepare('DELETE FROM trash WHERE id = ?').bind(row.id)]);
      return json({ ok: true, id: ins.id, created_at: e.created_at });
    }
  }
  // what a connected AI did: which tool and when, the newest first (never what was asked or answered)
  if (p === '/api/ai-log' && m === 'GET') {
    await ensureSchema(env);
    const r = await env.DB.prepare('SELECT at, tool, ok FROM ai_log ORDER BY id DESC LIMIT 30').all();
    return json({ kept: AI_LOG_KEPT, log: r.results });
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
      const ch = {};
      if (has(body, 'score')) { const sc = Number(body.score); if (!Number.isInteger(sc) || sc < 1 || sc > 5) return json({ error: 'Pick a mood from 1 to 5.' }, 400); ch.score = sc; }
      if (has(body, 'note')) ch.note = (str(body.note, LIM.mood) || '').replace(/\s+/g, ' ').trim();
      if (has(body, 'private')) ch.private = bit(body.private);
      const stmts = [updateRow(env, 'mood_checkins', id, ch), ...(has(body, 'tags') ? tagRows(id, cleanTags(body.tags)) : [])].filter(Boolean);
      if (stmts.length) await env.DB.batch(stmts);
      return json({ ok: true, mood: { ...mo, ...ch, ...(has(body, 'tags') ? { tags: cleanTags(body.tags) } : {}) } });
    }
  }

  // therapy sessions
  if (p === '/api/sessions' && m === 'POST') {
    const bad = checkField('sessionDate', body.date);
    if (bad) return json({ error: bad }, 400);
    const date = body.date;
    const r = await env.DB.prepare('INSERT INTO therapy_sessions (date, created_at, updated_at) VALUES (?, ?, ?) RETURNING id').bind(date, now, now).first();
    return json({ ok: true, id: r.id, date }, 201);
  }
  const sm = p.match(/^\/api\/sessions\/(\d{1,12})(\/items|\/draft|\/versions|\/versions\/(\d{1,12})\/restore)?$/);
  if (sm) {
    const id = Number(sm[1]);
    const ses = await env.DB.prepare('SELECT * FROM therapy_sessions WHERE id = ?').bind(id).first();
    if (!ses) return json({ error: 'Not found' }, 404);
    await ensureSchema(env);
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
      const bad = kind ? checkField('itemText', text, { item: kind }) : 'Write something first.';
      if (bad) return json({ error: bad }, 400);
      const r = await env.DB.prepare('INSERT INTO items (session_id, kind, text, private, created_at) VALUES (?, ?, ?, ?, ?) RETURNING id').bind(id, kind, text, bit(body.private), now).first();
      return json({ ok: true, id: r.id }, 201);
    }
    if (!sm[2] && m === 'PUT') {
      const ch = {};
      if (has(body, 'date')) { if (!validDay(body.date)) return json({ error: 'Pick a valid date.' }, 400); ch.date = body.date; }
      if (has(body, 'discussed')) { const t = str(body.discussed, LIM.discussed); if (t != null) ch.discussed = t; }
      if (has(body, 'discussed_private')) ch.discussed_private = bit(body.discussed_private);
      if (has(body, 'summary')) { const t = str(body.summary, LIM.summary); if (t != null) ch.summary = t; ch.summary_at = now; if (typeof body.summary_tone === 'string' && Object.hasOwn(TONES, body.summary_tone)) ch.summary_tone = body.summary_tone; }
      await env.DB.batch([updateRow(env, 'therapy_sessions', id, { ...ch, updated_at: now }), ...(has(body, 'ai') ? [aiShare(env, 'session', id, !!body.ai)] : [])]);
      const u = { date: ses.date, discussed: ses.discussed, discussed_private: ses.discussed_private, summary: ses.summary, summary_tone: ses.summary_tone, summary_at: ses.summary_at, ...ch };
      return json({ ok: true, session: { id, ...u, updated_at: now, ...(has(body, 'ai') ? { ai: bit(body.ai) } : {}) } });
    }
    if (!sm[2] && m === 'DELETE') {
      await env.DB.batch([
        env.DB.prepare('DELETE FROM items WHERE session_id = ?').bind(id),
        env.DB.prepare('DELETE FROM summary_versions WHERE session_id = ?').bind(id),
        env.DB.prepare('UPDATE notes SET covered_session_id = NULL WHERE covered_session_id = ?').bind(id),
        env.DB.prepare('UPDATE mood_checkins SET session_id = NULL, phase = NULL WHERE session_id = ?').bind(id), // keep the mood history
        aiShare(env, 'session', id, false),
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
      const ch = {};
      if (has(body, 'text')) { const t = (str(body.text, LIM.item) || '').trim(); if (!t) return json({ error: "This can't be empty. Delete it instead." }, 400); ch.text = t; }
      if (has(body, 'private')) ch.private = bit(body.private);
      if (has(body, 'done')) { ch.done = bit(body.done); ch.done_at = ch.done ? (it.done_at || now) : null; }
      const upd = updateRow(env, 'items', id, ch);
      if (upd) await upd.run();
      return json({ ok: true, item: { id, text: it.text, private: it.private, done: it.done, done_at: it.done_at, ...ch } });
    }
  }
  return json({ error: 'Not found' }, 404);
}

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(daily(env).then((done) => console.log(JSON.stringify({ event: 'daily_job', done }))).catch((err) => console.error('daily job', err && err.name)));
  },
  async fetch(request, env) {
    const url = new URL(request.url);
    try {
      // The AI connection: its own Access application and audience, and nothing unless ACCESS_MCP_AUD is set.
      if (url.pathname === '/mcp') {
        if (!mcpOn(env)) return withSec(json({ error: 'Not found' }, 404));
        const ai = await accessUser(request, env, url, true);
        const res = ai.error ? json({ error: ai.error }, ai.status) : await mcpFetch(request, url, mcpCtx(env));
        if (res.status >= 400) console.warn(JSON.stringify({ event: 'request_failed', method: request.method, path: url.pathname, status: res.status }));
        return withSec(res);
      }
      // Everything, the page included, needs a valid Access sign-in (Access normally stops anyone else before this).
      const who = await accessUser(request, env, url);
      if (who.error) {
        if (url.pathname.startsWith('/api/')) return withSec(json({ error: who.error }, who.status));
        return withSec(new Response(who.status === 503 ? 'Sign-in is not configured yet.' : 'Please sign in through Cloudflare Access.', { status: who.status, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' } }));
      }
      if (url.pathname.startsWith('/api/')) {
        const res = await api(request, env, url, who.user);
        // one line per failed request for Workers Logs: no headers, query text or note content
        if (res.status >= 400) console.warn(JSON.stringify({ event: 'request_failed', method: request.method, path: url.pathname, status: res.status }));
        return withSec(res);
      }
      if (request.method !== 'GET' && request.method !== 'HEAD') return withSec(new Response('Method not allowed', { status: 405 }));
      const name = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
      let res = serveAsset(name, request);
      const prefix = prefixOf(request.headers.get('x-forwarded-prefix'));
      if (res && prefix && name === 'manifest.webmanifest' && res.status === 200) { // its own install identity inside Home
        const headers = new Headers(res.headers); headers.delete('etag'); headers.delete('content-length');
        res = new Response(manifestFor(await res.text(), prefix), { status: 200, headers });
      }
      return withSec(res || new Response('Not found', { status: 404, headers: { 'content-type': 'text/plain' } }));
    } catch (err) {
      console.error('error', err && err.name);
      return withSec(json({ error: 'Something went wrong.' }, 500));
    }
  },
};
export const _internals = { draft, DRAFTS_PER_DAY }; // for tests
