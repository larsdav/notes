// Live API tests. The password comes from NOTES_PASSWORD_DAVID and is never printed.
//   BASE=<url> node test/api.mjs main      (auth, CSRF, 401s, headers, notes/sessions/prep, privacy; writes /tmp/wn-expiry.json)
//   BASE=<url> DRAFT=1 node test/api.mjs draft   (real AI drafts from fake notes)
//   (age the "idle" session in /tmp/wn-expiry.json by 31 minutes in D1) BASE=<url> node test/api.mjs expiry
//   BASE=<url> node test/api.mjs ratelimit (locks sign-in from this IP for 15 minutes; clear login_attempts after)
//   (insert 20 recent failed attempts) BASE=<url> node test/api.mjs global
import { createHash } from 'node:crypto';
import { writeFileSync, readFileSync } from 'node:fs';
const BASE = process.env.BASE.replace(/\/$/, '');
const ORIGIN = new URL(BASE).origin;
const PW = process.env.NOTES_PASSWORD_DAVID;
if (!PW) throw new Error('missing NOTES_PASSWORD_DAVID');
const phase = process.argv[2] || 'main';
let pass = 0, fail = 0;
const results = [];
function ok(cond, name, extra = '') { if (cond) pass++; else fail++; results.push(`${cond ? 'PASS' : 'FAIL'} ${name}${extra !== '' && !cond ? ' — ' + extra : ''}`); }
const H = (cookie, extra = {}) => ({ 'content-type': 'application/json', 'x-notes': '1', origin: ORIGIN, ...(cookie ? { cookie } : {}), ...extra });
async function req(path, { method = 'GET', cookie, body, headers } = {}) {
  const res = await fetch(BASE + path, { method, headers: headers || (method === 'GET' ? (cookie ? { cookie } : {}) : H(cookie)), body: body ? JSON.stringify(body) : undefined, redirect: 'manual' });
  const text = await res.text();
  let data = null; try { data = JSON.parse(text); } catch {}
  return { status: res.status, headers: res.headers, text, data };
}
async function login(password = PW, keep = false) {
  const r = await req('/api/login', { method: 'POST', body: { password, keep } });
  const sc = r.headers.get('set-cookie') || '';
  const m = sc.match(/__Host-wn=([^;]+)/);
  return { ...r, sc, cookie: m && m[1] ? `__Host-wn=${m[1]}` : null, token: m && m[1] };
}
const sha = (s) => createHash('sha256').update(s).digest('hex');
const t0 = new Date();

if (phase === 'main') {
  for (const [m, p] of [['GET', '/api/state'], ['GET', '/api/me'], ['GET', '/api/prep'], ['GET', '/api/export'], ['POST', '/api/notes'], ['PUT', '/api/notes/1'], ['POST', '/api/sessions'], ['POST', '/api/sessions/1/draft'], ['PUT', '/api/settings'], ['POST', '/api/logout']]) {
    const r = await req(p, { method: m, body: m === 'GET' ? undefined : {} });
    ok(r.status === 401 && !/TEST/.test(r.text), `unauthenticated ${m} ${p} -> 401`, r.status);
  }
  ok((await req('/api/state', { cookie: '__Host-wn=' + 'A'.repeat(43) })).status === 401, 'made-up session cookie -> 401');

  const home = await req('/');
  ok(home.status === 200 && /<title>Notes<\/title>/.test(home.text), 'index served, title Notes');
  ok(/name="robots" content="noindex/.test(home.text), 'noindex meta');
  ok((home.headers.get('x-robots-tag') || '').includes('noindex'), 'X-Robots-Tag noindex');
  ok(home.headers.get('x-frame-options') === 'DENY', 'X-Frame-Options DENY');
  ok(home.headers.get('referrer-policy') === 'no-referrer', 'Referrer-Policy no-referrer');
  const csp = home.headers.get('content-security-policy') || '';
  ok(csp.includes("default-src 'none'") && csp.includes("script-src 'self'") && csp.includes("frame-ancestors 'none'") && !/https?:/.test(csp), 'CSP self-only, no third-party sources');
  ok(/Disallow: \/\s*$/m.test((await req('/robots.txt')).text), 'robots.txt Disallow: /');
  const man = await req('/manifest.webmanifest');
  ok(man.data && man.data.name === 'Notes' && man.data.short_name === 'Notes' && man.data.display === 'standalone', 'manifest name/short_name Notes, standalone');
  const icon = await fetch(BASE + '/icons/icon-512.png'); const ib = Buffer.from(await icon.arrayBuffer());
  ok(icon.status === 200 && ib.readUInt32BE(16) === 512, 'icon-512 is a 512px PNG');
  const sw = await req('/sw.js');
  ok(sw.status === 200 && sw.text.includes("startsWith('/api/')") && !sw.text.includes('__VERSION__'), 'service worker served, never caches /api/');
  const app = (await req('/app.js')).text;
  const urls = (home.text + sw.text + man.text + app).match(/https?:\/\/[^\s"'`)<]+/g) || [];
  ok(urls.every((u) => u.startsWith('https://developers.cloudflare.com/workers-ai/platform/data-usage/')), 'no third-party URLs in assets (only the Cloudflare policy link)', urls.join(' '));
  ok(!/therapy|therapist/i.test(home.text + man.text), 'html/manifest are neutral (no "therapy")');

  // CSRF on login
  ok((await req('/api/login', { method: 'POST', body: { password: 'x' }, headers: { 'content-type': 'application/json', origin: ORIGIN } })).status === 403, 'login without X-Notes header -> 403');
  ok((await req('/api/login', { method: 'POST', body: { password: 'x' }, headers: { 'content-type': 'application/json', 'x-notes': '1', origin: 'https://evil.example' } })).status === 403, 'login from foreign Origin -> 403');

  // login
  const bad = await login('TEST-wrong-password');
  ok(bad.status === 401 && !bad.cookie && /didn't work/.test(bad.data.error), 'wrong password -> 401, no cookie', bad.status);
  ok((await req('/api/login', { method: 'POST', body: {} })).status === 400, 'empty password -> 400');
  const d = await login();
  ok(d.status === 200 && d.cookie, 'correct password logs in', d.status);
  ok(/HttpOnly/.test(d.sc) && /Secure/.test(d.sc) && /SameSite=Strict/.test(d.sc) && /Path=\//.test(d.sc) && !/Max-Age/.test(d.sc) && d.token.length === 43, 'cookie __Host-, HttpOnly, Secure, SameSite=Strict, session-only, 32-byte token');
  const k = await login(PW, true);
  ok(k.status === 200 && /Max-Age=2592000/.test(k.sc), 'keep me signed in -> 30-day cookie');
  const me = await req('/api/me', { cookie: d.cookie });
  ok(me.status === 200 && me.data.keep === false, '/api/me signed in');
  const st0 = await req('/api/state', { cookie: d.cookie });
  ok(st0.status === 200 && st0.headers.get('cache-control') === 'no-store' && st0.headers.get('x-frame-options') === 'DENY', 'API responses are no-store + security headers');
  ok(st0.data.tz === 'America/Chicago' && /^\d{4}-\d{2}-\d{2}$/.test(st0.data.today), 'state reports Chicago day');

  // CSRF on writes with a valid session
  const W = { text: 'TEST csrf' };
  ok((await req('/api/notes', { method: 'POST', body: W, headers: { 'content-type': 'application/json', origin: ORIGIN, cookie: d.cookie } })).status === 403, 'write without X-Notes header -> 403');
  ok((await req('/api/notes', { method: 'POST', body: W, headers: { 'content-type': 'application/json', 'x-notes': '1', origin: 'https://evil.example', cookie: d.cookie } })).status === 403, 'write with foreign Origin -> 403');
  ok((await req('/api/notes', { method: 'POST', body: W, headers: { 'content-type': 'application/json', 'x-notes': '1', cookie: d.cookie } })).status === 403, 'write with no Origin -> 403');

  // notes + sessions + prep + privacy
  const c = d.cookie;
  ok((await req('/api/notes', { method: 'POST', cookie: c, body: { text: '   ' } })).status === 400, 'empty note rejected');
  const n1 = await req('/api/notes', { method: 'POST', cookie: c, body: { text: 'TEST chores and communication', starred: true } });
  const n2 = await req('/api/notes', { method: 'POST', cookie: c, body: { text: 'TEST PRIVATE-okapi keep this to myself', starred: true, private: true } });
  const n3 = await req('/api/notes', { method: 'POST', cookie: c, body: { text: 'TEST sleep schedule' } });
  ok(n1.status === 201 && n2.status === 201 && n3.status === 201, 'create 3 notes (one private)');
  ok((await req('/api/notes/' + n3.data.id, { method: 'PUT', cookie: c, body: { text: 'TEST sleep schedule (edited)' } })).data.note.text === 'TEST sleep schedule (edited)', 'edit a note');
  const prep = await req('/api/prep', { cookie: c });
  ok(prep.status === 200 && prep.data.starred.some((n) => n.id === n1.data.id) && prep.data.open.some((n) => n.id === n3.data.id), 'prep sheet lists starred + open notes');
  ok(!prep.text.includes('okapi') && prep.data.hiddenPrivate === 1, 'prep sheet excludes the private note (and counts it)');
  const s1 = await req('/api/sessions', { method: 'POST', cookie: c, body: { date: st0.data.today } });
  ok(s1.status === 201 && s1.data.date === st0.data.today, 'create a session for today');
  ok((await req('/api/sessions', { method: 'POST', cookie: c, body: { date: '2026-02-30' } })).data.date === st0.data.today, 'invalid date falls back to today');
  // that second session (today) is deleted below
  const sid = s1.data.id;
  const hw = await req(`/api/sessions/${sid}/items`, { method: 'POST', cookie: c, body: { kind: 'homework', text: 'TEST weekly check-in' } });
  const tk = await req(`/api/sessions/${sid}/items`, { method: 'POST', cookie: c, body: { kind: 'takeaway', text: 'TEST pause first' } });
  ok(hw.status === 201 && tk.status === 201, 'add homework + takeaway');
  ok((await req(`/api/sessions/${sid}/items`, { method: 'POST', cookie: c, body: { kind: 'bogus', text: 'x' } })).status === 400, 'bad item kind rejected');
  ok((await req(`/api/sessions/${sid}`, { method: 'PUT', cookie: c, body: { discussed: 'TEST we talked' } })).data.session.discussed === 'TEST we talked', 'save "what we discussed"');
  ok((await req('/api/notes/' + n1.data.id, { method: 'PUT', cookie: c, body: { covered: true, session_id: sid } })).data.note.covered_session_id === sid, 'check off a topic in the session');
  const st1 = (await req('/api/state', { cookie: c })).data;
  ok(st1.week.covered.some((n) => n.id === n1.data.id) && st1.week.fresh.every((n) => n.id !== n1.data.id), 'covered topic leaves the open list');
  ok(st1.week.carried.some((n) => n.id === n3.data.id), 'open topic carries over after the session is written');
  const prep2 = (await req('/api/prep', { cookie: c })).data;
  ok(prep2.homework.some((h) => h.id === hw.data.id) && !prep2.starred.some((n) => n.id === n1.data.id), 'prep: open homework shows, covered topic gone');
  ok((await req('/api/items/' + hw.data.id, { method: 'PUT', cookie: c, body: { done: true } })).data.item.done === 1, 'check off homework');
  ok(!(await req('/api/prep', { cookie: c })).data.homework.length, 'done homework leaves the prep sheet');
  ok((await req(`/api/sessions/${sid}`, { method: 'PUT', cookie: c, body: { summary: 'TEST edited summary', summary_tone: 'short' } })).data.session.summary === 'TEST edited summary', 'save edited summary on the session');
  ok((await req('/api/settings', { method: 'PUT', cookie: c, body: { therapist: 'TEST Name' } })).data.therapist === 'TEST Name', 'save therapist name');
  const ex = await req('/api/export', { cookie: c });
  ok(ex.status === 200 && /attachment; filename="notes-backup-/.test(ex.headers.get('content-disposition') || '') && ex.data.notes.length >= 3 && ex.data.sessions.length >= 1 && ex.data.items.length >= 2, 'JSON export has notes, sessions, items');
  ok(ex.headers.get('cache-control') === 'no-store', 'export is no-store');
  ok((await req('/api/notes/999999', { method: 'PUT', cookie: c, body: { text: 'x' } })).status === 404, 'unknown note -> 404');
  // clean this phase's rows
  for (const s of (await req('/api/state', { cookie: c })).data.sessions) await req('/api/sessions/' + s.id, { method: 'DELETE', cookie: c });
  for (const n of [n1, n2, n3]) await req('/api/notes/' + n.data.id, { method: 'DELETE', cookie: c });
  await req('/api/settings', { method: 'PUT', cookie: c, body: { therapist: '' } });
  const st2 = (await req('/api/state', { cookie: c })).data;
  ok(!st2.notes.length && !st2.sessions.length && !st2.items.length, 'deleted this phase\'s TEST data');

  // logout + sign out everywhere
  const d2 = await login();
  const lo = await req('/api/logout', { method: 'POST', cookie: d2.cookie });
  ok(lo.status === 200 && /Max-Age=0/.test(lo.headers.get('set-cookie') || ''), 'Lock now clears cookie');
  ok((await req('/api/me', { cookie: d2.cookie })).status === 401, 'locked session is dead');
  const la = await req('/api/logout-all', { method: 'POST', cookie: k.cookie });
  ok(la.status === 200 && la.data.ended >= 2, 'sign out everywhere', JSON.stringify(la.data));
  ok((await req('/api/me', { cookie: d.cookie })).status === 401, 'other sessions dead after sign-out-everywhere');

  const e1 = await login(PW, false), e2 = await login(PW, true);
  writeFileSync('/tmp/wn-expiry.json', JSON.stringify({ idle: { cookie: e1.cookie, hash: sha(e1.token) }, kept: { cookie: e2.cookie, hash: sha(e2.token) } }), { mode: 0o600 });
  console.log('AGE_THESE', JSON.stringify({ idle: sha(e1.token), kept: sha(e2.token) }));
}

if (phase === 'draft') {
  const { cookie: c } = await login();
  const today = (await req('/api/state', { cookie: c })).data.today;
  const s = (await req('/api/sessions', { method: 'POST', cookie: c, body: { date: today } })).data.id;
  const topic = (await req('/api/notes', { method: 'POST', cookie: c, body: { text: 'TEST Communication around chores' } })).data.id;
  const secret = (await req('/api/notes', { method: 'POST', cookie: c, body: { text: 'TEST PRIVATE pelican budget worry', private: true } })).data.id;
  await req('/api/notes/' + topic, { method: 'PUT', cookie: c, body: { covered: true, session_id: s } });
  await req('/api/notes/' + secret, { method: 'PUT', cookie: c, body: { covered: true, session_id: s } });
  await req('/api/sessions/' + s, { method: 'PUT', cookie: c, body: { discussed: 'TEST We talked about communication around chores, and how I go quiet when I feel criticized. I want to say what I need instead of keeping score.' } });
  await req(`/api/sessions/${s}/items`, { method: 'POST', cookie: c, body: { kind: 'takeaway', text: 'TEST Pause and name the feeling before reacting.' } });
  await req(`/api/sessions/${s}/items`, { method: 'POST', cookie: c, body: { kind: 'takeaway', text: 'TEST PRIVATE flamingo childhood memory', private: true } });
  await req(`/api/sessions/${s}/items`, { method: 'POST', cookie: c, body: { kind: 'homework', text: 'TEST Try a 10-minute check-in with Shelbi on Sunday evenings.' } });
  await req(`/api/sessions/${s}/items`, { method: 'POST', cookie: c, body: { kind: 'takeaway', text: 'TEST It would help if Shelbi tells me when something is bothering her early.' } });
  const out = {};
  for (const tone of ['warm', 'short']) {
    const t = Date.now();
    const r = await req(`/api/sessions/${s}/draft`, { method: 'POST', cookie: c, body: { tone } });
    out[tone] = r;
    ok(r.status === 200 && r.data.draft && r.data.draft.length > 40, `draft (${tone}) returns text in ${Date.now() - t} ms`, r.status + ' ' + r.text.slice(0, 200));
    if (r.status !== 200) continue;
    const txt = r.data.draft, low = txt.toLowerCase();
    console.log(`\n--- ${tone} draft (${r.data.model}, neurons ${r.data.neurons}, tokens ${JSON.stringify(r.data.usage)}) ---\n${txt}\n`);
    ok(/chore/i.test(txt), `${tone}: mentions chores (from the notes)`);
    ok(!/pelican|flamingo|budget|childhood/i.test(txt), `${tone}: private items absent`);
    ok(!/diagnos|disorder|anxiety|depress|adhd|ptsd|trauma|attachment style|narciss|codependen/i.test(low), `${tone}: no diagnoses or clinical labels`);
    ok(!/\[.*name.*\]|\*\*|^#/im.test(txt), `${tone}: no placeholders or markdown`);
    ok(typeof r.data.neurons === 'number' && r.data.neurons > 0, `${tone}: neuron usage reported (${r.data.neurons})`);
  }
  if (out.warm.data && out.short.data) ok(out.short.data.draft.split(/\s+/).length < out.warm.data.draft.split(/\s+/).length, 'short tone is shorter than warm', `${out.short.data.draft.split(/\s+/).length} vs ${out.warm.data.draft.split(/\s+/).length}`);
  const allPriv = (await req('/api/sessions', { method: 'POST', cookie: c, body: { date: today } })).data.id;
  await req('/api/sessions/' + allPriv, { method: 'PUT', cookie: c, body: { discussed: 'TEST private only', discussed_private: true } });
  const none = await req(`/api/sessions/${allPriv}/draft`, { method: 'POST', cookie: c, body: { tone: 'warm' } });
  ok(none.status === 400 && /nothing to summarize/i.test(none.data.error), 'session with only private notes -> 400, nothing sent to AI');
  const exAll = await req(`/api/sessions/${s}/draft`, { method: 'POST', cookie: c, body: { tone: 'warm', exclude: { discussed: true, notes: [topic], items: (await req('/api/state', { cookie: c })).data.items.map((i) => i.id) } } });
  ok(exAll.status === 400, 'everything excluded for this draft -> 400, nothing sent', exAll.status);
  writeFileSync('/tmp/wn-draft.json', JSON.stringify({ warm: out.warm.data, short: out.short.data }, null, 1));
  for (const x of (await req('/api/state', { cookie: c })).data.sessions) await req('/api/sessions/' + x.id, { method: 'DELETE', cookie: c });
  for (const id of [topic, secret]) await req('/api/notes/' + id, { method: 'DELETE', cookie: c });
  await req('/api/logout', { method: 'POST', cookie: c });
}

if (phase === 'mkexp') {
  const e1 = await login(PW, false), e2 = await login(PW, true);
  writeFileSync('/tmp/wn-expiry.json', JSON.stringify({ idle: { cookie: e1.cookie, hash: sha(e1.token) }, kept: { cookie: e2.cookie, hash: sha(e2.token) } }), { mode: 0o600 });
  console.log('AGE_THESE', JSON.stringify({ idle: sha(e1.token), kept: sha(e2.token) }));
}
if (phase === 'expiry') {
  const x = JSON.parse(readFileSync('/tmp/wn-expiry.json', 'utf8'));
  const ri = await req('/api/me', { cookie: x.idle.cookie });
  ok(ri.status === 401, 'session idle 31 min (not kept) -> 401', ri.status + ' ' + ri.text);
  ok((await req('/api/me', { cookie: x.kept.cookie })).status === 200, 'kept session idle 31 min still valid');
  ok((await req('/api/me', { cookie: x.kept.cookie.replace(/.$/, (ch) => (ch === 'A' ? 'B' : 'A')) })).status === 401, 'tampered cookie -> 401');
  await req('/api/logout', { method: 'POST', cookie: x.kept.cookie });
}

if (phase === 'ratelimit') {
  const msgs = []; let lockedAt = 0;
  for (let i = 1; i <= 11; i++) { const r = await login('TEST-wrong-' + i); msgs.push(r.status); if (r.status === 429) { lockedAt = i; ok(r.data.locked && /minute/.test(r.data.error), 'lockout message is friendly', r.data.error); break; } }
  ok(msgs.slice(0, -1).every((x) => x === 401) && lockedAt >= 6 && lockedAt <= 11, `wrong passwords -> 401 until locked; locked on attempt ${lockedAt} (5 per IP / 10 total)`, msgs.join(','));
  const right = await login();
  ok(right.status === 429 && !right.cookie, 'correct password also refused while locked');
}

if (phase === 'global') {
  const r = await login('TEST-nope');
  ok(r.status === 429 && /right now/.test(r.data.error), 'global throttle: 20 recent failures anywhere -> 429', r.status);
}

console.log(results.join('\n'));
console.log(`\n${phase}: ${pass} passed, ${fail} failed (${t0.toISOString()} -> ${new Date().toISOString()})`);
process.exit(fail ? 1 : 0);
