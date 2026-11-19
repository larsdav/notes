// API tests. Sign-in is Cloudflare Access: locally the requests carry a token signed with the dev key from
// `node scripts/mk-deploy.mjs devvars`; against the live app set CF_ACCESS_CLIENT_ID / CF_ACCESS_CLIENT_SECRET (an Access
// service token whose client id is in ACCESS_SERVICE_TOKENS), and Access adds its own token. See test/access-dev.mjs.
//   BASE=<url> node test/api.mjs main      (sign-in, CSRF, 401s, headers, notes/sessions/prep, privacy)
//   BASE=<url> DRAFT=1 node test/api.mjs draft   (real AI drafts from fake notes)
//   BASE=<local url> node test/api.mjs features  (tags, repeating sessions, restore, summary versions; LOCAL ONLY:
//   restore writes rows with fixed ids 900001+, and repeat settings are changed)
//   BASE=<local url> node test/api.mjs mcp       (the AI connection at /mcp: who gets in, the switches, privacy; LOCAL ONLY)
//   BASE=<local url> node test/api.mjs journal   (recently deleted, passages, your own tags, months, search, export; LOCAL ONLY)
import { writeFileSync, readFileSync } from 'node:fs';
import { authHeaders, isLive, signToken, DEV, DEV_KEY_FILE } from './access-dev.mjs';
const BASE = process.env.BASE.replace(/\/$/, '');
const ORIGIN = new URL(BASE).origin;
const phase = process.argv[2] || 'main';
let pass = 0, fail = 0;
const results = [];
function ok(cond, name, extra = '') { if (cond) pass++; else fail++; results.push(`${cond ? 'PASS' : 'FAIL'} ${name}${extra !== '' && !cond ? ' — ' + extra : ''}`); }
const H = (auth, extra = {}) => ({ 'content-type': 'application/json', 'x-notes': '1', origin: ORIGIN, ...(auth || {}), ...extra });
// `auth`: the sign-in headers (from authHeaders()), or nothing for a signed-out request
async function req(path, { method = 'GET', auth, body, headers } = {}) {
  const res = await fetch(BASE + path, { method, headers: headers || (method === 'GET' ? (auth || {}) : H(auth)), body: body ? JSON.stringify(body) : undefined, redirect: 'manual' });
  const text = await res.text();
  let data = null; try { data = JSON.parse(text); } catch {}
  return { status: res.status, headers: res.headers, text, data };
}
// Signed out: the Worker answers 401 itself; live, Access stops the request first (a redirect to its sign-in page).
const refused = (st) => (isLive() ? [302, 401, 403].includes(st) : st === 401);
const t0 = new Date();

if (phase === 'main') {
  for (const [m, p] of [['GET', '/api/state'], ['GET', '/api/me'], ['GET', '/api/prep'], ['GET', '/api/export'], ['POST', '/api/notes'], ['PUT', '/api/notes/1'], ['POST', '/api/sessions'], ['POST', '/api/sessions/1/draft'], ['PUT', '/api/settings'], ['POST', '/api/moods'], ['DELETE', '/api/moods/1']]) {
    const r = await req(p, { method: m, body: m === 'GET' ? undefined : {} });
    ok(refused(r.status) && !/TEST/.test(r.text), `signed out ${m} ${p} -> refused`, r.status);
  }
  ok(refused((await req('/')).status), 'signed out: the page itself is refused');
  const c = await authHeaders();
  if (!isLive()) {
    // the Worker's own check of the Access token (live, Access already stops these at the edge)
    const k = JSON.parse(readFileSync(DEV_KEY_FILE, 'utf8'));
    const now = Math.floor(Date.now() / 1000);
    const tok = (claims, kid = k.kid) => signToken(k.privateJwk, kid, claims);
    for (const [why, t] of [['an email not in ACCESS_EMAILS', await tok({ email: 'someone@else.example' })], ['another Access app (audience)', await tok({ aud: ['other-app'] })],
      ['another Access team (issuer)', await tok({ iss: 'https://other.cloudflareaccess.com' })], ['an expired token', await tok({ exp: now - 300 })], ['an unknown signing key', await tok({}, 'nope')],
      ['a made-up token', 'aaa.bbb.ccc'], ['a token for a service id not listed', await tok({ email: undefined, common_name: 'other.access' })]]) {
      const r = await req('/api/state', { auth: { 'cf-access-jwt-assertion': t } });
      ok(r.status === 401 && !/TEST/.test(r.text), `token with ${why} -> 401`, r.status);
    }
    ok((await req('/api/me', { auth: { 'cf-access-jwt-assertion': await tok({ email: undefined, common_name: DEV.service }) } })).status === 200, 'listed service token -> signed in');
  }
  const me = await req('/api/me', { auth: c });
  ok(me.status === 200 && (isLive() || me.data.email === DEV.email), '/api/me signed in', me.status + ' ' + me.text);

  const home = await req('/', { auth: c });
  ok(home.status === 200 && /<title>Notes<\/title>/.test(home.text), 'index served, title Notes');
  ok(/name="robots" content="noindex/.test(home.text), 'noindex meta');
  ok(/rel="manifest"[^>]*crossorigin="use-credentials"/.test(home.text), 'manifest is fetched with the Access cookie');
  ok((home.headers.get('x-robots-tag') || '').includes('noindex'), 'X-Robots-Tag noindex');
  ok(home.headers.get('x-frame-options') === 'DENY', 'X-Frame-Options DENY');
  ok(home.headers.get('referrer-policy') === 'no-referrer', 'Referrer-Policy no-referrer');
  const csp = home.headers.get('content-security-policy') || '';
  ok(csp.includes("default-src 'none'") && csp.includes("script-src 'self'") && csp.includes("frame-ancestors 'none'") && !/https?:/.test(csp), 'CSP self-only, no third-party sources');
  ok(/Disallow: \/\s*$/m.test((await req('/robots.txt', { auth: c })).text), 'robots.txt Disallow: /');
  const man = await req('/manifest.webmanifest', { auth: c });
  ok(man.data && man.data.name === 'Notes' && man.data.short_name === 'Notes' && man.data.display === 'standalone', 'manifest name/short_name Notes, standalone');
  const icon = await fetch(BASE + '/icons/icon-512.png', { headers: c }); const ib = Buffer.from(await icon.arrayBuffer());
  ok(icon.status === 200 && ib.readUInt32BE(16) === 512, 'icon-512 is a 512px PNG');
  const sw = await req('/sw.js', { auth: c });
  ok(sw.status === 200 && sw.text.includes("startsWith('/api/')") && !sw.text.includes('__VERSION__'), 'service worker served, never caches /api/');
  const app = (await req('/app.js', { auth: c })).text;
  const urls = (home.text + sw.text + man.text + app).match(/https?:\/\/[^\s"'`)<]+/g) || [];
  ok(urls.every((u) => u.startsWith('https://developers.cloudflare.com/workers-ai/platform/data-usage/')), 'no third-party URLs in assets (only the Cloudflare policy link)', urls.join(' '));
  ok(!/therapy|therapist/i.test(home.text + man.text), 'html/manifest are neutral (no "therapy")');

  const st0 = await req('/api/state', { auth: c });
  ok(st0.status === 200 && st0.headers.get('cache-control') === 'no-store' && st0.headers.get('x-frame-options') === 'DENY', 'API responses are no-store + security headers');
  ok(st0.data.tz === 'America/Chicago' && /^\d{4}-\d{2}-\d{2}$/.test(st0.data.today), 'state reports Chicago day');

  // CSRF on writes while signed in (the Access cookie goes with every request, so writes also need the header + Origin)
  const W = { text: 'TEST csrf' };
  ok((await req('/api/notes', { method: 'POST', body: W, headers: { 'content-type': 'application/json', origin: ORIGIN, ...c } })).status === 403, 'write without X-Notes header -> 403');
  ok((await req('/api/notes', { method: 'POST', body: W, headers: { 'content-type': 'application/json', 'x-notes': '1', origin: 'https://evil.example', ...c } })).status === 403, 'write with foreign Origin -> 403');
  ok((await req('/api/notes', { method: 'POST', body: W, headers: { 'content-type': 'application/json', 'x-notes': '1', ...c } })).status === 403, 'write with no Origin -> 403');

  // notes + sessions + prep + privacy
  ok((await req('/api/notes', { method: 'POST', auth: c, body: { text: '   ' } })).status === 400, 'empty note rejected');
  const n1 = await req('/api/notes', { method: 'POST', auth: c, body: { text: 'TEST chores and communication', starred: true } });
  const n2 = await req('/api/notes', { method: 'POST', auth: c, body: { text: 'TEST PRIVATE-okapi keep this to myself', starred: true, private: true } });
  const n3 = await req('/api/notes', { method: 'POST', auth: c, body: { text: 'TEST sleep schedule' } });
  ok(n1.status === 201 && n2.status === 201 && n3.status === 201, 'create 3 notes (one private)');
  ok((await req('/api/notes/' + n3.data.id, { method: 'PUT', auth: c, body: { text: 'TEST sleep schedule (edited)' } })).data.note.text === 'TEST sleep schedule (edited)', 'edit a note');
  // an autosave and a quick toggle sent together must not undo each other (each edit writes only what it changes)
  const rn = (await req('/api/notes', { method: 'POST', auth: c, body: { text: 'TEST race' } })).data.id;
  const rs = (await req('/api/sessions', { method: 'POST', auth: c, body: { date: st0.data.today } })).data.id;
  const lost = [];
  for (let i = 0; i < 30; i++) {
    const priv = i % 2 === 0;
    await Promise.all([req('/api/notes/' + rn, { method: 'PUT', auth: c, body: { private: priv } }), req('/api/notes/' + rn, { method: 'PUT', auth: c, body: { text: 'TEST race ' + i } }),
      req('/api/sessions/' + rs, { method: 'PUT', auth: c, body: { discussed: 'TEST talk ' + i } }), req('/api/sessions/' + rs, { method: 'PUT', auth: c, body: { discussed_private: priv } }), req('/api/sessions/' + rs, { method: 'PUT', auth: c, body: { summary: 'TEST sum ' + i } })]);
    const sr = (await req('/api/state', { auth: c })).data, xn = sr.notes.find((n) => n.id === rn), xs = sr.sessions.find((s) => s.id === rs);
    if (xn.private !== +priv || xn.text !== 'TEST race ' + i || xs.discussed !== 'TEST talk ' + i || xs.discussed_private !== +priv || xs.summary !== 'TEST sum ' + i) lost.push(i);
  }
  ok(!lost.length, 'edits sent at the same time all stick (a text autosave never undoes "private")', lost.join());
  await req('/api/notes/' + rn, { method: 'DELETE', auth: c });
  await req('/api/sessions/' + rs, { method: 'DELETE', auth: c });
  const prep = await req('/api/prep', { auth: c });
  ok(prep.status === 200 && prep.data.starred.some((n) => n.id === n1.data.id) && !('open' in prep.data) && !prep.text.includes('TEST sleep schedule'), 'prep sheet lists flagged entries only, not every entry');
  ok(!prep.text.includes('okapi') && prep.data.hiddenPrivate === 1, 'prep sheet excludes the private note (and counts it)');
  const s1 = await req('/api/sessions', { method: 'POST', auth: c, body: { date: st0.data.today } });
  ok(s1.status === 201 && s1.data.date === st0.data.today, 'create a session for today');
  // form refusals: nothing is saved and the answer says what to fix, in the words the app shows (checkField)
  const refusal = async (label, path, body, msg) => { const r = await req(path, { method: 'POST', auth: c, body }); ok(r.status === 400 && r.data.error === msg, `refused: ${label}`, JSON.stringify([r.status, r.data])); };
  const nSessions = (await req('/api/state', { auth: c })).data.sessions.length;
  await refusal('an invalid session date', '/api/sessions', { date: '2026-02-30' }, 'Pick a date for the session.');
  await refusal('a missing session date', '/api/sessions', {}, 'Pick a date for the session.');
  ok((await req('/api/state', { auth: c })).data.sessions.length === nSessions, 'refused session dates create no session');
  await refusal('an empty entry', '/api/notes', { text: '  ' }, 'Write something to save.');
  await refusal('an entry for a future day', '/api/notes', { text: 'TEST future', day: new Date(Date.parse(st0.data.today + 'T12:00:00Z') + 864e5).toISOString().slice(0, 10) }, 'Pick today or an earlier day.');
  // that second session (today) is deleted below
  const sid = s1.data.id;
  const hw = await req(`/api/sessions/${sid}/items`, { method: 'POST', auth: c, body: { kind: 'homework', text: 'TEST weekly check-in' } });
  const tk = await req(`/api/sessions/${sid}/items`, { method: 'POST', auth: c, body: { kind: 'takeaway', text: 'TEST pause first' } });
  await refusal('an empty takeaway', `/api/sessions/${sid}/items`, { kind: 'takeaway', text: ' ' }, 'Write a takeaway to add.');
  await refusal('an empty homework item', `/api/sessions/${sid}/items`, { kind: 'homework', text: '' }, 'Write the homework or goal to add.');
  ok(hw.status === 201 && tk.status === 201, 'add homework + takeaway');
  ok((await req(`/api/sessions/${sid}/items`, { method: 'POST', auth: c, body: { kind: 'bogus', text: 'x' } })).status === 400, 'bad item kind rejected');
  ok((await req(`/api/sessions/${sid}`, { method: 'PUT', auth: c, body: { discussed: 'TEST we talked' } })).data.session.discussed === 'TEST we talked', 'save "what we discussed"');
  ok((await req('/api/notes/' + n1.data.id, { method: 'PUT', auth: c, body: { covered: true, session_id: sid } })).data.note.covered_session_id === sid, 'check off a topic in the session');
  const st1 = (await req('/api/state', { auth: c })).data;
  ok(st1.notes.find((n) => n.id === n1.data.id).covered_session_id === sid && st1.lastSession && st1.lastSession.date === st1.today && !('week' in st1), 'state: the covered entry keeps its session, and the last session is today');
  const prep2 = (await req('/api/prep', { auth: c })).data;
  ok(prep2.homework.some((h) => h.id === hw.data.id) && !prep2.starred.some((n) => n.id === n1.data.id), 'prep: open homework shows, covered topic gone');
  ok((await req('/api/items/' + hw.data.id, { method: 'PUT', auth: c, body: { done: true } })).data.item.done === 1, 'check off homework');
  ok(!(await req('/api/prep', { auth: c })).data.homework.length, 'done homework leaves the prep sheet');
  ok((await req(`/api/sessions/${sid}`, { method: 'PUT', auth: c, body: { summary: 'TEST edited summary', summary_tone: 'short' } })).data.session.summary === 'TEST edited summary', 'save edited summary on the session');
  ok((await req('/api/settings', { method: 'PUT', auth: c, body: { therapist: 'TEST Name' } })).data.therapist === 'TEST Name', 'save therapist name');
  const ex = await req('/api/export', { auth: c });
  ok(ex.status === 200 && /attachment; filename="notes-backup-/.test(ex.headers.get('content-disposition') || '') && ex.data.notes.length >= 3 && ex.data.sessions.length >= 1 && ex.data.items.length >= 2, 'JSON export has notes, sessions, items');
  ok(ex.headers.get('cache-control') === 'no-store', 'export is no-store');
  ok((await req('/api/notes/999999', { method: 'PUT', auth: c, body: { text: 'x' } })).status === 404, 'unknown note -> 404');
  // journal entries: optional mood and tags, back-dating, long text
  const today = st1.today;
  const dayOfMs = (ms) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));
  const weekAgo = new Date(Date.parse(today + 'T12:00:00Z') - 7 * 864e5).toISOString().slice(0, 10);
  const e1 = await req('/api/notes', { method: 'POST', auth: c, body: { text: 'TEST entry with mood', mood: 4, tags: ['sleep', 'Dog Walks', '<b>', 'work', 'sleep'], day: weekAgo } });
  ok(e1.status === 201 && e1.data.mood === 4 && e1.data.tags.join() === 'dog walks,sleep,work' && dayOfMs(e1.data.created_at) === weekAgo, 'entry saved with a mood, tidy tags (any of the right shape), on an earlier day', JSON.stringify(e1.data));
  const eRow = async () => (await req('/api/state', { auth: c })).data.notes.find((n) => n.id === e1.data.id);
  ok((await eRow()).mood === 4 && (await eRow()).tags.join() === 'dog walks,sleep,work' && (await req('/api/state', { auth: c })).data.notes.find((n) => n.id === n3.data.id).mood === null, 'state: entries carry their mood and tags (null when none)');
  for (const [b, why] of [[{ text: 'TEST x', mood: 0 }, 'mood 0'], [{ text: 'TEST x', mood: 6 }, 'mood 6'], [{ text: 'TEST x', mood: '3' }, 'mood as text'], [{ text: 'TEST x', day: '2099-01-01' }, 'a future day'], [{ text: 'TEST x', day: 'yesterday' }, 'a bad day']]) {
    ok((await req('/api/notes', { method: 'POST', auth: c, body: b })).status === 400, `entry rejected: ${why}`);
  }
  ok((await req('/api/notes/' + e1.data.id, { method: 'PUT', auth: c, body: { mood: 9 } })).status === 400 && (await req('/api/notes/' + e1.data.id, { method: 'PUT', auth: c, body: { day: '2099-01-01' } })).status === 400, 'bad mood or a future day on an edit is rejected');
  const moved = await req('/api/notes/' + e1.data.id, { method: 'PUT', auth: c, body: { day: today, tags: ['family'] } });
  ok(moved.status === 200 && dayOfMs(moved.data.note.created_at) === today && (await eRow()).tags.join() === 'family' && (await eRow()).mood === 4, 'an edit can move the day and replace the tags, and leaves the mood alone');
  ok((await req('/api/state', { auth: c })).data.insights.byDay.some((d) => d.day === today && d.avg === 4), 'the mood on an entry counts in insights on its day');
  await req('/api/notes/' + e1.data.id, { method: 'PUT', auth: c, body: { mood: null } });
  ok((await eRow()).mood === null && (await eRow()).text === 'TEST entry with mood', 'mood can be cleared without touching the text');
  const long = 'TEST ' + 'long entry '.repeat(1400);
  const e2 = await req('/api/notes', { method: 'POST', auth: c, body: { text: long, mood: 2, tags: ['work'] } });
  ok(e2.status === 201 && (await req('/api/state', { auth: c })).data.notes.find((n) => n.id === e2.data.id).text.length === long.trim().length, 'a 15,000-character entry is kept whole');
  ok((await req('/api/export', { auth: c })).data.notes.find((n) => n.id === e2.data.id).mood === 2, 'export carries the mood and tags of an entry');
  await req('/api/notes/' + e2.data.id, { method: 'DELETE', auth: c }); await req('/api/notes/' + e1.data.id, { method: 'DELETE', auth: c });
  const gone = (await req('/api/state', { auth: c })).data;
  ok(!gone.notes.some((n) => n.id === e2.data.id) && !gone.insights.tags.some((t) => t.tag === 'work'), 'deleting an entry removes its mood and tags too');
  // mood check-ins (the old kind, and before/after a session), insights
  const m1 = await req('/api/moods', { method: 'POST', auth: c, body: { score: 4, note: '  TEST feeling   steady  ' } });
  ok(m1.status === 201 && m1.data.day === today && m1.data.phase === null, 'daily check-in saved for today (Chicago)', m1.status);
  const mp = await req('/api/moods', { method: 'POST', auth: c, body: { score: 2, note: 'TEST PRIVATE heron', private: true } });
  ok(mp.status === 201, 'private check-in saved');
  const yday = new Date(Date.parse(today + 'T12:00:00Z') - 864e5).toISOString().slice(0, 10);
  ok((await req('/api/moods', { method: 'POST', auth: c, body: { score: 3, day: yday } })).status === 201, 'check-in for an earlier day');
  for (const [b, why] of [[{ score: 0 }, 'score 0'], [{ score: 6 }, 'score 6'], [{ score: 2.5 }, 'score 2.5'], [{ score: 'x' }, 'score text'], [{ score: 3, day: '2099-01-01' }, 'future day'], [{ score: 3, day: '2026-02-30' }, 'bad day'], [{ score: 3, phase: 'during', session_id: sid }, 'bad phase'], [{ score: 3, phase: 'before' }, 'phase without session'], [{ score: 3, session_id: sid }, 'session without phase'], [{ score: 3, phase: 'after', session_id: 999999 }, 'unknown session']]) {
    ok((await req('/api/moods', { method: 'POST', auth: c, body: b })).status === 400, `mood rejected: ${why}`);
  }
  const b1 = await req('/api/moods', { method: 'POST', auth: c, body: { score: 1, phase: 'before', session_id: sid } });
  const b2 = await req('/api/moods', { method: 'POST', auth: c, body: { score: 2, phase: 'before', session_id: sid } });
  const a1 = await req('/api/moods', { method: 'POST', auth: c, body: { score: 5, phase: 'after', session_id: sid } });
  ok(b1.status === 201 && b2.status === 201 && a1.status === 201, 'before/after moods saved on a session');
  const st3 = (await req('/api/state', { auth: c })).data;
  ok(st3.moods.filter((x) => x.session_id === sid && x.phase === 'before').map((x) => x.score).join() === '2', 'a new "before" mood replaces the old one for that session');
  ok(st3.moods.find((x) => x.id === m1.data.id).note === 'TEST feeling steady', 'check-in note trimmed to one line');
  ok(st3.insights.writing.entries >= 3 && st3.insights.writing.days30 >= 1 && st3.insights.writing.byWeek.length === 12 && !('streak' in st3.insights), 'insights: writing counts, and no streak', JSON.stringify(st3.insights.writing));
  const row = st3.insights.beforeAfter.rows.find((r) => r.id === sid);
  ok(row && row.before === 2 && row.after === 5 && row.change === 3, 'insights: before vs after for the session', JSON.stringify(row));
  ok(st3.insights.byDay.some((d) => d.day === today) && st3.insights.byDay.some((d) => d.day === yday), 'insights: mood by day');
  ok(st3.insights.words.length > 0 && st3.insights.words.every((w) => !['the', 'and', 'i'].includes(w.word)), 'insights: top words without stopwords');
  const pm = (await req('/api/prep', { auth: c })).data;
  ok(pm.mood && !JSON.stringify(pm).includes('heron'), 'prep sheet leaves out private check-ins');
  const ed = await req('/api/moods/' + m1.data.id, { method: 'PUT', auth: c, body: { score: 5, private: true } });
  ok(ed.status === 200 && ed.data.mood.score === 5 && ed.data.mood.private === 1, 'edit a check-in');
  ok((await req('/api/moods/' + m1.data.id, { method: 'PUT', auth: c, body: { score: 9 } })).status === 400, 'edit rejects score 9');
  ok((await req('/api/moods/999999', { method: 'DELETE', auth: c })).status === 404, 'unknown check-in -> 404');
  ok((await req('/api/moods', { method: 'POST', body: { score: 3 }, headers: { 'content-type': 'application/json', ...c, origin: ORIGIN } })).status === 403, 'mood without X-Notes header -> 403');
  const exm = await req('/api/export', { auth: c });
  ok(Array.isArray(exm.data.mood_checkins) && exm.data.mood_checkins.length === 5, 'JSON export includes mood check-ins', exm.data.mood_checkins && exm.data.mood_checkins.length);
  ok((await req('/api/moods/' + mp.data.id, { method: 'DELETE', auth: c })).status === 200, 'delete a check-in');

  // clean this phase's rows
  for (const s of (await req('/api/state', { auth: c })).data.sessions) await req('/api/sessions/' + s.id, { method: 'DELETE', auth: c });
  for (const n of [n1, n2, n3]) await req('/api/notes/' + n.data.id, { method: 'DELETE', auth: c });
  await req('/api/settings', { method: 'PUT', auth: c, body: { therapist: '' } });
  const st4 = (await req('/api/state', { auth: c })).data;
  ok(st4.moods.filter((x) => x.phase).length === 0 && st4.moods.length === 4, 'deleting a session keeps its moods as plain check-ins', st4.moods.length);
  for (const x of st4.moods) await req('/api/moods/' + x.id, { method: 'DELETE', auth: c });
  const st2 = (await req('/api/state', { auth: c })).data;
  ok(!st2.notes.length && !st2.sessions.length && !st2.items.length && !st2.moods.length, 'deleted this phase\'s TEST data');

}

if (phase === 'features') {
  const c = await authHeaders();
  const st = async () => (await req('/api/state', { auth: c })).data;
  const today = (await st()).today;
  const addDays = (d, k) => new Date(Date.parse(d + 'T12:00:00Z') + k * 864e5).toISOString().slice(0, 10);

  // mood tags
  const mt = await req('/api/moods', { method: 'POST', auth: c, body: { score: 2, tags: ['work', 'bogus', 'sleep', 'work'] } });
  ok(mt.status === 201 && JSON.stringify(mt.data.tags) === '["bogus","sleep","work"]', 'check-in keeps its tags once each, A to Z', JSON.stringify(mt.data));
  let s1 = await st();
  ok(JSON.stringify(s1.moods.find((m) => m.id === mt.data.id).tags) === '["bogus","sleep","work"]' && s1.insights.tags.some((t) => t.tag === 'sleep'), 'tags come back in state and insights');
  await req('/api/moods/' + mt.data.id, { method: 'PUT', auth: c, body: { tags: ['money'] } });
  ok(JSON.stringify((await st()).moods.find((m) => m.id === mt.data.id).tags) === '["money"]', 'tags can be changed');
  await req('/api/moods/' + mt.data.id, { method: 'DELETE', auth: c });

  // repeating sessions
  ok((await req('/api/settings', { method: 'PUT', auth: c, body: { repeat_every: 5 } })).status === 400, 'repeat must be 0, 7 or 14');
  const past = (await req('/api/sessions', { method: 'POST', auth: c, body: { date: addDays(today, -3) } })).data.id;
  await req('/api/settings', { method: 'PUT', auth: c, body: { repeat_every: 7 } });
  s1 = await st();
  const auto = s1.sessions.find((x) => x.date === addDays(today, 4));
  ok(auto && s1.nextSession && s1.nextSession.id === auto.id && s1.settings.repeat_every === 7, 'weekly repeat adds the next session (latest + 7 days)', JSON.stringify(s1.sessions.map((x) => x.date)));
  ok((await st()).sessions.filter((x) => x.date === addDays(today, 4)).length === 1, 'loading again adds no duplicate');
  await req('/api/sessions/' + auto.id, { method: 'DELETE', auth: c });
  ok(!(await st()).sessions.some((x) => x.date === addDays(today, 4)), 'a deleted repeat session (a skipped week) is not added back');
  await req('/api/settings', { method: 'PUT', auth: c, body: { repeat_every: 0 } });
  await req('/api/sessions/' + past, { method: 'DELETE', auth: c });

  // restore from a backup (merge) + summary versions
  const backup = {
    app: 'Notes', settings: {},
    notes: [{ id: 900001, text: 'TEST restored note', starred: 1, private: 0, covered_at: null, covered_session_id: null, created_at: Date.now(), updated_at: Date.now() }, { id: 900002, text: '', created_at: 1, updated_at: 1 }],
    sessions: [{ id: 900001, date: today, discussed: 'TEST restored talk', discussed_private: 0, summary: 'TEST summary now', summary_tone: 'warm', summary_at: 1, created_at: 1, updated_at: 1 }],
    items: [{ id: 900001, session_id: 900001, kind: 'homework', text: 'TEST restored homework', private: 0, done: 0, done_at: null, created_at: 1 }],
    mood_checkins: [{ id: 900001, day: today, score: 3, note: 'TEST restored check-in', private: 0, session_id: null, phase: null, created_at: 1, tags: ['family'] }],
    summary_versions: [{ id: 900001, session_id: 900001, text: 'TEST older summary', tone: 'short', created_at: 1 }],
  };
  const im = await req('/api/import', { method: 'POST', auth: c, body: backup });
  ok(im.status === 200 && im.data.added.notes === 1 && im.data.added.sessions === 1 && im.data.added.items === 1 && im.data.added.checkins === 1 && im.data.added.versions === 1 && im.data.added.tags === 1 && im.data.skippedBad === 1, 'restore adds each kind of row and skips the unreadable one', JSON.stringify(im.data));
  const im2 = await req('/api/import', { method: 'POST', auth: c, body: backup });
  ok(im2.status === 200 && im2.data.alreadyHere === 5 && im2.data.added.notes === 0, 'restoring again changes nothing (already here)', JSON.stringify(im2.data));
  await req('/api/notes/900001', { method: 'PUT', auth: c, body: { text: 'TEST edited after backup' } });
  await req('/api/import', { method: 'POST', auth: c, body: backup });
  ok((await st()).notes.find((n) => n.id === 900001).text === 'TEST edited after backup', 'restore never overwrites a newer row');
  ok((await req('/api/import', { method: 'POST', auth: c, body: { app: 'Other' } })).status === 400, 'a file that is not a Notes backup -> 400');
  ok(refused((await req('/api/import', { method: 'POST', body: backup })).status), 'restore needs sign-in');
  const v1 = await req('/api/sessions/900001/versions', { auth: c });
  ok(v1.status === 200 && v1.data.versions.length === 1 && v1.data.versions[0].text === 'TEST older summary', 'earlier summary versions listed');
  const rs = await req(`/api/sessions/900001/versions/${v1.data.versions[0].id}/restore`, { method: 'POST', auth: c });
  ok(rs.status === 200 && rs.data.summary === 'TEST older summary' && rs.data.summary_tone === 'short', 'restore an earlier summary');
  const v2 = (await req('/api/sessions/900001/versions', { auth: c })).data.versions;
  ok(v2.length === 2 && v2[0].text === 'TEST summary now', 'the summary it replaced is kept as a version', JSON.stringify(v2.map((v) => v.text)));
  ok((await req('/api/sessions/900001/versions/1/restore', { method: 'POST', auth: c })).status === 404, "another session's version id -> 404");
  const ex = (await req('/api/export', { auth: c })).data;
  ok(ex.summary_versions.length === 2 && JSON.stringify(ex.mood_checkins.find((m) => m.id === 900001).tags) === '["family"]', 'export includes summary versions and tags');
  await req('/api/sessions/900001', { method: 'DELETE', auth: c });
  ok(!(await req('/api/export', { auth: c })).data.summary_versions.length, "deleting a session deletes its versions");
  await req('/api/notes/900001', { method: 'DELETE', auth: c });
  await req('/api/moods/900001', { method: 'DELETE', auth: c });

}

if (phase === 'draft') {
  const c = await authHeaders();
  const today = (await req('/api/state', { auth: c })).data.today;
  const s = (await req('/api/sessions', { method: 'POST', auth: c, body: { date: today } })).data.id;
  const topic = (await req('/api/notes', { method: 'POST', auth: c, body: { text: 'TEST Communication around chores' } })).data.id;
  const secret = (await req('/api/notes', { method: 'POST', auth: c, body: { text: 'TEST PRIVATE pelican budget worry', private: true } })).data.id;
  await req('/api/notes/' + topic, { method: 'PUT', auth: c, body: { covered: true, session_id: s } });
  await req('/api/notes/' + secret, { method: 'PUT', auth: c, body: { covered: true, session_id: s } });
  await req('/api/sessions/' + s, { method: 'PUT', auth: c, body: { discussed: 'TEST We talked about communication around chores, and how I go quiet when I feel criticized. I want to say what I need instead of keeping score.' } });
  await req(`/api/sessions/${s}/items`, { method: 'POST', auth: c, body: { kind: 'takeaway', text: 'TEST Pause and name the feeling before reacting.' } });
  await req(`/api/sessions/${s}/items`, { method: 'POST', auth: c, body: { kind: 'takeaway', text: 'TEST PRIVATE flamingo childhood memory', private: true } });
  await req(`/api/sessions/${s}/items`, { method: 'POST', auth: c, body: { kind: 'homework', text: 'TEST Try a 10-minute check-in with Shelbi on Sunday evenings.' } });
  await req(`/api/sessions/${s}/items`, { method: 'POST', auth: c, body: { kind: 'takeaway', text: 'TEST It would help if Shelbi tells me when something is bothering her early.' } });
  const out = {};
  for (const tone of ['warm', 'short']) {
    const t = Date.now();
    const r = await req(`/api/sessions/${s}/draft`, { method: 'POST', auth: c, body: { tone } });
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
  const allPriv = (await req('/api/sessions', { method: 'POST', auth: c, body: { date: today } })).data.id;
  await req('/api/sessions/' + allPriv, { method: 'PUT', auth: c, body: { discussed: 'TEST private only', discussed_private: true } });
  const none = await req(`/api/sessions/${allPriv}/draft`, { method: 'POST', auth: c, body: { tone: 'warm' } });
  ok(none.status === 400 && /nothing to summarize/i.test(none.data.error), 'session with only private notes -> 400, nothing sent to AI');
  const exAll = await req(`/api/sessions/${s}/draft`, { method: 'POST', auth: c, body: { tone: 'warm', exclude: { discussed: true, notes: [topic], items: (await req('/api/state', { auth: c })).data.items.map((i) => i.id) } } });
  ok(exAll.status === 400, 'everything excluded for this draft -> 400, nothing sent', exAll.status);
  writeFileSync('/tmp/wn-draft.json', JSON.stringify({ warm: out.warm.data, short: out.short.data }, null, 1));
  for (const x of (await req('/api/state', { auth: c })).data.sessions) await req('/api/sessions/' + x.id, { method: 'DELETE', auth: c });
  for (const id of [topic, secret]) await req('/api/notes/' + id, { method: 'DELETE', auth: c });
}

if (phase === 'features') {
  // weekly copies in R2 and the reminder setting (local: R2 and email are simulated by wrangler dev)
  const c = await authHeaders();
  const st = (await req('/api/state', { auth: c })).data;
  ok(st.settings.remind === true && st.features && st.features.backups === true, 'reminder is on by default; backups are available', JSON.stringify(st.features));
  const off = await req('/api/settings', { method: 'PUT', auth: c, body: { remind: false } });
  ok(off.status === 200 && off.data.remind === false && (await req('/api/state', { auth: c })).data.settings.remind === false, 'reminder can be turned off');
  await req('/api/settings', { method: 'PUT', auth: c, body: { remind: true } });
  const made = await req('/api/backups', { method: 'POST', auth: c, body: {} });
  ok(made.status === 200 && /^notes-backup-\d{4}-\d{2}-\d{2}\.json$/.test(made.data.name), 'save a copy now', made.text.slice(0, 120));
  const list = await req('/api/backups', { auth: c });
  ok(list.data.backups.some((b) => b.name === made.data.name && b.size > 50 && b.day === made.data.name.slice(13, 23)), 'the copy is listed');
  const file = await req('/api/backups/' + made.data.name, { auth: c });
  ok(file.status === 200 && file.data.app === 'Notes' && /attachment/.test(file.headers.get('content-disposition')), 'and downloads as a Notes backup');
  for (const bad of ['notes-backup-2026-11-10.json.x', 'x.json', '..%2Fx']) ok((await req('/api/backups/' + bad, { auth: c })).status === 404, 'other names are not found: ' + bad);
  ok(refused((await req('/api/backups')).status), 'signed out: no list');
  ok((await req('/api/backups', { method: 'POST', headers: { ...c, 'content-type': 'application/json' }, body: {} })).status === 403, 'saving a copy needs the app header (CSRF)');
}

// The AI connection (/mcp). LOCAL ONLY: it signs tokens for the AI connection's own Access audience with the dev key.
if (phase === 'mcp') {
  const k = JSON.parse(readFileSync(DEV_KEY_FILE, 'utf8'));
  const tok = (claims) => signToken(k.privateJwk, k.kid, claims);
  const ai = { 'cf-access-jwt-assertion': await tok({ aud: [DEV.mcpAud] }) };
  const c = await authHeaders();
  let n = 0;
  const rpc = async (method, params, auth = ai, headers = {}) => {
    const res = await fetch(BASE + '/mcp', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...auth, ...headers }, body: JSON.stringify({ jsonrpc: '2.0', id: ++n, method, params }) });
    const text = await res.text(); let data = null; try { data = JSON.parse(text); } catch {}
    return { status: res.status, headers: res.headers, text, data };
  };
  const tool = async (name, args) => { const r = await rpc('tools/call', { name, arguments: args }); const res = r.data && r.data.result; let v = null; try { v = JSON.parse(res.content[0].text); } catch {} return { ...r, isError: res && res.isError, msg: res && res.content[0].text, v }; };
  const setAi = (on, more = {}) => req('/api/settings', { method: 'PUT', auth: c, body: { ai_connect: on, ai_write: false, ai_scope: 'marked', ...more } });

  // who gets in: only a token for the AI connection's own audience, for an allowed person
  ok((await rpc('ping', {}, {})).status === 401, 'no token -> 401');
  ok((await rpc('ping', {}, c)).status === 401, "the app's own sign-in can't call /mcp (wrong audience)");
  ok((await rpc('ping', {}, { 'cf-access-jwt-assertion': await tok({ aud: [DEV.mcpAud], email: 'someone@else.example' }) })).status === 401, 'another email -> 401');
  ok((await rpc('ping', {}, { 'cf-access-jwt-assertion': await tok({ aud: [DEV.mcpAud], email: undefined, common_name: DEV.service }) })).status === 401, 'a service token -> 401 (people only)');
  for (const [m, p] of [['GET', '/api/state'], ['GET', '/api/export'], ['GET', '/']]) ok((await req(p, { method: m, auth: ai })).status === 401, `the AI's token can't open ${p}`);
  ok((await req('/api/notes', { method: 'POST', auth: ai, body: { text: 'TEST nope' } })).status === 401, "the AI's token can't write through /api");
  ok((await rpc('ping', {}, ai, { origin: 'https://evil.example' })).status === 403, 'a web page on another origin is blocked');
  ok((await fetch(BASE + '/mcp', { headers: ai })).status === 405, 'GET -> 405');

  const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  ok(init.status === 200 && init.data.result.protocolVersion === '2025-06-18' && init.data.result.serverInfo.name === 'notes', 'initialize', init.text.slice(0, 200));
  ok(init.headers.get('cache-control') === 'no-store' && init.headers.get('x-frame-options') === 'DENY', 'no-store and the security headers');
  const list = await rpc('tools/list');
  ok(list.data.result.tools.length === 6 && list.data.result.tools.some((t) => t.name === 'add_entry') && list.data.result.tools.some((t) => t.name === 'list_entries'), 'tools/list');

  // the owner's switch is off by default
  await setAi(false);
  const st0 = (await req('/api/state', { auth: c })).data;
  ok(st0.features.mcp === true && st0.settings.ai_connect === false && st0.settings.ai_write === false && st0.settings.ai_scope === 'marked', 'state: the connection exists, is off, and would read only what is marked');
  const offRead = await tool('get_overview', {}), offAdd = await tool('add_entry', { text: 'TEST must not be saved' });
  ok(offRead.isError && /turned off/.test(offRead.msg) && offAdd.isError, 'off: tools answer "turned off"');
  ok(!(await req('/api/state', { auth: c })).data.notes.some((x) => x.text === 'TEST must not be saved'), 'off: nothing was saved');

  // on: reads leave out everything private; add_entry saves
  ok((await setAi(true)).data.ai_connect === true, 'switch on');
  const mk = async (text, o = {}) => (await req('/api/notes', { method: 'POST', auth: c, body: { text, ...o } })).data.id;
  // on, but nothing marked and adding not allowed: it reads nothing and can't write
  const m0 = await mk('TEST mcp unmarked quokka', { mood: 2 });
  const blind = [await tool('get_overview', {}), await tool('list_entries', {}), await tool('search', { query: 'quokka' }), await tool('list_sessions', {}), await tool('get_mood', {})];
  ok(blind.every((r) => r.isError === false) && !blind.some((r) => /quokka/.test(r.text)) && blind[1].v.entries.length === 0 && blind[4].v.count === 0, '"only what I mark": an unmarked entry is not there');
  await req('/api/notes/' + m0, { method: 'PUT', auth: c, body: { ai: true } });
  ok((await tool('list_entries', {})).v.entries.map((x) => x.id).join() === String(m0) && (await tool('get_mood', {})).v.count === 1, 'marking an entry lets it be read, with its mood');
  await req('/api/notes/' + m0, { method: 'PUT', auth: c, body: { private: true } });
  ok((await tool('list_entries', {})).v.entries.length === 0, 'a marked entry that is made private is gone again');
  const noWrite = await tool('add_entry', { text: 'TEST must not be saved either' });
  ok(noWrite.isError && /Adding entries is turned off/.test(noWrite.msg) && !(await req('/api/state', { auth: c })).data.notes.some((x) => /must not be saved either/.test(x.text)), 'adding entries needs its own switch');
  await req('/api/notes/' + m0, { method: 'DELETE', auth: c, body: { discard: true } });
  await setAi(true, { ai_write: true, ai_scope: 'all' }); // the rest: everything not private
  const pub = await mk('TEST mcp visible zebra', { starred: true, mood: 5, tags: ['friends'] }), priv = await mk('TEST mcp HIDDEN zebra', { private: true, mood: 1, tags: ['money'] });
  const sid = (await req('/api/sessions', { method: 'POST', auth: c, body: { date: '2026-01-06' } })).data.id;
  await req('/api/sessions/' + sid, { method: 'PUT', auth: c, body: { discussed: 'TEST mcp HIDDEN discussed zebra', discussed_private: true } });
  await req(`/api/sessions/${sid}/items`, { method: 'POST', auth: c, body: { kind: 'homework', text: 'TEST mcp homework zebra' } });
  await req(`/api/sessions/${sid}/items`, { method: 'POST', auth: c, body: { kind: 'takeaway', text: 'TEST mcp HIDDEN takeaway zebra', private: true } });
  const mood = (await req('/api/moods', { method: 'POST', auth: c, body: { score: 2, note: 'TEST mcp HIDDEN mood zebra', private: true } })).data.id;
  await req('/api/settings', { method: 'PUT', auth: c, body: { therapist: 'TEST Dr Hiddenname' } });
  const all = [await tool('get_overview', {}), await tool('list_entries', { limit: 200 }), await tool('search', { query: 'zebra', limit: 50 }), await tool('list_sessions', { limit: 50 }), await tool('get_mood', {})];
  ok(all.every((r) => r.status === 200 && r.isError === false && r.v), 'on: every read tool answers');
  ok(!all.some((r) => /HIDDEN|Hiddenname/.test(r.text)), 'nothing private, and no therapist name, in any answer');
  ok(all[0].v.bring_to_session.some((x) => x.id === pub) && all[1].v.entries.some((x) => x.id === pub && x.bring_to_session && x.mood === 5 && x.tags.join() === 'friends') && all[0].v.latest_entries.some((x) => x.id === pub), 'the non-private entry is there, with its mood and tags');
  ok(all[4].v.moods.some((x) => x.score === 5 && x.tags.join() === 'friends') && !all[4].v.moods.some((x) => x.score === 1) && !all[4].v.by_tag.some((t) => t.tag === 'money'), "get_mood has the entry's mood, and not the private entry's", JSON.stringify(all[4].v.moods));
  ok((await tool('list_entries', { tag: 'friends' })).v.entries.length === 1 && (await tool('list_entries', { tag: 'money' })).v.entries.length === 0, 'list_entries by tag');
  ok(all[2].v.results.map((x) => x.type).sort().join() === 'entry,homework', 'search finds only the non-private matches', JSON.stringify(all[2].v));
  const ses = all[3].v.sessions.find((x) => x.id === sid);
  ok(ses && ses.discussed === '' && ses.homework.length === 1 && ses.takeaways.length === 0, 'session: private text and items left out');
  const add = await tool('add_entry', { text: '  TEST mcp written by the assistant  ', bring_to_session: true, mood: 3 });
  const saved = (await req('/api/state', { auth: c })).data.notes.find((x) => x.id === (add.v && add.v.id));
  ok(add.isError === false && saved && saved.text === 'TEST mcp written by the assistant' && saved.starred === 1 && saved.private === 0 && saved.mood === 3, 'add_entry saves a flagged, non-private entry with its mood', add.msg);
  ok((await tool('add_entry', { text: '' })).isError && (await tool('add_entry', { text: 'TEST', mood: 7 })).isError && (await tool('list_entries', { from: 'yesterday' })).isError, 'bad input is a tool error, not a crash');
  ok((await rpc('tools/call', { name: 'delete_note', arguments: { id: pub } })).data.error.code === -32602, 'there is no tool to delete or edit');

  // an entry the assistant adds is one it may read back under "only what I mark"; a marked session shows, an unmarked one doesn't
  await setAi(true, { ai_write: true });
  ok((await tool('list_entries', {})).v.entries.map((x) => x.id).join() === String(add.v.id), 'under "only what I mark" it still reads the entry it added');
  ok((await tool('list_sessions', {})).v.sessions.length === 0, 'an unmarked session is not there');
  await req('/api/sessions/' + sid, { method: 'PUT', auth: c, body: { ai: true } });
  const marked = (await tool('list_sessions', {})).v.sessions;
  ok(marked.length === 1 && marked[0].discussed === '' && marked[0].homework.length === 1, 'a marked session is, still without its private parts');
  // what it did is logged by tool name and time only
  const log = (await req('/api/ai-log', { auth: c })).data.log;
  ok(log.length >= 10 && log[0].tool === 'list_sessions' && log.every((x) => typeof x.at === 'number' && Object.keys(x).sort().join() === 'at,ok,tool') && log.some((x) => x.tool === 'add_entry' && x.ok === 0) && !/zebra|TEST/.test(JSON.stringify(log)), 'the activity log has tool, time and ok, and no content', JSON.stringify(log.slice(0, 3)));
  ok(typeof (await req('/api/state', { auth: c })).data.ai.lastUsed === 'number', 'state says when it was last used');
  ok((await req('/api/settings', { method: 'PUT', auth: c, body: { ai_scope: 'everything' } })).status === 400, 'an unknown scope is rejected');
  ok((await req('/api/ai-log', { auth: ai })).status === 401, "the AI's token can't read the log");

  // clean up, and leave the switch off
  for (const id of [pub, priv, add.v && add.v.id].filter(Boolean)) await req('/api/notes/' + id, { method: 'DELETE', auth: c, body: { discard: true } });
  await req('/api/moods/' + mood, { method: 'DELETE', auth: c });
  await req('/api/sessions/' + sid, { method: 'DELETE', auth: c });
  await req('/api/settings', { method: 'PUT', auth: c, body: { therapist: '' } });
  await setAi(false);
}

// Recently deleted, passages, tags of your own, a month at a time, search, export. LOCAL ONLY.
if (phase === 'journal') {
  const c = await authHeaders();
  const state = async () => (await req('/api/state', { auth: c })).data;
  const today = (await state()).today;
  const dayOfMs = (ms) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));
  const mk = async (text, o = {}) => (await req('/api/notes', { method: 'POST', auth: c, body: { text, ...o } })).data.id;
  const put = (id, body) => req('/api/notes/' + id, { method: 'PUT', auth: c, body });
  await req('/api/trash', { method: 'DELETE', auth: c });

  // a passage for the session
  const text = 'TEST A long day. The part about the holidays is what I want to raise. The rest is just noise.';
  const a = await mk(text, { mood: 2, tags: ['family', 'holidays'] });
  const p1 = await put(a, { passage: '  The part about the holidays is what I want to raise.  ' });
  const row = async (id) => (await state()).notes.find((n) => n.id === id);
  ok(p1.status === 200 && p1.data.note.starred === 1 && (await row(a)).passage === 'The part about the holidays is what I want to raise.', 'picking a passage flags the entry and keeps the passage');
  const prep = (await req('/api/prep', { auth: c })).data;
  ok(prep.starred.some((n) => n.id === a && n.text === 'The part about the holidays is what I want to raise.') && !JSON.stringify(prep).includes('just noise'), 'the prep sheet shows the passage, not the whole entry');
  ok((await put(a, { passage: 5 })).status === 400, 'a passage must be text');
  await put(a, { ai: true });
  ok((await row(a)).ai === 1, 'an entry can be marked for the AI');

  // recently deleted: everything about the entry comes back
  const del = await req('/api/notes/' + a, { method: 'DELETE', auth: c });
  ok(del.data.trashed === true && !(await row(a)), 'a deleted entry leaves the journal');
  const trash = (await req('/api/trash', { auth: c })).data;
  const t = trash.items.find((x) => x.text === text);
  ok(trash.days === 30 && t && t.days_left === 30 && dayOfMs(t.created_at) === today, 'and is listed under Recently deleted with 30 days left', JSON.stringify(trash.items));
  const back = await req(`/api/trash/${t.id}/restore`, { method: 'POST', auth: c });
  const r = await row(back.data.id);
  ok(back.status === 200 && back.data.id === a && r && r.text === text && r.mood === 2 && r.tags.join() === 'family,holidays' && r.passage && r.starred === 1 && r.ai === 1, 'putting it back restores its id, text, mood, tags, passage, flag and AI mark', JSON.stringify(r));
  ok(!(await req('/api/trash', { auth: c })).data.items.length && (await req(`/api/trash/${t.id}/restore`, { method: 'POST', auth: c })).status === 404, 'it is no longer in Recently deleted, and cannot be put back twice');
  // un-flagging clears the passage
  await put(a, { starred: false });
  ok((await row(a)).passage === null && (await row(a)).starred === 0, 'un-flagging an entry clears its passage');
  // its id taken by a newer entry: it comes back under a new id
  await req('/api/notes/' + a, { method: 'DELETE', auth: c });
  const b = await mk('TEST took the id');
  const t2 = (await req('/api/trash', { auth: c })).data.items[0];
  const back2 = await req(`/api/trash/${t2.id}/restore`, { method: 'POST', auth: c });
  ok(b === a ? back2.data.id !== a : back2.data.id === a, 'if its id has been reused it is put back under a new one', JSON.stringify([a, b, back2.data]));
  ok((await state()).notes.filter((n) => n.text === text).length === 1 && (await row(b)).text === 'TEST took the id', 'and nothing is overwritten');
  // the writing box throwing away a draft, and deleting for good
  const d1 = await mk('TEST discarded draft');
  ok((await req('/api/notes/' + d1, { method: 'DELETE', auth: c, body: { discard: true } })).data.trashed === false && !(await req('/api/trash', { auth: c })).data.items.length, 'a discarded draft does not go to Recently deleted');
  await req('/api/notes/' + b, { method: 'DELETE', auth: c });
  const t3 = (await req('/api/trash', { auth: c })).data.items[0];
  ok((await req('/api/trash/' + t3.id, { method: 'DELETE', auth: c })).status === 200 && !(await req('/api/trash', { auth: c })).data.items.length, 'an entry can be deleted for good');
  await req('/api/notes/' + back2.data.id, { method: 'DELETE', auth: c });
  ok((await req('/api/trash', { method: 'DELETE', auth: c })).data.removed === 1, 'Recently deleted can be emptied');
  ok(refused((await req('/api/trash')).status) && (await req('/api/trash', { method: 'DELETE', headers: { ...c, 'content-type': 'application/json' }, body: {} })).status === 403, 'signed out, or without the app header: no');
  ok(!JSON.stringify((await req('/api/export', { auth: c })).data).includes('trash'), 'deleted entries are not in the export');

  // tags of your own
  const tg = await req('/api/settings', { method: 'PUT', auth: c, body: { tags: ['Dog Walks', 'sleep', 'mom', 'dog walks'] } });
  ok(tg.status === 200 && tg.data.tags.join() === 'dog walks,mom' && (await state()).settings.tags.join() === 'dog walks,mom', 'your own tags are saved tidy, without the built-in ones', JSON.stringify(tg.data));
  ok((await req('/api/settings', { method: 'PUT', auth: c, body: { tags: ['ok', '<script>'] } })).status === 400 && (await req('/api/settings', { method: 'PUT', auth: c, body: { tags: Array.from({ length: 41 }, (_, i) => 'tag ' + i) } })).status === 400 && (await req('/api/settings', { method: 'PUT', auth: c, body: { tags: 'mom' } })).status === 400, 'a bad tag, too many tags, or not a list is rejected');
  const tagMsg = async (tags) => (await req('/api/settings', { method: 'PUT', auth: c, body: { tags } })).data.error;
  ok(await tagMsg(['ok', '<script>']) === 'Use letters, numbers, spaces or hyphens, up to 24.' && await tagMsg(['a_b']) === 'Use letters, numbers, spaces or hyphens, up to 24.' && await tagMsg(['']) === 'Enter a tag name.' && await tagMsg(Array.from({ length: 41 }, (_, i) => 'tag ' + i)) === 'You can have up to 40 tags of your own.', 'refused tags say what to fix');
  ok((await state()).settings.tags.join() === 'dog walks,mom', 'and nothing changed');
  await req('/api/settings', { method: 'PUT', auth: c, body: { tags: [] } });

  // older months: not sent with the app, fetched by month, found by search, exported as text
  const d = new Date(Date.parse(today + 'T12:00:00Z')); d.setUTCDate(15); d.setUTCMonth(d.getUTCMonth() - 5);
  const oldDay = d.toISOString().slice(0, 10), oldMonth = oldDay.slice(0, 7);
  const o1 = await mk('TEST old pangolin entry, 100% of it', { day: oldDay, mood: 5, tags: ['mom'] });
  const o2 = await mk('TEST old flagged pangolin', { day: oldDay, starred: true });
  const n1 = await mk('TEST recent pangolin');
  const st = await state();
  ok(!st.notes.some((n) => n.id === o1) && st.notes.some((n) => n.id === n1) && st.days[oldDay] === 2 && st.days[today] >= 1 && st.notesFrom < today, 'the app is sent recent entries only, plus a count of entries for every day written', JSON.stringify([st.notesFrom, st.days]));
  ok(st.notes.some((n) => n.id === o2), 'an older entry flagged for a session is still sent');
  ok(st.insights.writing.entries >= 3, 'insights still count everything');
  const mo = await req('/api/notes?month=' + oldMonth, { auth: c });
  ok(mo.status === 200 && mo.data.notes.map((n) => n.id).join() === [o1, o2].join() && mo.data.notes[0].mood === 5 && mo.data.notes[0].tags.join() === 'mom', 'a month is fetched whole, with moods and tags', JSON.stringify(mo.data));
  ok((await req('/api/notes?month=2026-13', { auth: c })).status === 400 && (await req('/api/notes?month=', { auth: c })).status === 400 && refused((await req('/api/notes?month=' + oldMonth)).status), 'a bad month is rejected; signed out gets nothing');
  const find = async (q) => (await req('/api/search', { method: 'POST', auth: c, body: { q } })).data.notes.map((n) => n.id);
  ok((await find('PANGOLIN old')).join() === [o2, o1].join() && (await find('pangolin')).length === 3 && (await find('pangolin zebra')).length === 0, 'search finds entries of any age; every word must match; newest first');
  ok((await find('100% of')).join() === String(o1) && (await find('%')).join() === String(o1) && (await find('_')).length === 0 && (await find('   ')).length === 0, 'search treats % and _ as plain characters');
  ok(refused((await req('/api/search', { method: 'POST', body: { q: 'pangolin' } })).status), 'signed out: no search');
  const md = await req(`/api/journal/${oldMonth}.md`, { auth: c });
  ok(md.status === 200 && /^# Journal: /.test(md.text) && md.text.includes('TEST old pangolin entry') && /mood 5 of 5 \(Great\) · mom/.test(md.text) && !md.text.includes('recent pangolin') && /attachment; filename="journal-\d{4}-\d{2}\.md"/.test(md.headers.get('content-disposition')) && md.headers.get('cache-control') === 'no-store', 'a month downloads as a text file', md.text.slice(0, 200));
  ok((await req('/api/journal/2026-13.md', { auth: c })).status === 404 && refused((await req(`/api/journal/${oldMonth}.md`)).status), 'a bad month is not found; signed out gets nothing');

  // backups: every day now, the newest 30 kept
  ok((await req('/api/backups', { auth: c })).data.kept === 30, 'the newest 30 daily copies are kept');
  // restore carries the passage, the AI mark and your own tags, never the AI switches
  await req('/api/settings', { method: 'PUT', auth: c, body: { ai_connect: false, ai_write: false, ai_scope: 'marked' } });
  const imp = await req('/api/import', { method: 'POST', auth: c, body: { app: 'Notes', settings: { tags: '["restored tag"]', ai_connect: '1', ai_scope: 'all', ai_write: '1' },
    notes: [{ id: 900101, text: 'TEST restored with a passage here', starred: 1, private: 0, created_at: Date.now(), updated_at: Date.now(), passage: 'a passage', ai: 1, mood: 3, tags: ['restored tag'] }],
    sessions: [{ id: 900102, date: today, discussed: 'TEST restored', created_at: 1, updated_at: 1, ai: 1 }] } });
  const st2 = await state(), rn = st2.notes.find((n) => n.id === 900101);
  ok(imp.status === 200 && rn && rn.passage === 'a passage' && rn.ai === 1 && rn.tags.join() === 'restored tag' && st2.sessions.find((x) => x.id === 900102).ai === 1, 'restore brings back the passage, the tags and the AI marks', JSON.stringify(rn));
  ok(st2.settings.ai_connect === false && st2.settings.ai_scope === 'marked' && st2.settings.ai_write === false, 'restore never turns the AI connection on or widens it');

  for (const id of [o1, o2, n1, 900101]) await req('/api/notes/' + id, { method: 'DELETE', auth: c, body: { discard: true } });
  await req('/api/sessions/900102', { method: 'DELETE', auth: c });
  await req('/api/settings', { method: 'PUT', auth: c, body: { tags: [] } });
  const end = await state();
  ok(!end.notes.some((n) => /^TEST/.test(n.text)) && !Object.keys(end.days).includes(oldDay) && !(await req('/api/trash', { auth: c })).data.items.length, 'TEST data removed');
}

console.log(results.join('\n'));
console.log(`\n${phase}: ${pass} passed, ${fail} failed (${t0.toISOString()} -> ${new Date().toISOString()})`);
process.exit(fail ? 1 : 0);
