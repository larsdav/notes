// Live API tests. The password comes from NOTES_PASSWORD_DAVID and is never printed.
//   BASE=<url> node test/api.mjs main      (auth, CSRF, 401s, headers, notes/sessions/prep, privacy; writes /tmp/wn-expiry.json)
//   BASE=<url> DRAFT=1 node test/api.mjs draft   (real AI drafts from fake notes)
//   (age the "idle" session in /tmp/wn-expiry.json by 31 minutes in D1) BASE=<url> node test/api.mjs expiry
//   BASE=<url> node test/api.mjs ratelimit (locks sign-in from this IP for 15 minutes; clear login_attempts after)
//   (insert 20 recent failed attempts) BASE=<url> node test/api.mjs global
//   BASE=<local url> node test/api.mjs features  (tags, repeating sessions, restore, summary versions, passkeys; LOCAL ONLY:
//   restore writes rows with fixed ids 900001+, and repeat settings are changed)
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
  for (const [m, p] of [['GET', '/api/state'], ['GET', '/api/me'], ['GET', '/api/prep'], ['GET', '/api/export'], ['POST', '/api/notes'], ['PUT', '/api/notes/1'], ['POST', '/api/sessions'], ['POST', '/api/sessions/1/draft'], ['PUT', '/api/settings'], ['POST', '/api/moods'], ['DELETE', '/api/moods/1'], ['POST', '/api/logout']]) {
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
  // mood check-ins, streak, insights
  const today = st1.today;
  const m1 = await req('/api/moods', { method: 'POST', cookie: c, body: { score: 4, note: '  TEST feeling   steady  ' } });
  ok(m1.status === 201 && m1.data.day === today && m1.data.phase === null, 'daily check-in saved for today (Chicago)', m1.status);
  const mp = await req('/api/moods', { method: 'POST', cookie: c, body: { score: 2, note: 'TEST PRIVATE heron', private: true } });
  ok(mp.status === 201, 'private check-in saved');
  const yday = new Date(Date.parse(today + 'T12:00:00Z') - 864e5).toISOString().slice(0, 10);
  ok((await req('/api/moods', { method: 'POST', cookie: c, body: { score: 3, day: yday } })).status === 201, 'check-in for an earlier day');
  for (const [b, why] of [[{ score: 0 }, 'score 0'], [{ score: 6 }, 'score 6'], [{ score: 2.5 }, 'score 2.5'], [{ score: 'x' }, 'score text'], [{ score: 3, day: '2099-01-01' }, 'future day'], [{ score: 3, day: '2026-02-30' }, 'bad day'], [{ score: 3, phase: 'during', session_id: sid }, 'bad phase'], [{ score: 3, phase: 'before' }, 'phase without session'], [{ score: 3, session_id: sid }, 'session without phase'], [{ score: 3, phase: 'after', session_id: 999999 }, 'unknown session']]) {
    ok((await req('/api/moods', { method: 'POST', cookie: c, body: b })).status === 400, `mood rejected: ${why}`);
  }
  const b1 = await req('/api/moods', { method: 'POST', cookie: c, body: { score: 1, phase: 'before', session_id: sid } });
  const b2 = await req('/api/moods', { method: 'POST', cookie: c, body: { score: 2, phase: 'before', session_id: sid } });
  const a1 = await req('/api/moods', { method: 'POST', cookie: c, body: { score: 5, phase: 'after', session_id: sid } });
  ok(b1.status === 201 && b2.status === 201 && a1.status === 201, 'before/after moods saved on a session');
  const st3 = (await req('/api/state', { cookie: c })).data;
  ok(st3.moods.filter((x) => x.session_id === sid && x.phase === 'before').map((x) => x.score).join() === '2', 'a new "before" mood replaces the old one for that session');
  ok(st3.moods.find((x) => x.id === m1.data.id).note === 'TEST feeling steady', 'check-in note trimmed to one line');
  ok(st3.insights.streak.current >= 2 && st3.insights.streak.today && st3.insights.streak.checkedInToday, 'streak counts today and yesterday', JSON.stringify(st3.insights.streak));
  const row = st3.insights.beforeAfter.rows.find((r) => r.id === sid);
  ok(row && row.before === 2 && row.after === 5 && row.change === 3, 'insights: before vs after for the session', JSON.stringify(row));
  ok(st3.insights.byDay.some((d) => d.day === today) && st3.insights.byDay.some((d) => d.day === yday), 'insights: mood by day');
  ok(st3.insights.words.length > 0 && st3.insights.words.every((w) => !['the', 'and', 'i'].includes(w.word)), 'insights: top words without stopwords');
  const pm = (await req('/api/prep', { cookie: c })).data;
  ok(pm.mood && !JSON.stringify(pm).includes('heron'), 'prep sheet leaves out private check-ins');
  const ed = await req('/api/moods/' + m1.data.id, { method: 'PUT', cookie: c, body: { score: 5, private: true } });
  ok(ed.status === 200 && ed.data.mood.score === 5 && ed.data.mood.private === 1, 'edit a check-in');
  ok((await req('/api/moods/' + m1.data.id, { method: 'PUT', cookie: c, body: { score: 9 } })).status === 400, 'edit rejects score 9');
  ok((await req('/api/moods/999999', { method: 'DELETE', cookie: c })).status === 404, 'unknown check-in -> 404');
  ok((await req('/api/moods', { method: 'POST', body: { score: 3 }, headers: { 'content-type': 'application/json', cookie: c, origin: ORIGIN } })).status === 403, 'mood without X-Notes header -> 403');
  const exm = await req('/api/export', { cookie: c });
  ok(Array.isArray(exm.data.mood_checkins) && exm.data.mood_checkins.length === 5, 'JSON export includes mood check-ins', exm.data.mood_checkins && exm.data.mood_checkins.length);
  ok((await req('/api/moods/' + mp.data.id, { method: 'DELETE', cookie: c })).status === 200, 'delete a check-in');

  // clean this phase's rows
  for (const s of (await req('/api/state', { cookie: c })).data.sessions) await req('/api/sessions/' + s.id, { method: 'DELETE', cookie: c });
  for (const n of [n1, n2, n3]) await req('/api/notes/' + n.data.id, { method: 'DELETE', cookie: c });
  await req('/api/settings', { method: 'PUT', cookie: c, body: { therapist: '' } });
  const st4 = (await req('/api/state', { cookie: c })).data;
  ok(st4.moods.filter((x) => x.phase).length === 0 && st4.moods.length === 4, 'deleting a session keeps its moods as plain check-ins', st4.moods.length);
  for (const x of st4.moods) await req('/api/moods/' + x.id, { method: 'DELETE', cookie: c });
  const st2 = (await req('/api/state', { cookie: c })).data;
  ok(!st2.notes.length && !st2.sessions.length && !st2.items.length && !st2.moods.length, 'deleted this phase\'s TEST data');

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

if (phase === 'features') {
  const { cookie: c } = await login();
  const st = async () => (await req('/api/state', { cookie: c })).data;
  const today = (await st()).today;
  const addDays = (d, k) => new Date(Date.parse(d + 'T12:00:00Z') + k * 864e5).toISOString().slice(0, 10);

  // mood tags
  const mt = await req('/api/moods', { method: 'POST', cookie: c, body: { score: 2, tags: ['work', 'bogus', 'sleep', 'work'] } });
  ok(mt.status === 201 && JSON.stringify(mt.data.tags) === '["sleep","work"]', 'check-in keeps known tags only, once each', JSON.stringify(mt.data));
  let s1 = await st();
  ok(JSON.stringify(s1.moods.find((m) => m.id === mt.data.id).tags) === '["sleep","work"]' && s1.insights.tags.some((t) => t.tag === 'sleep'), 'tags come back in state and insights');
  await req('/api/moods/' + mt.data.id, { method: 'PUT', cookie: c, body: { tags: ['money'] } });
  ok(JSON.stringify((await st()).moods.find((m) => m.id === mt.data.id).tags) === '["money"]', 'tags can be changed');
  await req('/api/moods/' + mt.data.id, { method: 'DELETE', cookie: c });

  // repeating sessions
  ok((await req('/api/settings', { method: 'PUT', cookie: c, body: { repeat_every: 5 } })).status === 400, 'repeat must be 0, 7 or 14');
  const past = (await req('/api/sessions', { method: 'POST', cookie: c, body: { date: addDays(today, -3) } })).data.id;
  await req('/api/settings', { method: 'PUT', cookie: c, body: { repeat_every: 7 } });
  s1 = await st();
  const auto = s1.sessions.find((x) => x.date === addDays(today, 4));
  ok(auto && s1.week.nextSession && s1.week.nextSession.id === auto.id && s1.settings.repeat_every === 7, 'weekly repeat adds the next session (latest + 7 days)', JSON.stringify(s1.sessions.map((x) => x.date)));
  ok((await st()).sessions.filter((x) => x.date === addDays(today, 4)).length === 1, 'loading again adds no duplicate');
  await req('/api/sessions/' + auto.id, { method: 'DELETE', cookie: c });
  ok(!(await st()).sessions.some((x) => x.date === addDays(today, 4)), 'a deleted repeat session (a skipped week) is not added back');
  await req('/api/settings', { method: 'PUT', cookie: c, body: { repeat_every: 0 } });
  await req('/api/sessions/' + past, { method: 'DELETE', cookie: c });

  // restore from a backup (merge) + summary versions
  const backup = {
    app: 'Notes', settings: {},
    notes: [{ id: 900001, text: 'TEST restored note', starred: 1, private: 0, covered_at: null, covered_session_id: null, created_at: Date.now(), updated_at: Date.now() }, { id: 900002, text: '', created_at: 1, updated_at: 1 }],
    sessions: [{ id: 900001, date: today, discussed: 'TEST restored talk', discussed_private: 0, summary: 'TEST summary now', summary_tone: 'warm', summary_at: 1, created_at: 1, updated_at: 1 }],
    items: [{ id: 900001, session_id: 900001, kind: 'homework', text: 'TEST restored homework', private: 0, done: 0, done_at: null, created_at: 1 }],
    mood_checkins: [{ id: 900001, day: today, score: 3, note: 'TEST restored check-in', private: 0, session_id: null, phase: null, created_at: 1, tags: ['family'] }],
    summary_versions: [{ id: 900001, session_id: 900001, text: 'TEST older summary', tone: 'short', created_at: 1 }],
  };
  const im = await req('/api/import', { method: 'POST', cookie: c, body: backup });
  ok(im.status === 200 && im.data.added.notes === 1 && im.data.added.sessions === 1 && im.data.added.items === 1 && im.data.added.checkins === 1 && im.data.added.versions === 1 && im.data.added.tags === 1 && im.data.skippedBad === 1, 'restore adds each kind of row and skips the unreadable one', JSON.stringify(im.data));
  const im2 = await req('/api/import', { method: 'POST', cookie: c, body: backup });
  ok(im2.status === 200 && im2.data.alreadyHere === 5 && im2.data.added.notes === 0, 'restoring again changes nothing (already here)', JSON.stringify(im2.data));
  await req('/api/notes/900001', { method: 'PUT', cookie: c, body: { text: 'TEST edited after backup' } });
  await req('/api/import', { method: 'POST', cookie: c, body: backup });
  ok((await st()).notes.find((n) => n.id === 900001).text === 'TEST edited after backup', 'restore never overwrites a newer row');
  ok((await req('/api/import', { method: 'POST', cookie: c, body: { app: 'Other' } })).status === 400, 'a file that is not a Notes backup -> 400');
  ok((await req('/api/import', { method: 'POST', body: backup })).status === 401, 'restore needs sign-in');
  const v1 = await req('/api/sessions/900001/versions', { cookie: c });
  ok(v1.status === 200 && v1.data.versions.length === 1 && v1.data.versions[0].text === 'TEST older summary', 'earlier summary versions listed');
  const rs = await req(`/api/sessions/900001/versions/${v1.data.versions[0].id}/restore`, { method: 'POST', cookie: c });
  ok(rs.status === 200 && rs.data.summary === 'TEST older summary' && rs.data.summary_tone === 'short', 'restore an earlier summary');
  const v2 = (await req('/api/sessions/900001/versions', { cookie: c })).data.versions;
  ok(v2.length === 2 && v2[0].text === 'TEST summary now', 'the summary it replaced is kept as a version', JSON.stringify(v2.map((v) => v.text)));
  ok((await req('/api/sessions/900001/versions/1/restore', { method: 'POST', cookie: c })).status === 404, "another session's version id -> 404");
  const ex = (await req('/api/export', { cookie: c })).data;
  ok(ex.summary_versions.length === 2 && JSON.stringify(ex.mood_checkins.find((m) => m.id === 900001).tags) === '["family"]', 'export includes summary versions and tags');
  await req('/api/sessions/900001', { method: 'DELETE', cookie: c });
  ok(!(await req('/api/export', { cookie: c })).data.summary_versions.length, "deleting a session deletes its versions");
  await req('/api/notes/900001', { method: 'DELETE', cookie: c });
  await req('/api/moods/900001', { method: 'DELETE', cookie: c });

  // passkeys, against a simulated authenticator
  const { webcrypto: wc } = await import('node:crypto');
  const b64u = (b) => Buffer.from(b).toString('base64url');
  const host = new URL(BASE).hostname;
  const authData = async (flags = 0x05, count = 0, rp = host) => { const a = Buffer.alloc(37); Buffer.from(await wc.subtle.digest('SHA-256', Buffer.from(rp))).copy(a); a[32] = flags; a.writeUInt32BE(count, 33); return a; };
  const cdata = (type, challenge, origin = ORIGIN) => Buffer.from(JSON.stringify({ type, challenge, origin }));
  const der = (raw) => { const int = (b) => { let i = 0; while (i < 31 && b[i] === 0) i++; b = b.subarray(i); return b[0] & 0x80 ? [2, b.length + 1, 0, ...b] : [2, b.length, ...b]; }; const body = [...int(raw.subarray(0, 32)), ...int(raw.subarray(32))]; return Buffer.from([0x30, body.length, ...body]); };
  const kp = await wc.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign']);
  const credId = b64u(wc.getRandomValues(new Uint8Array(16)));
  const signIn = async (challenge, o = {}) => {
    const a = await authData(o.flags, o.count), cd = cdata('webauthn.get', challenge, o.origin);
    const raw = Buffer.from(await wc.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, kp.privateKey, Buffer.concat([a, Buffer.from(await wc.subtle.digest('SHA-256', cd))])));
    return { id: credId, clientDataJSON: b64u(cd), authenticatorData: b64u(a), signature: b64u(der(raw)) };
  };
  ok((await req('/api/passkey/available')).data.available === false, 'no passkey yet');
  ok((await req('/api/passkey/register-options', { method: 'POST', body: { password: PW } })).status === 401, 'adding a passkey needs sign-in');
  const wrong = await req('/api/passkey/register-options', { method: 'POST', cookie: c, body: { password: 'TEST-wrong' } });
  ok(wrong.status === 403 && /didn't work/.test(wrong.data.error), 'adding a passkey with the wrong password -> 403 (not "signed out")', wrong.status);
  const ro = await req('/api/passkey/register-options', { method: 'POST', cookie: c, body: { password: PW } });
  ok(ro.status === 200 && ro.data.rpId === host && ro.data.challenge.length === 43, 'register options with the password');
  const reg = { id: credId, clientDataJSON: b64u(cdata('webauthn.create', ro.data.challenge)), authenticatorData: b64u(await authData()), publicKey: b64u(await wc.subtle.exportKey('spki', kp.publicKey)), alg: -7, name: 'TEST device' };
  const rr = await req('/api/passkey/register', { method: 'POST', cookie: c, body: reg });
  ok(rr.status === 201 && rr.data.id === credId, 'passkey added', rr.text);
  ok((await req('/api/passkey/register', { method: 'POST', cookie: c, body: reg })).status === 400, 'a registration challenge works once');
  ok((await req('/api/passkey/available')).data.available === true && (await st()).passkeys.some((p) => p.id === credId && p.name === 'TEST device'), 'passkey listed in state');
  const lo = await req('/api/passkey/login-options', { method: 'POST' });
  ok(lo.status === 200 && lo.data.allow.includes(credId), 'sign-in options list the passkey');
  const assertion = await signIn(lo.data.challenge);
  const pl = await req('/api/passkey/login', { method: 'POST', body: { ...assertion, keep: true } });
  const pc = ((pl.headers.get('set-cookie') || '').match(/__Host-wn=([^;]+)/) || [])[1];
  ok(pl.status === 200 && pl.data.keep === true && pc && (await req('/api/me', { cookie: '__Host-wn=' + pc })).status === 200, 'passkey sign-in gives a working session');
  ok((await req('/api/passkey/login', { method: 'POST', body: assertion })).status === 400, 'replaying a passkey sign-in fails');
  const lo2 = (await req('/api/passkey/login-options', { method: 'POST' })).data;
  ok((await req('/api/passkey/login', { method: 'POST', body: await signIn(lo2.challenge, { origin: 'https://evil.example' }) })).status === 400, 'a sign-in made for another site fails');
  const lo3 = (await req('/api/passkey/login-options', { method: 'POST' })).data;
  ok((await req('/api/passkey/login', { method: 'POST', body: { ...(await signIn(lo3.challenge)), authenticatorData: b64u(await authData(0x05, 7)) } })).status === 400, 'a tampered sign-in fails');
  const lo4 = (await req('/api/passkey/login-options', { method: 'POST' })).data;
  ok((await req('/api/passkey/login', { method: 'POST', body: await signIn(lo4.challenge, { flags: 0x01 }) })).status === 400, 'a sign-in without fingerprint/screen lock fails');
  ok((await req('/api/passkey/login-options', { method: 'POST', headers: { 'content-type': 'application/json' } })).status === 403, 'passkey endpoints need the CSRF header');
  ok((await req('/api/passkeys/' + credId, { method: 'DELETE', cookie: c })).status === 200 && (await req('/api/passkey/available')).data.available === false, 'remove a passkey');
  await req('/api/logout', { method: 'POST', cookie: '__Host-wn=' + pc });
  await req('/api/logout', { method: 'POST', cookie: c });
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
