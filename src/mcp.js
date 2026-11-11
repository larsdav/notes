// The AI connection: a Model Context Protocol (MCP) server at /mcp, so an assistant the owner connects (for example
// Claude) can read the journal and add an entry. Streamable HTTP, stateless: every POST is one JSON-RPC message and gets one
// JSON answer; no sessions, no streams. No libraries.
//
// What the AI can see is decided in one place, `aiVisible`: anything marked "Keep private" is removed before any tool
// runs, the same rule as the summary draft, and unless the owner chose "everything not private" it sees only the
// entries and sessions they marked for it. The therapist's name is never included. If the owner allows it, the AI can
// add an entry; it cannot change or delete anything. Every tool call is logged by name and time, never by content.
// No I/O here except through `ctx` ({ load, addEntry, settings, log, now }), so it runs in the Worker and in `node --test`.
import { TZ, LIM, dayOf, toLocal, validDay, prepSheet, insights, moodPoints, isScore, cleanTag, topicText, MOOD_LABELS } from './logic.js';

/** Protocol versions this server speaks, newest first. */
export const MCP_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'];
const SERVER = { name: 'notes', title: 'Notes', version: '1.0.0' };
const INSTRUCTIONS = [
  'This is one person\'s private journal: dated entries (some with a mood from 1 rough to 5 great, and tags), plus their therapy sessions: what was discussed, takeaways and homework. An entry flagged bring_to_session is something they want to raise at the next session.',
  `Days and times are ${TZ}.`,
  'You see only what the owner lets you: by default just the entries and sessions they marked for you, and never anything marked private. You cannot tell how much is left out; never assume you see everything.',
  'It is sensitive. Use it to help the owner reflect; quote it back only as far as they ask, and never diagnose.',
  'If the owner has allowed it, you can add an entry with add_entry, only when they ask you to save something. You cannot edit or delete.',
].join(' ');
const MAX_BODY = 100000, MAX_BATCH = 20, SNIP = 600;

// ---------- what the AI may see ----------
/**
 * The data the AI may see. Always without anything private: private entries, items and check-ins, and private "what
 * we discussed" text. With scope 'marked' (the default) it is further cut down to the entries and sessions the owner
 * marked for the AI: an unmarked session goes entirely (with its items and its before/after moods), and old check-ins
 * that belong to no session go too. `moods` is every mood left: the check-ins plus the mood on each remaining entry.
 */
export function aiVisible(d, scope = 'marked') {
  const all = scope === 'all';
  const notes = d.notes.filter((n) => !n.private && (all || n.ai));
  const sessions = d.sessions.filter((s) => all || s.ai).map((s) => (s.discussed_private ? { ...s, discussed: '' } : s));
  const sid = new Set(sessions.map((s) => s.id));
  return {
    notes, sessions,
    items: d.items.filter((i) => !i.private && sid.has(i.session_id)),
    moods: moodPoints(notes, d.moods.filter((m) => !m.private && (m.session_id != null ? sid.has(m.session_id) : all))),
  };
}
const byNewest = (a, b) => (b.created_at - a.created_at) || (b.id - a.id);
const inRange = (day, from, to) => (!from || day >= from) && (!to || day <= to);
const entryRow = (n) => ({ id: n.id, written: toLocal(n.created_at), text: n.text, ...(n.mood != null ? { mood: n.mood } : {}), ...(n.tags && n.tags.length ? { tags: n.tags } : {}), ...(n.starred ? { bring_to_session: true, covered_in_session: !!n.covered_at, ...(n.passage ? { passage_for_session: n.passage } : {}) } : {}) });
const moodRow = (m) => ({ day: m.day, score: m.score, label: MOOD_LABELS[m.score] || '', ...(m.tags && m.tags.length ? { tags: m.tags } : {}), ...(m.note ? { note: m.note } : {}), ...(m.phase ? { session_phase: m.phase } : {}) });

/** Entries, newest first. `v` is already aiVisible. */
export function listEntries(v, { from, to, limit = 30, tag } = {}) {
  const xs = v.notes.filter((n) => inRange(dayOf(n.created_at), from, to) && (!tag || (n.tags || []).includes(tag))).sort(byNewest);
  return { entries: xs.slice(0, limit).map(entryRow), more: Math.max(0, xs.length - limit) };
}
/** One session in full (minus private parts). */
export function sessionView(v, s) {
  const mine = v.items.filter((i) => i.session_id === s.id);
  const mood = (ph) => { const m = v.moods.filter((x) => x.session_id === s.id && x.phase === ph).sort(byNewest)[0]; return m ? m.score : null; };
  return {
    id: s.id, date: s.date,
    discussed: s.discussed || '',
    takeaways: mine.filter((i) => i.kind === 'takeaway').map((i) => i.text),
    homework: mine.filter((i) => i.kind === 'homework').map((i) => ({ text: i.text, done: !!i.done })),
    summary: s.summary || '',
    mood_before: mood('before'), mood_after: mood('after'),
    topics_covered: v.notes.filter((n) => n.covered_session_id === s.id).map(topicText),
  };
}
export function listSessions(v, { from, to, limit = 10 } = {}) {
  const xs = v.sessions.filter((s) => inRange(s.date, from, to)).sort((a, b) => (a.date === b.date ? b.id - a.id : a.date < b.date ? 1 : -1));
  return { sessions: xs.slice(0, limit).map((s) => sessionView(v, s)), more: Math.max(0, xs.length - limit) };
}
/** Moods in a range (oldest first; from entries and check-ins alike) with the average per day and per tag. */
export function moodView(v, today, { from, to } = {}) {
  const xs = v.moods.filter((m) => inRange(m.day, from, to));
  const ins = insights(xs, [], [], today);
  return { moods: xs.slice(-300).map(moodRow), by_day: ins.byDay.slice(-120), by_tag: ins.tags, count: xs.length };
}
const snippet = (text, words) => {
  if (text.length <= SNIP) return text;
  const at = Math.max(0, Math.min(...words.map((w) => text.toLowerCase().indexOf(w)).filter((i) => i >= 0)) - 150);
  return (at ? '…' : '') + text.slice(at, at + SNIP) + (at + SNIP < text.length ? '…' : '');
};
/** Every word must match, as in the app's own search. Newest first. */
export function search(v, query, limit = 20) {
  const words = String(query || '').toLowerCase().split(/\s+/).filter(Boolean).slice(0, 12);
  if (!words.length) return { results: [], more: 0 };
  const hit = (t) => { const l = String(t || '').toLowerCase(); return words.every((w) => l.includes(w)); };
  const dateOf = new Map(v.sessions.map((s) => [s.id, s.date]));
  const out = [];
  for (const n of v.notes) if (hit(n.text)) out.push({ type: 'entry', id: n.id, date: dayOf(n.created_at), text: n.text });
  for (const s of v.sessions) {
    if (hit(s.discussed)) out.push({ type: 'session_discussed', session_id: s.id, date: s.date, text: s.discussed });
    if (hit(s.summary)) out.push({ type: 'session_summary', session_id: s.id, date: s.date, text: s.summary });
  }
  for (const i of v.items) if (hit(i.text)) out.push({ type: i.kind, session_id: i.session_id, date: dateOf.get(i.session_id) || null, text: i.text });
  for (const m of v.moods) if (hit(m.note)) out.push({ type: 'mood_note', date: m.day, score: m.score, text: m.note });
  out.sort((a, b) => (a.date === b.date ? 0 : (a.date || '') < (b.date || '') ? 1 : -1));
  return { results: out.slice(0, limit).map((r) => ({ ...r, text: snippet(r.text, words) })), more: Math.max(0, out.length - limit) };
}
/** Where things stand today, from what the AI may see (`v` is already aiVisible), minus the therapist's name. */
export function overview(v, today) {
  const p = prepSheet(v.notes, v.sessions, v.items, today, '', v.moods);
  const ins = insights(v.moods, v.notes, v.sessions, today);
  const clip = (t) => (t.length > SNIP ? t.slice(0, SNIP) + '…' : t);
  return {
    today, timezone: TZ,
    latest_entries: [...v.notes].sort(byNewest).slice(0, 5).map((n) => ({ ...entryRow(n), text: clip(n.text) })),
    next_session: p.next, last_session: p.lastSession,
    bring_to_session: p.starred.map((n) => ({ id: n.id, written: toLocal(n.created_at), text: n.text })),
    open_homework: p.homework.map((h) => ({ text: h.text, from_session: h.from })),
    mood_since_last_session: p.mood.n ? { count: p.mood.n, average: p.mood.avg, low: p.mood.low, high: p.mood.high } : null,
    mood_7_day_average: ins.avg7,
    words_that_come_up: ins.words.map((w) => w.word),
    totals: { entries: v.notes.length, days_written: ins.writing.days, sessions: v.sessions.length },
  };
}

// ---------- tools ----------
const DAY = { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' };
const range = { from: { ...DAY, description: 'First day to include, YYYY-MM-DD.' }, to: { ...DAY, description: 'Last day to include, YYYY-MM-DD.' } };
const lim = (max, def) => ({ type: 'integer', minimum: 1, maximum: max, description: `How many to return (default ${def}, at most ${max}).` });
const obj = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const RO = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
export const TOOLS = [
  { name: 'get_overview', title: 'Overview', annotations: RO, inputSchema: obj({}),
    description: 'Where things stand today: the five latest journal entries (long ones cut short), the next and last therapy session, entries flagged to bring to the session, open homework, recent mood, and words that come up most. Start here.' },
  { name: 'list_entries', title: 'List entries', annotations: RO, inputSchema: obj({ ...range, limit: lim(200, 30), tag: { type: 'string', description: 'Only entries with this tag (for example sleep, work, family).' } }),
    description: 'Journal entries in full, newest first, optionally between two days or with one tag. Each has when it was written, its text, and its mood and tags if the owner set them.' },
  { name: 'search', title: 'Search', annotations: RO, inputSchema: obj({ query: { type: 'string', description: 'Words to look for; every word must appear.' }, limit: lim(50, 20) }, ['query']),
    description: 'Find text across entries, what was discussed in sessions, summaries, takeaways, homework and old check-in notes. Plain word matching, not meaning: try a few different words.' },
  { name: 'list_sessions', title: 'List sessions', annotations: RO, inputSchema: obj({ ...range, limit: lim(50, 10) }),
    description: 'Therapy sessions, newest first, each in full: what was discussed, takeaways, homework (and whether done), the summary, mood before and after, and the entries covered.' },
  { name: 'get_mood', title: 'Mood', annotations: RO, inputSchema: obj(range),
    description: 'Mood over time (1 rough to 5 great), from entries where the owner set one and from check-ins: each mood with its tags, the average per day, and the average per tag. Mood is optional, so many days have none. Give a range for anything but the full history.' },
  { name: 'add_entry', title: 'Add an entry', annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: obj({ text: { type: 'string', maxLength: LIM.note, description: 'The entry, in the owner\'s own words where possible.' }, mood: { type: 'integer', minimum: 1, maximum: 5, description: 'Only if the owner gave one: 1 rough to 5 great.' }, bring_to_session: { type: 'boolean', description: 'Flag it as a topic for the next therapy session.' } }, ['text']),
    description: 'Save a new journal entry, dated now. Only when the owner asks you to write something down. Entries cannot be edited or deleted from here.' },
];

class ToolError extends Error {}
const dayArg = (a, k) => { if (a[k] == null) return undefined; if (!validDay(a[k])) throw new ToolError(`"${k}" must be a day like 2026-03-09.`); return a[k]; };
const limArg = (a, max, def) => { if (a.limit == null) return def; const n = Number(a.limit); if (!Number.isInteger(n) || n < 1) throw new ToolError('"limit" must be a whole number, 1 or more.'); return Math.min(n, max); };

async function runTool(name, a, ctx, scope) {
  const today = dayOf(ctx.now());
  if (name === 'add_entry') {
    const text = typeof a.text === 'string' ? a.text.replace(/\r/g, '').trim() : '';
    if (!text) throw new ToolError('The entry is empty.');
    if (text.length > LIM.note) throw new ToolError(`That is too long for one entry (${text.length} characters; the most is ${LIM.note}). Split it into shorter entries.`);
    if (a.mood != null && !isScore(a.mood)) throw new ToolError('"mood" must be a whole number from 1 to 5.');
    const r = await ctx.addEntry(text, !!a.bring_to_session, a.mood ?? null);
    return { saved: true, id: r.id, written: toLocal(r.created_at), ...(a.mood != null ? { mood: a.mood } : {}), bring_to_session: !!a.bring_to_session };
  }
  const from = dayArg(a, 'from'), to = dayArg(a, 'to');
  if (from && to && from > to) throw new ToolError('"from" is after "to".');
  const v = aiVisible(await ctx.load(), scope);
  if (name === 'get_overview') return overview(v, today);
  if (name === 'list_entries') {
    const tag = a.tag == null ? undefined : cleanTag(a.tag);
    if (tag === null) throw new ToolError('"tag" must be one tag, like sleep or work.');
    return listEntries(v, { from, to, limit: limArg(a, 200, 30), tag });
  }
  if (name === 'search') { if (typeof a.query !== 'string' || !a.query.trim()) throw new ToolError('Give some words to search for.'); return search(v, a.query, limArg(a, 50, 20)); }
  if (name === 'list_sessions') return listSessions(v, { from, to, limit: limArg(a, 50, 10) });
  if (name === 'get_mood') return moodView(v, today, { from, to });
  return null;
}

// ---------- JSON-RPC ----------
const rpcErr = (id, code, message) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });
const isObj = (x) => !!x && typeof x === 'object' && !Array.isArray(x);

/** One JSON-RPC message in, one answer out (null for a notification, which gets no answer). */
export async function handleRpc(msg, ctx) {
  if (!isObj(msg) || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return rpcErr(isObj(msg) ? msg.id : null, -32600, 'Invalid request');
  const { id, method } = msg;
  if (id === undefined || id === null) return null; // a notification (e.g. notifications/initialized)
  if (typeof id !== 'string' && typeof id !== 'number') return rpcErr(null, -32600, 'Invalid request');
  const params = isObj(msg.params) ? msg.params : {};
  const done = (result) => ({ jsonrpc: '2.0', id, result });
  if (method === 'initialize') {
    return done({ protocolVersion: MCP_VERSIONS.includes(params.protocolVersion) ? params.protocolVersion : MCP_VERSIONS[0], capabilities: { tools: { listChanged: false } }, serverInfo: SERVER, instructions: INSTRUCTIONS });
  }
  if (method === 'ping') return done({});
  if (method === 'tools/list') return done({ tools: TOOLS });
  if (method === 'tools/call') {
    if (!TOOLS.some((t) => t.name === params.name)) return rpcErr(id, -32602, 'Unknown tool');
    const say = (text, isError = false) => done({ content: [{ type: 'text', text }], isError });
    // the owner's own switches (Settings, "AI connection"); all off until they turn them on
    const st = await ctx.settings();
    const refuse = !st.read ? 'The AI connection is turned off. The owner can turn it on in the Notes app: Settings, AI connection.'
      : params.name === 'add_entry' && !st.write ? 'Adding entries is turned off. The owner can allow it in the Notes app: Settings, AI connection.' : null;
    if (refuse) { await ctx.log(params.name, false); return say(refuse, true); }
    try {
      const out = JSON.stringify(await runTool(params.name, isObj(params.arguments) ? params.arguments : {}, ctx, st.scope));
      await ctx.log(params.name, true);
      return say(out);
    } catch (err) {
      if (err instanceof ToolError) { await ctx.log(params.name, false); return say(err.message, true); }
      throw err;
    }
  }
  return rpcErr(id, -32601, 'Method not found');
}

const reply = (data, status = 200, extra = {}) => new Response(data == null ? null : JSON.stringify(data), { status, headers: { ...(data == null ? {} : { 'content-type': 'application/json; charset=utf-8' }), 'cache-control': 'no-store', ...extra } });

/** The /mcp endpoint. The caller has already checked the sign-in. */
export async function mcpFetch(request, url, ctx) {
  if (request.method !== 'POST') return reply(rpcErr(null, -32600, 'Use POST.'), 405, { allow: 'POST' });
  // An assistant's server sends no Origin. A web page in the owner's browser does, and must not be able to use their sign-in.
  const origin = request.headers.get('origin');
  if (origin && origin !== url.origin) return reply(rpcErr(null, -32600, 'Blocked (bad origin).'), 403);
  if (!/^application\/json\b/i.test(request.headers.get('content-type') || '')) return reply(rpcErr(null, -32600, 'Send application/json.'), 415);
  const text = await request.text();
  if (text.length > MAX_BODY) return reply(rpcErr(null, -32600, 'Too large.'), 413);
  let msg;
  try { msg = JSON.parse(text); } catch { return reply(rpcErr(null, -32700, 'Parse error'), 400); }
  if (Array.isArray(msg)) { // a batch (older protocol versions)
    if (!msg.length || msg.length > MAX_BATCH) return reply(rpcErr(null, -32600, 'Invalid request'), 400);
    const out = [];
    for (const m of msg) { const r = await handleRpc(m, ctx); if (r) out.push(r); }
    return out.length ? reply(out) : reply(null, 202);
  }
  const res = await handleRpc(msg, ctx);
  return res ? reply(res) : reply(null, 202);
}
