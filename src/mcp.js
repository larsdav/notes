// The AI connection: a Model Context Protocol (MCP) server at /mcp, so an assistant the owner connects (for example
// Claude) can read the notes and add one. Streamable HTTP, stateless: every POST is one JSON-RPC message and gets one
// JSON answer; no sessions, no streams. No libraries.
//
// What the AI can see is decided in one place, `aiVisible`: anything marked "Keep private" is removed before any tool
// runs, the same rule as the summary draft. The therapist's name is never included. The AI can add a note; it cannot
// change or delete anything.
// No I/O here except through `ctx` ({ load, addNote, enabled, now }), so it runs in the Worker and in `node --test`.
import { TZ, LIM, dayOf, toLocal, validDay, prepSheet, insights, MOOD_LABELS } from './logic.js';

/** Protocol versions this server speaks, newest first. */
export const MCP_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'];
const SERVER = { name: 'notes', title: 'Notes', version: '1.0.0' };
const INSTRUCTIONS = [
  'This is one person\'s private journal: notes they write between therapy sessions, what was discussed in each session, takeaways, homework and mood check-ins (1 rough to 5 great).',
  `Days and times are ${TZ}.`,
  'Anything the owner marked private is left out of every answer, and you cannot tell how much that is; never assume you see everything.',
  'It is sensitive. Use it to help the owner reflect; quote it back only as far as they ask, and never diagnose.',
  'You can add a note with add_note, only when the owner asks you to save something. You cannot edit or delete.',
].join(' ');
const MAX_BODY = 100000, MAX_BATCH = 20, SNIP = 600;

// ---------- what the AI may see ----------
/** The data with everything private removed: private notes, items and check-ins, and private "what we discussed" text. */
export function aiVisible(d) {
  return {
    notes: d.notes.filter((n) => !n.private),
    sessions: d.sessions.map((s) => (s.discussed_private ? { ...s, discussed: '' } : s)),
    items: d.items.filter((i) => !i.private),
    moods: d.moods.filter((m) => !m.private),
  };
}
const byNewest = (a, b) => (b.created_at - a.created_at) || (b.id - a.id);
const inRange = (day, from, to) => (!from || day >= from) && (!to || day <= to);
const noteRow = (n) => ({ id: n.id, written: toLocal(n.created_at), text: n.text, bring_to_session: !!n.starred, covered: !!n.covered_at });
const moodRow = (m) => ({ day: m.day, score: m.score, label: MOOD_LABELS[m.score] || '', ...(m.tags && m.tags.length ? { tags: m.tags } : {}), ...(m.note ? { note: m.note } : {}), ...(m.phase ? { session_phase: m.phase } : {}) });

/** Notes, newest first. `v` is already aiVisible. */
export function listNotes(v, { from, to, limit = 30, open_only = false } = {}) {
  const xs = v.notes.filter((n) => inRange(dayOf(n.created_at), from, to) && (!open_only || !n.covered_at)).sort(byNewest);
  return { notes: xs.slice(0, limit).map(noteRow), more: Math.max(0, xs.length - limit) };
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
    topics_covered: v.notes.filter((n) => n.covered_session_id === s.id).map((n) => n.text),
  };
}
export function listSessions(v, { from, to, limit = 10 } = {}) {
  const xs = v.sessions.filter((s) => inRange(s.date, from, to)).sort((a, b) => (a.date === b.date ? b.id - a.id : a.date < b.date ? 1 : -1));
  return { sessions: xs.slice(0, limit).map((s) => sessionView(v, s)), more: Math.max(0, xs.length - limit) };
}
/** Check-ins in a range (oldest first) with the average per day and per tag. */
export function moodView(v, today, { from, to } = {}) {
  const xs = v.moods.filter((m) => inRange(m.day, from, to));
  const ins = insights(xs, [], [], today);
  return { checkins: xs.slice(-300).map(moodRow), by_day: ins.byDay.slice(-120), by_tag: ins.tags, count: xs.length };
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
  for (const n of v.notes) if (hit(n.text)) out.push({ type: 'note', id: n.id, date: dayOf(n.created_at), text: n.text });
  for (const s of v.sessions) {
    if (hit(s.discussed)) out.push({ type: 'session_discussed', session_id: s.id, date: s.date, text: s.discussed });
    if (hit(s.summary)) out.push({ type: 'session_summary', session_id: s.id, date: s.date, text: s.summary });
  }
  for (const i of v.items) if (hit(i.text)) out.push({ type: i.kind, session_id: i.session_id, date: dateOf.get(i.session_id) || null, text: i.text });
  for (const m of v.moods) if (hit(m.note)) out.push({ type: 'mood_note', date: m.day, score: m.score, text: m.note });
  out.sort((a, b) => (a.date === b.date ? 0 : (a.date || '') < (b.date || '') ? 1 : -1));
  return { results: out.slice(0, limit).map((r) => ({ ...r, text: snippet(r.text, words) })), more: Math.max(0, out.length - limit) };
}
/** Where things stand today: the prep sheet (already free of private items), minus the therapist's name. */
export function overview(d, today) {
  const v = aiVisible(d);
  const p = prepSheet(d.notes, d.sessions, d.items, today, '', d.moods);
  const ins = insights(v.moods, v.notes, v.sessions, today);
  return {
    today, timezone: TZ,
    next_session: p.next, last_session: p.lastSession,
    bring_to_session: p.starred.map((n) => ({ id: n.id, written: toLocal(n.created_at), text: n.text })),
    other_open_notes: p.open.map((n) => ({ id: n.id, written: toLocal(n.created_at), text: n.text })),
    open_homework: p.homework.map((h) => ({ text: h.text, from_session: h.from })),
    mood_since_last_session: p.mood.n ? { checkins: p.mood.n, average: p.mood.avg, low: p.mood.low, high: p.mood.high } : null,
    mood_7_day_average: ins.avg7,
    words_that_come_up: ins.words.map((w) => w.word),
    totals: { notes: v.notes.length, sessions: v.sessions.length, checkins: v.moods.length },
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
    description: 'Where things stand today: the next and last session, notes flagged to bring to the session, other open notes, open homework, recent mood, and words that come up most. Start here.' },
  { name: 'list_notes', title: 'List notes', annotations: RO, inputSchema: obj({ ...range, limit: lim(200, 30), open_only: { type: 'boolean', description: 'Only notes not yet covered in a session.' } }),
    description: 'The journal notes, newest first, optionally between two days. Each has when it was written, its text, whether it is flagged to bring to a session, and whether it has been covered.' },
  { name: 'search', title: 'Search', annotations: RO, inputSchema: obj({ query: { type: 'string', description: 'Words to look for; every word must appear.' }, limit: lim(50, 20) }, ['query']),
    description: 'Find text across notes, what was discussed in sessions, summaries, takeaways, homework and mood notes. Plain word matching, not meaning: try a few different words.' },
  { name: 'list_sessions', title: 'List sessions', annotations: RO, inputSchema: obj({ ...range, limit: lim(50, 10) }),
    description: 'Therapy sessions, newest first, each in full: what was discussed, takeaways, homework (and whether done), the summary, mood before and after, and the notes covered.' },
  { name: 'get_mood', title: 'Mood check-ins', annotations: RO, inputSchema: obj(range),
    description: 'Mood check-ins (1 rough to 5 great) with tags and notes, the average per day, and the average per tag. Give a range for anything but the full history.' },
  { name: 'add_note', title: 'Add a note', annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: obj({ text: { type: 'string', maxLength: LIM.note, description: 'The note, in the owner\'s own words where possible.' }, bring_to_session: { type: 'boolean', description: 'Flag it as a topic for the next session.' } }, ['text']),
    description: 'Save a new note in the journal, dated now. Only when the owner asks you to write something down. Notes cannot be edited or deleted from here.' },
];

class ToolError extends Error {}
const dayArg = (a, k) => { if (a[k] == null) return undefined; if (!validDay(a[k])) throw new ToolError(`"${k}" must be a day like 2026-03-09.`); return a[k]; };
const limArg = (a, max, def) => { if (a.limit == null) return def; const n = Number(a.limit); if (!Number.isInteger(n) || n < 1) throw new ToolError('"limit" must be a whole number, 1 or more.'); return Math.min(n, max); };

async function runTool(name, a, ctx) {
  const today = dayOf(ctx.now());
  if (name === 'add_note') {
    const text = typeof a.text === 'string' ? a.text.replace(/\r/g, '').trim() : '';
    if (!text) throw new ToolError('The note is empty.');
    if (text.length > LIM.note) throw new ToolError(`That is too long for one note (${text.length} characters; the most is ${LIM.note}). Split it into shorter notes.`);
    const r = await ctx.addNote(text, !!a.bring_to_session);
    return { saved: true, id: r.id, written: toLocal(r.created_at), bring_to_session: !!a.bring_to_session };
  }
  const from = dayArg(a, 'from'), to = dayArg(a, 'to');
  if (from && to && from > to) throw new ToolError('"from" is after "to".');
  const d = await ctx.load();
  if (name === 'get_overview') return overview(d, today);
  const v = aiVisible(d);
  if (name === 'list_notes') return listNotes(v, { from, to, limit: limArg(a, 200, 30), open_only: !!a.open_only });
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
    // the owner's own switch (Settings, "AI connection"); off until they turn it on
    if (!(await ctx.enabled())) return say('The AI connection is turned off. The owner can turn it on in the Notes app: Settings, AI connection.', true);
    try {
      return say(JSON.stringify(await runTool(params.name, isObj(params.arguments) ? params.arguments : {}, ctx)));
    } catch (err) {
      if (err instanceof ToolError) return say(err.message, true);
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
