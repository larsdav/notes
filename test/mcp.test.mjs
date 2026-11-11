// Unit tests for the AI connection (src/mcp.js): what the AI may see, the tools, and the JSON-RPC / HTTP handling.
import test from 'node:test';
import assert from 'node:assert/strict';
import { aiVisible, listEntries, listSessions, moodView, search, overview, handleRpc, mcpFetch, TOOLS, MCP_VERSIONS } from '../src/mcp.js';

const at = (day, hh = 12) => Date.parse(`${day}T${String(hh + 5).padStart(2, '0')}:00:00Z`);
const TODAY = '2026-10-25';
const data = () => ({
  notes: [
    { id: 1, text: 'TEST open note about sleep', mood: 4, tags: ['sleep'], starred: 1, private: 0, covered_at: null, covered_session_id: null, created_at: at('2026-10-21'), updated_at: at('2026-10-21') },
    { id: 2, text: 'TEST SECRET private note about sleep', mood: 1, tags: ['work'], starred: 1, private: 1, covered_at: null, covered_session_id: null, created_at: at('2026-10-22'), updated_at: at('2026-10-22') },
    { id: 3, text: 'TEST covered note', starred: 0, private: 0, covered_at: at('2026-10-20'), covered_session_id: 10, created_at: at('2026-10-15'), updated_at: at('2026-10-20') },
  ],
  sessions: [
    { id: 10, date: '2026-10-20', discussed: 'TEST talked about work', discussed_private: 0, summary: 'TEST summary', summary_tone: 'warm' },
    { id: 11, date: '2026-10-13', discussed: 'TEST SECRET discussed', discussed_private: 1, summary: '', summary_tone: null },
    { id: 12, date: '2026-10-27', discussed: '', discussed_private: 0, summary: '', summary_tone: null },
  ],
  items: [
    { id: 20, session_id: 10, kind: 'takeaway', text: 'TEST takeaway', private: 0, done: 0 },
    { id: 21, session_id: 10, kind: 'homework', text: 'TEST homework walk', private: 0, done: 0 },
    { id: 22, session_id: 10, kind: 'homework', text: 'TEST SECRET homework', private: 1, done: 0 },
  ],
  moods: [
    { id: 30, day: '2026-10-21', score: 2, note: 'TEST tired', private: 0, session_id: null, phase: null, created_at: at('2026-10-21'), tags: ['sleep'] },
    { id: 31, day: '2026-10-22', score: 1, note: 'TEST SECRET mood', private: 1, session_id: null, phase: null, created_at: at('2026-10-22'), tags: [] },
    { id: 32, day: '2026-10-20', score: 3, note: '', private: 0, session_id: 10, phase: 'before', created_at: at('2026-10-20'), tags: [] },
    { id: 33, day: '2026-10-20', score: 4, note: '', private: 0, session_id: 10, phase: 'after', created_at: at('2026-10-20', 14), tags: [] },
  ],
  settings: { therapist: 'TEST Dr Secretname', ai_connect: '1' },
});
const ctxOf = (o = {}) => { const added = [], logged = []; return { added, now: () => at(TODAY), load: async () => data(), logged, settings: async () => ({ read: true, write: true, scope: 'all' }), log: async (tool, ok) => { logged.push([tool, ok]); }, addEntry: async (text, starred, mood) => { added.push({ text, starred, mood }); return { id: 99, created_at: at(TODAY) }; }, ...o }; };
const call = async (name, args, ctx = ctxOf()) => (await handleRpc({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, ctx));
const callOk = async (name, args, ctx) => { const r = await call(name, args, ctx); assert.equal(r.result.isError, false, r.result.content[0].text); return JSON.parse(r.result.content[0].text); };

test('nothing private reaches any tool, nor the therapist name', async () => {
  for (const [name, args] of [['get_overview', {}], ['list_entries', { limit: 200 }], ['search', { query: 'secret' }], ['search', { query: 'test' }], ['list_sessions', { limit: 50 }], ['get_mood', {}]]) {
    const r = await call(name, args);
    assert.ok(!/SECRET|Secretname/i.test(JSON.stringify(r)), name + ' leaked private text');
  }
  const v = aiVisible(data(), 'all');
  assert.deepEqual(v.notes.map((n) => n.id), [1, 3]);
  assert.equal(v.sessions.find((s) => s.id === 11).discussed, '');
  assert.deepEqual(v.items.map((i) => i.id), [20, 21]);
  assert.deepEqual(v.moods.map((m) => m.id), [32, 33, 30, 'n1']); // the private entry's mood is gone with it
});

test('list_entries: newest first, range, tag, limit', () => {
  const v = aiVisible(data(), 'all');
  assert.deepEqual(listEntries(v).entries.map((n) => n.id), [1, 3]);
  assert.deepEqual(listEntries(v).entries[0], { id: 1, written: '2026-10-21T12:00', text: 'TEST open note about sleep', mood: 4, tags: ['sleep'], bring_to_session: true, covered_in_session: false });
  assert.deepEqual(listEntries(v).entries[1], { id: 3, written: '2026-10-15T12:00', text: 'TEST covered note' });
  assert.deepEqual(listEntries(v, { tag: 'sleep' }).entries.map((n) => n.id), [1]);
  assert.deepEqual(listEntries(v, { tag: 'work' }).entries.map((n) => n.id), []);
  assert.deepEqual(listEntries(v, { from: '2026-10-10', to: '2026-10-16' }).entries.map((n) => n.id), [3]);
  const one = listEntries(v, { limit: 1 });
  assert.equal(one.entries.length, 1); assert.equal(one.more, 1);
});

test('sessions, mood, search, overview', () => {
  const d = data(), v = aiVisible(d, 'all');
  const s = listSessions(v).sessions;
  assert.deepEqual(s.map((x) => x.id), [12, 10, 11]);
  assert.deepEqual(s[1], { id: 10, date: '2026-10-20', discussed: 'TEST talked about work', takeaways: ['TEST takeaway'], homework: [{ text: 'TEST homework walk', done: false }], summary: 'TEST summary', mood_before: 3, mood_after: 4, topics_covered: ['TEST covered note'] });
  const m = moodView(v, TODAY, { from: '2026-10-21' });
  assert.equal(m.count, 2); assert.deepEqual(m.moods, [{ day: '2026-10-21', score: 2, label: 'Low', tags: ['sleep'], note: 'TEST tired' }, { day: '2026-10-21', score: 4, label: 'Good', tags: ['sleep'] }]);
  assert.deepEqual(search(v, 'sleep note').results.map((r) => [r.type, r.id]), [['entry', 1]]); // every word must match
  assert.deepEqual(search(v, 'HOMEWORK').results.map((r) => r.type), ['homework']);
  assert.equal(search(v, '   ').results.length, 0);
  const long = aiVisible({ ...d, notes: [{ ...d.notes[0], text: 'x'.repeat(2000) + ' needle ' + 'y'.repeat(2000) }] }, 'all');
  const sn = search(long, 'needle').results[0].text;
  assert.ok(sn.length < 700 && sn.includes('needle') && sn.startsWith('…') && sn.endsWith('…'));
  const o = overview(v, TODAY);
  assert.deepEqual(o.next_session, { id: 12, date: '2026-10-27' });
  assert.deepEqual(o.bring_to_session.map((n) => n.id), [1]);
  assert.deepEqual(o.open_homework, [{ text: 'TEST homework walk', from_session: '2026-10-20' }]);
  assert.deepEqual(o.latest_entries.map((n) => n.id), [1, 3]);
  assert.deepEqual(o.totals, { entries: 2, days_written: 2, sessions: 3 });
});

test('add_entry saves trimmed text, never private; bad input is a tool error', async () => {
  const ctx = ctxOf();
  const r = await callOk('add_entry', { text: '  TEST from the AI \r\n', bring_to_session: true }, ctx);
  assert.deepEqual(ctx.added, [{ text: 'TEST from the AI', starred: true, mood: null }]);
  assert.equal((await callOk('add_entry', { text: 'TEST with mood', mood: 2 }, ctx)).mood, 2);
  assert.equal(r.saved, true); assert.equal(r.id, 99);
  for (const bad of [{}, { text: '   ' }, { text: 5 }, { text: 'x'.repeat(20001) }, { text: 'TEST', mood: 6 }, { text: 'TEST', mood: 'good' }]) assert.equal((await call('add_entry', bad, ctx)).result.isError, true);
  assert.equal(ctx.added.length, 2);
  for (const [name, args] of [['list_entries', { from: '2026-02-30' }], ['list_entries', { from: '2026-10-02', to: '2026-10-01' }], ['list_entries', { limit: 0 }], ['list_entries', { tag: '<b>' }], ['search', {}]]) assert.equal((await call(name, args)).result.isError, true, name);
});

test('the owner\'s switches: off means no tool reads or writes; adding needs its own switch; every call is logged by name', async () => {
  let loaded = 0;
  const off = ctxOf({ settings: async () => ({ read: false, write: false, scope: 'all' }), load: async () => { loaded++; return data(); } });
  for (const t of TOOLS) {
    const r = await call(t.name, { text: 'TEST', query: 'test' }, off);
    assert.equal(r.result.isError, true); assert.match(r.result.content[0].text, /turned off/);
  }
  assert.equal(loaded, 0); assert.equal(off.added.length, 0);
  assert.deepEqual(off.logged, TOOLS.map((t) => [t.name, false]));
  const readOnly = ctxOf({ settings: async () => ({ read: true, write: false, scope: 'all' }) });
  const w = await call('add_entry', { text: 'TEST must not be saved' }, readOnly);
  assert.equal(w.result.isError, true); assert.match(w.result.content[0].text, /Adding entries is turned off/); assert.equal(readOnly.added.length, 0);
  await callOk('list_entries', {}, readOnly); await call('list_entries', { limit: 0 }, readOnly);
  assert.deepEqual(readOnly.logged, [['add_entry', false], ['list_entries', true], ['list_entries', false]]);
  assert.ok(!JSON.stringify(readOnly.logged).includes('TEST'), 'the log holds tool names only');
});

test('"only what I mark": unmarked entries and sessions, and loose check-ins, are not there at all', async () => {
  const d = data();
  d.notes[2].ai = 1;        // the covered note (3) is marked; note 1 is not; note 2 is private
  d.notes[1].ai = 1;        // marking a private entry changes nothing
  d.sessions[0].ai = 1;     // session 10 is marked; 11 and 12 are not
  const v = aiVisible(d, 'marked');
  assert.deepEqual(v.notes.map((n) => n.id), [3]);
  assert.deepEqual(v.sessions.map((s) => s.id), [10]);
  assert.deepEqual(v.items.map((i) => i.id), [20, 21]);
  assert.deepEqual(v.moods.map((m) => m.id), [32, 33]); // the session's before/after only; check-in 30 and note 1's mood are out
  assert.deepEqual(aiVisible(d).notes.map((n) => n.id), [3], 'marked is the default');
  const none = aiVisible(data(), 'marked');
  assert.deepEqual([none.notes.length, none.sessions.length, none.items.length, none.moods.length], [0, 0, 0, 0]);
  const ctx = ctxOf({ settings: async () => ({ read: true, write: true, scope: 'marked' }), load: async () => d });
  for (const [name, args] of [['get_overview', {}], ['list_entries', {}], ['search', { query: 'test' }], ['list_sessions', {}], ['get_mood', {}]]) {
    const text = JSON.stringify(await call(name, args, ctx));
    assert.ok(!/open note about sleep|SECRET|tired|Secretname/.test(text), name + ' showed something unmarked');
  }
  assert.deepEqual((await callOk('list_entries', {}, ctx)).entries.map((n) => n.id), [3]);
});

test('JSON-RPC: initialize, list, ping, notifications, errors', async () => {
  const ctx = ctxOf();
  const init = await handleRpc({ jsonrpc: '2.0', id: 'a', method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } }, ctx);
  assert.equal(init.result.protocolVersion, '2025-06-18'); assert.ok(init.result.capabilities.tools); assert.equal(init.id, 'a');
  assert.equal((await handleRpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '1999-01-01' } }, ctx)).result.protocolVersion, MCP_VERSIONS[0]);
  const list = await handleRpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, ctx);
  assert.deepEqual(list.result.tools.map((t) => t.name), ['get_overview', 'list_entries', 'search', 'list_sessions', 'get_mood', 'add_entry']);
  for (const t of list.result.tools) assert.ok(t.description && t.inputSchema.type === 'object');
  assert.deepEqual((await handleRpc({ jsonrpc: '2.0', id: 3, method: 'ping' }, ctx)).result, {});
  assert.equal(await handleRpc({ jsonrpc: '2.0', method: 'notifications/initialized' }, ctx), null);
  assert.equal((await handleRpc({ jsonrpc: '2.0', id: 4, method: 'resources/list' }, ctx)).error.code, -32601);
  assert.equal((await handleRpc({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'delete_everything' } }, ctx)).error.code, -32602);
  for (const bad of [null, 5, 'x', [], {}, { jsonrpc: '1.0', id: 1, method: 'ping' }, { jsonrpc: '2.0', id: {}, method: 'ping' }]) assert.equal((await handleRpc(bad, ctx)).error.code, -32600);
});

test('HTTP: POST JSON only, no foreign origin, batches, notifications get 202', async () => {
  const url = new URL('https://notes.example/mcp'), ctx = ctxOf();
  const post = (body, headers = {}) => mcpFetch(new Request(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) }), url, ctx);
  const ping = { jsonrpc: '2.0', id: 1, method: 'ping' };
  const ok = await post(ping);
  assert.equal(ok.status, 200); assert.equal(ok.headers.get('cache-control'), 'no-store'); assert.deepEqual(await ok.json(), { jsonrpc: '2.0', id: 1, result: {} });
  assert.equal((await mcpFetch(new Request(url), url, ctx)).status, 405);
  assert.equal((await mcpFetch(new Request(url, { method: 'DELETE' }), url, ctx)).status, 405);
  assert.equal((await post(ping, { origin: 'https://evil.example' })).status, 403);
  assert.equal((await post(ping, { origin: 'https://notes.example' })).status, 200);
  assert.equal((await post(ping, { 'content-type': 'text/plain' })).status, 415);
  assert.equal((await post('{nope')).status, 400);
  assert.equal((await post(' '.repeat(100001))).status, 413);
  const note = await post({ jsonrpc: '2.0', method: 'notifications/initialized' });
  assert.equal(note.status, 202); assert.equal(await note.text(), '');
  const batch = await post([ping, { jsonrpc: '2.0', method: 'notifications/initialized' }, { ...ping, id: 2 }]);
  assert.deepEqual((await batch.json()).map((r) => r.id), [1, 2]);
  assert.equal((await post([])).status, 400);
  assert.equal((await post(Array(21).fill(ping))).status, 400);
});
