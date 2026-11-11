// Data-safe live smoke test for a database that already holds real notes. It never deletes, edits or prints
// existing data, takes no screenshots, and removes the TEST check-in and TEST entries it adds (by id). Use this instead of
// api.mjs/ui.mjs whenever the live database is not empty. Signs in with a Cloudflare Access service token whose client
// id is listed in ACCESS_SERVICE_TOKENS (and allowed by a Service Auth rule in the Access policy):
//   BASE=<url> CF_ACCESS_CLIENT_ID=... CF_ACCESS_CLIENT_SECRET=... node test/smoke.mjs
import { chromium } from 'playwright-core';
import { authHeaders } from './access-dev.mjs';
const BASE = process.env.BASE.replace(/\/$/, '');
const ORIGIN = new URL(BASE).origin;
const AUTH = await authHeaders();
let pass = 0, fail = 0; const out = [];
const ok = (c, n) => { c ? pass++ : fail++; out.push(`${c ? 'PASS' : 'FAIL'} ${n}`); }; // names only, never content
const H = (auth) => ({ 'content-type': 'application/json', 'x-notes': '1', origin: ORIGIN, ...(auth || {}) });
async function req(path, { method = 'GET', auth, body } = {}) {
  const res = await fetch(BASE + path, { method, headers: method === 'GET' ? (auth || {}) : H(auth), body: body ? JSON.stringify(body) : undefined, redirect: 'manual' });
  let data = null; try { data = await res.json(); } catch {}
  return { status: res.status, headers: res.headers, data };
}

// ---- API ----
const refused = (st) => [302, 401, 403].includes(st);
ok(refused((await req('/')).status), 'access: the page is refused without signing in');
ok(refused((await req('/api/state')).status), 'access: GET /api/state refused without signing in');
ok(refused((await req('/api/moods', { method: 'POST', body: { score: 3 } })).status), 'access: POST /api/moods refused without signing in');
ok((await req('/api/health', { auth: AUTH })).status === 200, 'api: health');
const app = await (await fetch(BASE + '/app.js', { headers: AUTH })).text();
ok(app.includes('function renderJournal') && app.includes('/api/moods'), 'api: new client is live');
const c = AUTH;
ok((await req('/api/me', { auth: c })).status === 200, 'api: signed in with the service token');
const st = (await req('/api/state', { auth: c })).data;
ok(Array.isArray(st.moods) && st.insights && st.insights.writing && Array.isArray(st.insights.byDay) && st.insights.beforeAfter && Array.isArray(st.insights.words), 'api: state has moods and insights');
for (const [b, why] of [[{ score: 0 }, 'score 0'], [{ score: 6 }, 'score 6'], [{ score: 3, day: '2099-01-01' }, 'future day'], [{ score: 3, phase: 'during', session_id: 1 }, 'bad phase'], [{ score: 3, phase: 'before' }, 'phase without session'], [{ score: 3, phase: 'after', session_id: 999999 }, 'unknown session']]) {
  ok((await req('/api/moods', { method: 'POST', auth: c, body: b })).status === 400, `api: mood rejected (${why})`);
}
const mk = await req('/api/moods', { method: 'POST', auth: c, body: { score: 3, note: 'TEST smoke api', private: true } });
ok(mk.status === 201 && mk.data.day === st.today, 'api: TEST check-in saved for today (Chicago)');
const st2 = (await req('/api/state', { auth: c })).data;
ok(st2.moods.some((x) => x.id === mk.data.id) && st2.insights.byDay.some((d) => d.day === st.today), 'api: check-in counted in mood by day');
ok(!JSON.stringify((await req('/api/prep', { auth: c })).data).includes('TEST smoke api'), 'api: private check-in left off the prep sheet');
const ex = await req('/api/export', { auth: c });
ok(ex.status === 200 && Array.isArray(ex.data.mood_checkins) && ex.data.mood_checkins.some((x) => x.id === mk.data.id), 'api: export includes mood_checkins');
ok((await req('/api/moods/' + mk.data.id, { method: 'DELETE', auth: c })).status === 200, 'api: delete TEST check-in');
ok(!(await req('/api/state', { auth: c })).data.moods.some((x) => x.id === mk.data.id), 'api: TEST check-in gone');

// ---- browser, phone and desktop ----
const browser = await chromium.launch({ executablePath: process.env.CHROME || '/usr/bin/google-chrome', args: ['--no-sandbox'] });
for (const [w, h, label] of [[390, 844, 'phone'], [1280, 860, 'desktop']]) {
  const ctx = await browser.newContext({ viewport: { width: w, height: h }, deviceScaleFactor: w < 500 ? 2 : 1, timezoneId: 'America/Chicago', extraHTTPHeaders: AUTH, serviceWorkers: 'block' });
  const p = await ctx.newPage();
  let errors = 0, external = 0;
  p.on('pageerror', () => errors++); p.on('console', (msg) => { if (msg.type() === 'error' && !/status of 40[01]/.test(msg.text())) errors++; });
  p.on('request', (r) => { if (!r.url().startsWith(ORIGIN)) external++; });
  p.on('dialog', (d) => d.accept());
  await p.goto(BASE + '/'); await p.waitForSelector('#app:not([hidden])');
  ok(await p.locator('#tabs button').count() === 5, `${label}: five tabs incl. Insights`);
  ok(await p.isVisible('#compose') && !(await p.$('#checkinCard')), `${label}: Today opens on the writing box`);
  // one private TEST entry through the writing box; it is deleted by id below
  await p.fill('#compose', `TEST smoke ${label}`);
  await p.check('#composePrivate');
  await p.click('#composeMore summary');
  await p.click('#composeMood [data-cmood="4"]');
  await p.click('#composeAdd');
  await p.waitForSelector('#todayList [data-note]');
  ok(await p.locator('#todayList [data-note] .chip.mood', { hasText: '4 · Good' }).count() >= 1 && (await p.inputValue('#compose')) === '', `${label}: entry saved with its mood, box cleared`);
  await p.click('#tabs button[data-tab=journal]');
  ok(await p.isVisible('#cal .day.today.has') && await p.locator('#journalList [data-note]').count() >= 1, `${label}: Journal marks today and lists entries`);
  await p.click('#tabs button[data-tab=insights]');
  ok(await p.isVisible('#stats') && await p.isVisible('#writingChart') && await p.isVisible('#moodChart circle.pt'), `${label}: Insights shows writing and mood charts`);
  ok(await p.$eval('#moodChart', (e) => e.getBoundingClientRect().width <= innerWidth), `${label}: chart fits the screen`);
  if (w > 900) ok(await p.$eval('.insights-grid', (e) => getComputedStyle(e).gridTemplateColumns.split(' ').length) === 2, `${label}: insights in two columns`);
  await p.click('#tabs button[data-tab=sessions]');
  if (await p.locator('[data-sess]').count()) {
    await p.locator('[data-sess]').first().click();
    ok(await p.isVisible('#beforeCard') && await p.isVisible('#afterCard') && await p.locator('#beforeCard textarea').count() === 3, `${label}: session page has before/after prompts (view only, nothing changed)`);
    await p.click('#backSess');
  }
  // remove only this run's TEST entry, by id
  const left = await p.evaluate(async (text) => {
    const Hh = { 'x-notes': '1', 'content-type': 'application/json' };
    const s = await (await fetch('/api/state')).json();
    for (const x of s.notes.filter((n) => n.text === text)) await fetch('/api/notes/' + x.id, { method: 'DELETE', headers: Hh, body: '{"discard":true}' });
    return (await (await fetch('/api/state')).json()).notes.filter((n) => /^TEST smoke/.test(n.text)).length;
  }, `TEST smoke ${label}`);
  ok(left === 0, `${label}: TEST entry deleted`);
  ok(errors === 0, `${label}: no console errors`);
  ok(external === 0, `${label}: no third-party requests`);
  await ctx.close();
}
await browser.close();
console.log(out.join('\n'));
console.log(`\nsmoke: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
