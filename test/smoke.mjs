// Data-safe live smoke test for a database that already holds real notes. It never deletes, edits or prints
// existing data, takes no screenshots, signs out only its own sessions, and removes the one TEST check-in it adds
// (by id). Use this instead of api.mjs/ui.mjs whenever the live database is not empty.
//   BASE=<url> node test/smoke.mjs
import { chromium } from 'playwright-core';
const BASE = process.env.BASE.replace(/\/$/, '');
const ORIGIN = new URL(BASE).origin;
const PW = process.env.NOTES_PASSWORD_DAVID;
if (!PW) throw new Error('missing NOTES_PASSWORD_DAVID');
let pass = 0, fail = 0; const out = [];
const ok = (c, n) => { c ? pass++ : fail++; out.push(`${c ? 'PASS' : 'FAIL'} ${n}`); }; // names only, never content
const H = (cookie) => ({ 'content-type': 'application/json', 'x-notes': '1', origin: ORIGIN, ...(cookie ? { cookie } : {}) });
async function req(path, { method = 'GET', cookie, body } = {}) {
  const res = await fetch(BASE + path, { method, headers: method === 'GET' ? (cookie ? { cookie } : {}) : H(cookie), body: body ? JSON.stringify(body) : undefined });
  let data = null; try { data = await res.json(); } catch {}
  return { status: res.status, headers: res.headers, data };
}

// ---- API ----
ok((await req('/api/health')).status === 200, 'api: health');
ok((await req('/api/moods', { method: 'POST', body: { score: 3 } })).status === 401, 'api: unauthenticated POST /api/moods -> 401');
ok((await req('/api/moods/1', { method: 'DELETE', body: {} })).status === 401, 'api: unauthenticated DELETE /api/moods/1 -> 401');
const app = await (await fetch(BASE + '/app.js')).text();
ok(app.includes('function renderInsights') && app.includes('/api/moods'), 'api: new client is live');
const lr = await req('/api/login', { method: 'POST', body: { password: PW, keep: false } });
const m = (lr.headers.get('set-cookie') || '').match(/__Host-wn=([^;]+)/);
const c = m ? `__Host-wn=${m[1]}` : null;
ok(lr.status === 200 && c, 'api: sign in');
const st = (await req('/api/state', { cookie: c })).data;
ok(Array.isArray(st.moods) && st.insights && st.insights.streak && Array.isArray(st.insights.byDay) && st.insights.beforeAfter && Array.isArray(st.insights.words), 'api: state has moods and insights');
for (const [b, why] of [[{ score: 0 }, 'score 0'], [{ score: 6 }, 'score 6'], [{ score: 3, day: '2099-01-01' }, 'future day'], [{ score: 3, phase: 'during', session_id: 1 }, 'bad phase'], [{ score: 3, phase: 'before' }, 'phase without session'], [{ score: 3, phase: 'after', session_id: 999999 }, 'unknown session']]) {
  ok((await req('/api/moods', { method: 'POST', cookie: c, body: b })).status === 400, `api: mood rejected (${why})`);
}
const mk = await req('/api/moods', { method: 'POST', cookie: c, body: { score: 3, note: 'TEST smoke api', private: true } });
ok(mk.status === 201 && mk.data.day === st.today, 'api: TEST check-in saved for today (Chicago)');
const st2 = (await req('/api/state', { cookie: c })).data;
ok(st2.moods.some((x) => x.id === mk.data.id) && st2.insights.streak.checkedInToday && st2.insights.streak.current >= 1, 'api: check-in counted in streak');
ok(!JSON.stringify((await req('/api/prep', { cookie: c })).data).includes('TEST smoke api'), 'api: private check-in left off the prep sheet');
const ex = await req('/api/export', { cookie: c });
ok(ex.status === 200 && Array.isArray(ex.data.mood_checkins) && ex.data.mood_checkins.some((x) => x.id === mk.data.id), 'api: export includes mood_checkins');
ok((await req('/api/moods/' + mk.data.id, { method: 'DELETE', cookie: c })).status === 200, 'api: delete TEST check-in');
ok(!(await req('/api/state', { cookie: c })).data.moods.some((x) => x.id === mk.data.id), 'api: TEST check-in gone');
ok((await req('/api/logout', { method: 'POST', cookie: c })).status === 200, 'api: sign out this session only');

// ---- browser, phone and desktop ----
const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox'] });
for (const [w, h, label] of [[390, 844, 'phone'], [1280, 860, 'desktop']]) {
  const ctx = await browser.newContext({ viewport: { width: w, height: h }, deviceScaleFactor: w < 500 ? 2 : 1, timezoneId: 'America/Chicago' });
  const p = await ctx.newPage();
  let errors = 0, external = 0;
  p.on('pageerror', () => errors++); p.on('console', (msg) => { if (msg.type() === 'error' && !/status of 40[01]/.test(msg.text())) errors++; });
  p.on('request', (r) => { if (!r.url().startsWith(ORIGIN)) external++; });
  p.on('dialog', (d) => d.accept());
  await p.goto(BASE + '/'); await p.waitForSelector('#login:not([hidden])');
  await p.fill('#password', PW); await p.click('#loginBtn'); await p.waitForSelector('#app:not([hidden])');
  ok(await p.locator('#tabs button').count() === 5, `${label}: five tabs incl. Insights`);
  ok(await p.isVisible('#checkinCard') && await p.locator('#checkinCard [data-mood]').count() === 5, `${label}: Home check-in with 1-5 buttons`);
  const before = await p.evaluate(async () => (await (await fetch('/api/state')).json()).insights.streak.checkedInToday);
  ok(before === !(await p.isVisible('#nudgeCheckin')), `${label}: "Check in today" nudge matches today's state`);
  await p.click('#checkinCard [data-mood="4"]');
  await p.fill('#moodNote', `TEST smoke ${label}`);
  await p.check('#moodPrivate');
  await p.click('#moodSave');
  await p.waitForSelector('#streak');
  ok(/4 · Good/.test(await p.textContent('#moodToday')) && !(await p.isVisible('#nudgeCheckin')), `${label}: check-in saved, streak shown, nudge gone`);
  await p.click('#tabs button[data-tab=insights]');
  ok(await p.isVisible('#stats') && await p.isVisible('#moodChart circle.pt'), `${label}: Insights shows stats and the mood chart`);
  ok(await p.$eval('#moodChart', (e) => e.getBoundingClientRect().width <= innerWidth), `${label}: chart fits the screen`);
  if (w > 900) ok(await p.$eval('.insights-grid', (e) => getComputedStyle(e).gridTemplateColumns.split(' ').length) === 2, `${label}: insights in two columns`);
  await p.click('#tabs button[data-tab=sessions]');
  if (await p.locator('[data-sess]').count()) {
    await p.locator('[data-sess]').first().click();
    ok(await p.isVisible('#beforeCard') && await p.isVisible('#afterCard') && await p.locator('#beforeCard textarea').count() === 3, `${label}: session page has before/after prompts (view only, nothing changed)`);
    await p.click('#backSess');
  }
  // remove only this run's TEST check-in(s), by id
  const left = await p.evaluate(async (note) => {
    const Hh = { 'x-notes': '1', 'content-type': 'application/json' };
    const s = await (await fetch('/api/state')).json();
    for (const x of s.moods.filter((m) => m.note === note)) await fetch('/api/moods/' + x.id, { method: 'DELETE', headers: Hh, body: '{}' });
    return (await (await fetch('/api/state')).json()).moods.filter((m) => /^TEST smoke/.test(m.note)).length;
  }, `TEST smoke ${label}`);
  ok(left === 0, `${label}: TEST check-in deleted`);
  ok(errors === 0, `${label}: no console errors`);
  ok(external === 0, `${label}: no third-party requests`);
  await p.click('#lockBtn'); await p.waitForSelector('#login:not([hidden])');
  ok(true, `${label}: locked (this session only)`);
  await ctx.close();
}
await browser.close();
console.log(out.join('\n'));
console.log(`\nsmoke: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
