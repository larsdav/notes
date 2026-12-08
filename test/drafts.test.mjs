// The daily cap on AI drafts (DRAFTS_PER_DAY) holds when drafts are asked for together, and refuses when the count can't
// be kept. Runs the Worker's own draft() on SQLite in memory with schema.sql applied, behind a small D1 stand-in that
// runs the real SQL; like D1, each statement is answered later, so two requests can interleave between statements.
// The AI is a stand-in; the page's files are stubbed so this runs without a build. Made-up data only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';
import { DatabaseSync } from 'node:sqlite';

register('data:text/javascript,' + encodeURIComponent(`
export async function resolve(s, c, next) {
  if (s.endsWith('/assets.gen.js') || s === './assets.gen.js') return { url: 'data:text/javascript,export const ASSETS = {}; export const ASSET_VERSION = "test";', shortCircuit: true };
  return next(s, c);
}`));
const { _internals } = await import('../src/worker.js');
const { draft, DRAFTS_PER_DAY } = _internals;

// a fixed clock: 2026-11-27 in Chicago
const AT = '2026-11-27T18:00:00Z', DAY = '2026-11-27';
const clock = (t) => t.mock.timers.enable({ apis: ['Date'], now: new Date(AT) });

function testD1() {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
  const stmt = (sql, args = []) => ({
    sql, args,
    bind: (...a) => stmt(sql, a),
    first: async () => db.prepare(sql).get(...args) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...args) }),
    run: async () => { const r = db.prepare(sql).run(...args); return { meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } }; },
  });
  const batch = async (list) => {
    db.exec('BEGIN');
    try {
      const out = list.map((s) => (/^\s*(SELECT|WITH)/i.test(s.sql) ? { results: db.prepare(s.sql).all(...s.args) } : { results: [], meta: { changes: Number(db.prepare(s.sql).run(...s.args).changes) } }));
      db.exec('COMMIT');
      return out;
    } catch (e) { db.exec('ROLLBACK'); throw e; }
  };
  db.prepare("INSERT INTO therapy_sessions (id, date, discussed, created_at, updated_at) VALUES (1, ?, 'TEST we talked about the week', 0, 0)").run(DAY);
  return { db, prepare: (sql) => stmt(sql), batch };
}
const drafts = (DB) => (DB.db.prepare('SELECT drafts FROM ai_usage WHERE day = ?').get(DAY) || { drafts: 0 }).drafts;
function aiEnv(DB) {
  const asked = [];
  return { asked, env: { DB, AI: { run: async () => { asked.push(1); return { response: 'TEST a draft' }; } } } };
}
const ask = async (env) => { const r = await draft(env, 1, { tone: 'warm' }); return { status: r.status, body: await r.json() }; };

test(`two drafts asked for together at ${DRAFTS_PER_DAY - 1} of ${DRAFTS_PER_DAY}: exactly one goes, and the count stops at the cap`, async (t) => {
  clock(t);
  const DB = testD1();
  DB.db.prepare('INSERT INTO ai_usage (day, drafts) VALUES (?, ?)').run(DAY, DRAFTS_PER_DAY - 1);
  const { env, asked } = aiEnv(DB);
  const out = await Promise.all([ask(env), ask(env)]);
  assert.deepEqual(out.map((r) => r.status).sort(), [200, 429], JSON.stringify(out));
  assert.equal(out.find((r) => r.status === 200).body.draftsToday, DRAFTS_PER_DAY);
  assert.match(out.find((r) => r.status === 429).body.error, /drafts today, which is the daily limit/);
  assert.equal(asked.length, 1);
  assert.equal(drafts(DB), DRAFTS_PER_DAY);
});

test('a burst of drafts on a fresh day lets exactly the cap through', async (t) => {
  clock(t);
  const DB = testD1();
  const { env, asked } = aiEnv(DB);
  const out = await Promise.all(Array.from({ length: DRAFTS_PER_DAY + 7 }, () => ask(env)));
  assert.equal(out.filter((r) => r.status === 200).length, DRAFTS_PER_DAY);
  assert.equal(asked.length, DRAFTS_PER_DAY);
  assert.equal(drafts(DB), DRAFTS_PER_DAY);
});

test('a draft is refused, and the AI not asked, when the count cannot be read or written', async (t) => {
  clock(t);
  const DB = testD1();
  const { env, asked } = aiEnv(DB);
  DB.db.exec('DROP TABLE ai_usage');
  const r = await ask(env);
  assert.equal(r.status, 503);
  assert.match(r.body.error, /Couldn't check today's drafting limit/);
  assert.equal(asked.length, 0);
});

test('a failed AI call still gives its draft back, so the cap counts drafts that came back', async (t) => {
  clock(t);
  const DB = testD1();
  const env = { DB, AI: { run: async () => { throw new Error('boom'); } } };
  t.mock.method(console, 'error', () => {});
  assert.equal((await ask(env)).status, 502);
  assert.equal(drafts(DB), 0);
});
