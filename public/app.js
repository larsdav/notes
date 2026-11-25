'use strict';
// Notes client. All data comes from /api (same origin). Sign-in is Cloudflare Access, in front of the whole app; its
// cookie is Cloudflare's, not this app's. Nothing is stored on the device except the light/dark theme choice and, only if the owner turns it on in Settings, the entry being written.
const TZ = 'America/Chicago';
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const LOCK_SVG = '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/></svg>';
const AI_POLICY = 'https://developers.cloudflare.com/workers-ai/platform/data-usage/';
let S = null;                 // last /api/state
let tab = 'today';
let openSessionId = null;     // session detail being viewed
let editingNote = null;       // entry id being edited inline
let journalMonth = null;      // 'YYYY-MM' shown in Journal (null = this month)
let journalDay = null;        // one day picked in the calendar (null = the whole month)
let signedInAs = null;          // email from Cloudflare Access
const exclusions = new Map(); // session id -> Set of keys left out of the next AI draft ('d', 'i:<id>', 'n:<id>')
const tones = new Map();      // session id -> tone
const drafts = new Map();     // unsent text in prompt boxes, kept across re-renders (memory only)
let insightRange = 30;        // days shown in the mood chart (0 = all)
const MOOD = ['', 'Rough', 'Low', 'Okay', 'Good', 'Great'];
const MOOD_TAGS = ['sleep', 'work', 'family', 'relationship', 'health', 'money', 'friends', 'exercise']; // same list as src/logic.js
// the tags on offer: the built-in ones, the owner's own (Settings), and any others already on the entry in hand
const allTags = (extra = []) => [...new Set([...MOOD_TAGS, ...((S && S.settings.tags) || []), ...extra])];
// FORM RULES START
// The rules and messages for every "type something and press a button" group. A copy of checkField in src/logic.js
// (the Worker uses that one); test/logic.test.mjs runs both on the same cases and fails if they differ.
function checkField(kind, value, ctx = {}) {
  const LIM = { note: 20000, item: 1000, therapist: 80 }, TAG_LEN = 24, CUSTOM_TAGS_MAX = 40;
  const withCommas = (n) => String(n).replace(/\B(?=(\d{3})+$)/g, ',');
  const tooLong = (max, unit = 'characters') => `Use ${withCommas(max)} ${unit} or fewer.`;
  const validDay = (d) => {
    if (typeof d !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(d)) return false;
    const t = Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10));
    return new Date(t).toISOString().slice(0, 10) === d && d >= '2000-01-01' && d <= '2100-12-31';
  };
  const cleanTag = (t) => { const x = t.toLowerCase().replace(/\s+/g, ' ').trim(); return x.length <= TAG_LEN && /^[\p{L}\p{N}][\p{L}\p{N} -]*$/u.test(x) ? x : null; };
  const v = typeof value === 'string' ? value : '';
  switch (kind) {
    case 'entryText': return !v.trim() ? 'Write something to save.' : v.length > LIM.note ? tooLong(LIM.note) : null;
    case 'entryDay': return !v ? null : !validDay(v) || (ctx.today && v > ctx.today) ? 'Pick today or an earlier day.' : null;
    case 'sessionDate': return validDay(v) ? null : 'Pick a date for the session.';
    case 'answer': return !v.trim() ? 'Write an answer first.' : v.length > ctx.max ? tooLong(ctx.max) : null;
    case 'itemText': return !v.trim() ? (ctx.item === 'takeaway' ? 'Write a takeaway to add.' : ctx.item === 'homework' ? 'Write the homework or goal to add.' : 'Write something first.') : v.length > LIM.item ? tooLong(LIM.item) : null;
    case 'therapist': return v.length > LIM.therapist ? tooLong(LIM.therapist, 'letters') : null;
    case 'tag': {
      const t = v.toLowerCase().replace(/\s+/g, ' ').trim();
      if (!t) return 'Enter a tag name.';
      if (cleanTag(t) == null) return 'Use letters, numbers, spaces or hyphens, up to 24.';
      if ((ctx.existing || []).includes(t)) return 'You already have that tag.';
      return (ctx.ownCount || 0) >= CUSTOM_TAGS_MAX ? `You can have up to ${CUSTOM_TAGS_MAX} tags of your own.` : null;
    }
    default: return null;
  }
}
// FORM RULES END

// Where a problem shows. A field's message sits right under it (role=alert, so it is read out) and the field is marked
// invalid and points at it; both go on the next edit. What the server refused goes in one line next to the button.
function clearFieldError(input) {
  const m = input.id && document.getElementById(input.id + '-err'); if (m) m.remove();
  input.removeAttribute('aria-invalid'); input.removeAttribute('aria-describedby'); input.classList.remove('invalid');
}
function setFieldError(input, msg) {
  clearFieldError(input);
  const m = document.createElement('p'); m.className = 'field-err'; m.id = input.id + '-err'; m.setAttribute('role', 'alert'); m.textContent = msg;
  (input.closest('.add-row') || input.closest('label.field') || input).after(m);
  input.setAttribute('aria-invalid', 'true'); input.setAttribute('aria-describedby', m.id); input.classList.add('invalid');
  const gone = () => clearFieldError(input);
  input.addEventListener('input', gone, { once: true }); input.addEventListener('change', gone, { once: true });
}
function clearFormError(group) { $$('.form-err', group).forEach((m) => m.remove()); }
function clearErrors(group) { clearFormError(group); $$('[aria-invalid]', group).forEach(clearFieldError); }
function setFormError(group, after, msg) {
  clearFormError(group);
  const m = document.createElement('p'); m.className = 'form-err'; m.setAttribute('role', 'alert'); m.textContent = msg;
  after.after(m);
  const gone = () => { m.remove(); group.removeEventListener('input', gone); group.removeEventListener('change', gone); };
  group.addEventListener('input', gone); group.addEventListener('change', gone);
}
// The checks of one group, in page order: [input, message-or-null]. Shows each problem and moves to the first; true if all are fine.
function showProblems(group, checks) {
  clearErrors(group);
  const bad = checks.filter(([, msg]) => msg);
  bad.forEach(([el, msg]) => { setFieldError(el, msg); const more = el.closest('details'); if (more) more.open = true; }); // a folded section with a problem opens
  if (!bad.length) return true;
  const first = bad[0][0];
  first.focus(); first.scrollIntoView({ block: 'center' });
  return false;
}
// A refusal from the server (or no network): its own words, next to the button. Signed out has its own screen.
const refused = (e, group, after) => { if (e.message !== 'signed out') setFormError(group, after, e.message); };
const monthCache = new Map();  // 'YYYY-MM' -> entries of an older month, fetched when it is opened; emptied on every load
const topicText = (n) => (n.passage && n.passage.trim()) || n.text; // what a flagged entry brings to the session
const aiMarks = () => !!(S && S.features && S.features.mcp && S.settings.ai_connect && S.settings.ai_scope === 'marked'); // "AI may read this" is on offer
const cap = (s) => s[0].toUpperCase() + s.slice(1);
const UNSAVED = 'You were signed out. Sign in again and what you were typing will be saved.';
const PROMPTS = {
  before: [['weigh', "What's weighing on me this week?"], ['want', 'What do I want from this session?'], ['avoid', "Anything I've been putting off bringing up?"]],
  after: [['stuck', 'What stuck with me?'], ['try', 'What will I try before next time?'], ['remember', 'Anything else I want to remember?']],
};

// ---------- API ----------
async function api(path, { method = 'GET', body } = {}) {
  // redirect: 'manual' — when the Access sign-in has run out, Access answers with a redirect to its sign-in page
  const opt = { method, credentials: 'same-origin', headers: {}, redirect: 'manual' };
  if (method !== 'GET') { opt.headers['x-notes'] = '1'; opt.headers['content-type'] = 'application/json'; opt.body = JSON.stringify(body || {}); }
  let res;
  try { res = await fetch(path, opt); } catch { throw new Error("Couldn't reach the server. Check your connection."); }
  if (res.type === 'opaqueredirect' || res.status === 401) { showLogin(S ? 'Your sign-in ran out. Please sign in again.' : '', true); throw new Error('signed out'); }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || 'Something went wrong.'), { status: res.status, data });
  return data;
}

// ---------- time (America/Chicago) ----------
const stampFmt = new Intl.DateTimeFormat('en-US', { timeZone: TZ, weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const hourFmt = new Intl.DateTimeFormat('en-US', { timeZone: TZ, hour: 'numeric', hourCycle: 'h23' });
const longDayFmt = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'long', month: 'long', day: 'numeric' });
const shortDayFmt = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric' });
const dayDate = (d) => new Date(Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10), 12));
const dayDiff = (a, b) => Math.round((dayDate(a) - dayDate(b)) / 864e5);
const addDay = (d, k) => new Date(dayDate(d).getTime() + k * 864e5).toISOString().slice(0, 10);
const mdFmt = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric' });
const fmtMD = (d) => mdFmt.format(dayDate(d));
const dayKeyFmt = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' });
const dayOf = (ms) => dayKeyFmt.format(new Date(ms)); // Chicago day 'YYYY-MM-DD'
const timeFmt = new Intl.DateTimeFormat('en-US', { timeZone: TZ, hour: 'numeric', minute: '2-digit' });
const monthFmt = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'long', year: 'numeric' });
const fmtStamp = (ms) => stampFmt.format(new Date(ms)).replace(/, (\d+:\d\d)/, ' · $1');
function fmtDay(d, long) {
  const n = dayDiff(d, S.today);
  const base = (long ? longDayFmt : shortDayFmt).format(dayDate(d));
  const yr = d.slice(0, 4) !== S.today.slice(0, 4) ? `, ${d.slice(0, 4)}` : '';
  return n === 0 ? `Today, ${base.split(', ').slice(1).join(', ')}` : n === 1 ? `Tomorrow, ${base.split(', ').slice(1).join(', ')}` : n === -1 ? `Yesterday, ${base.split(', ').slice(1).join(', ')}` : base + yr;
}

// ---------- autosave ----------
const savers = new Set(), inflight = new Set(); // waiting to save / saving now
function autosaver(fn, statusEl, delay = 900) {
  let t = null, pending = null, chain = Promise.resolve();
  const status = (s) => { const el = typeof statusEl === 'function' ? statusEl() : statusEl; if (el) el.textContent = s; };
  const run = () => {
    clearTimeout(t); t = null;
    const v = pending; pending = null; savers.delete(api_);
    if (v === null) return chain;
    status('Saving…');
    chain = chain.then(() => fn(v)).then((r) => { if (pending === null) status(typeof r === 'string' ? r : 'Saved'); }).catch((e) => {
      // signed out: keep the text queued; it is saved by the load() that follows signing back in
      if (e.message === 'signed out') { if (pending === null) { pending = v; savers.add(api_); } $('#loginMsg').textContent = UNSAVED; return; }
      status('Not saved'); if (!api_.quiet) toast(e.message); // quiet: a button press shows the refusal next to the form instead
    });
    const c = chain; inflight.add(c); c.finally(() => inflight.delete(c));
    return chain;
  };
  const api_ = { push(v) { pending = v; status('…'); clearTimeout(t); t = setTimeout(run, delay); savers.add(api_); }, flush: run };
  return api_;
}
// Waits for pending and in-flight saves, so a re-render never shows (and then re-saves) text older than what was typed.
const flushAll = () => Promise.all([...[...savers].map((s) => s.flush()), ...inflight]);

// ---------- signed out ----------
// keep: signed out by Access, or saves still waiting. Unsaved text, the composer and where you were stay in memory
// (never on the device) and are saved after you sign back in. Signing out with everything saved clears all of it.
function wipe(keep) {
  S = null;
  for (const id of ['journal', 'sessions', 'insights', 'settings']) $('#tab-' + id).innerHTML = '';
  $('#todayHead').innerHTML = ''; $('#todayBelow').innerHTML = '';
  closePrep(); closeSearch();
  for (const d of doomed.values()) clearTimeout(d.timer);
  doomed.clear(); // not deleted on the server yet, so they come back
  if (keep) return;
  openSessionId = null; editingNote = null; journalMonth = null; journalDay = null; exclusions.clear(); drafts.clear();
  resetComposer();
}
function showLogin(msg, keep) {
  wipe(keep || savers.size > 0);
  $('#app').hidden = true;
  document.body.className = 'out';
  $('#login').hidden = false;
  $('#loginMsg').textContent = savers.size ? UNSAVED : msg || "You're signed out.";
  $('#loginErr').textContent = '';
}
// Sign in: if Access is already signed in again (another tab, or the connection is back), just carry on. Otherwise go
// to the Access sign-in page: in this tab when nothing is waiting to save, else in a new tab so the unsaved text in
// this one survives; coming back to this tab then saves it.
$('#signInBtn').addEventListener('click', async () => {
  $('#loginErr').textContent = ''; $('#signInBtn').disabled = true;
  try { await load(); return; } catch (e) { if (e.message !== 'signed out') { $('#loginErr').textContent = e.message; return; } }
  finally { $('#signInBtn').disabled = false; }
  if (!savers.size) { location.reload(); return; }
  window.open('./', '_blank', 'noopener'); // this app's own page, at its address or inside Home
  $('#loginErr').textContent = 'Sign in on the new tab, then come back here.';
});
async function signOut() {
  await flushAll().catch(() => {});
  await commitDeletes();
  wipe(false);
  location.href = '/cdn-cgi/access/logout'; // ends the Cloudflare Access sign-in on this browser
}
$('#lockBtn').addEventListener('click', () => signOut());
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') { flushAll().catch(() => {}); commitDeletes(); return; }
  const a = document.activeElement;
  if (S && !(a && (a.tagName === 'TEXTAREA' || a.tagName === 'INPUT'))) load().catch(() => {});
  else if (!S && !$('#login').hidden) load().catch(() => {}); // back from signing in on another tab
});

// ---------- load + render ----------
let loadSeq = 0;
let startTabDone = false;    // the tab named in the address opens once, on the first load
async function load() {
  await flushAll();
  const seq = ++loadSeq;
  const [st, me] = await Promise.all([api('api/state'), api('api/me')]);
  if (seq !== loadSeq) return; // a newer load started meanwhile (two quick taps); let that one draw
  signedInAs = me.email;
  S = st; monthCache.clear();
  hideDoomed();
  document.body.className = 'in';
  $('#login').hidden = true; $('#app').hidden = false;
  render();
  if (!startTabDone) { startTabDone = true; const t = tabFromHash(location.hash, TABS, 'today'); if (t !== 'today') go(t); }
  bringBackDraft();
}
function render() { renderToday(); renderJournal(); renderSessions(); renderInsights(); renderSettings(); }
const renderEntries = () => { renderToday(); renderJournal(); };
const sessionById = (id) => S.sessions.find((s) => s.id === id);
const openHomework = () => S.items.filter((i) => i.kind === 'homework' && !i.done);
const topics = () => S.notes.filter((n) => n.starred && !n.covered_at).sort((a, b) => a.created_at - b.created_at);
const plural = (n, one, many) => `${n} ${n === 1 ? one : many || one + 's'}`;

// TAB FROM HASH START
// A copy of tabFromHash in src/logic.js (test/logic.test.mjs runs both on the same cases): the tab named in the address.
const TABS = ['today', 'journal', 'sessions', 'insights', 'settings'];
function tabFromHash(hash, tabs, fallback) {
  const h = String(hash || '').replace(/^#/, '');
  return tabs.includes(h) ? h : fallback;
}
// TAB FROM HASH END
function go(t) {
  tab = t;
  // Keep the tab in the address so a refresh stays on it. Replace, not push: Back leaves the app instead of stepping through tabs.
  try { if (location.hash.slice(1) !== t) history.replaceState(null, '', `${location.pathname}${location.search}#${t}`); } catch {}
  $$('#tabs button').forEach((x) => x.classList.toggle('on', x.dataset.tab === t));
  $$('.tab').forEach((el) => { el.hidden = el.id !== 'tab-' + t; });
  scrollTo(0, 0);
}
$$('#tabs button').forEach((b) => b.addEventListener('click', async () => {
  await flushAll();
  if (b.dataset.tab === 'sessions' && tab === 'sessions') { openSessionId = null; renderSessions(); }
  if (b.dataset.tab === 'journal' && tab === 'journal') { journalMonth = null; journalDay = null; renderJournal(); }
  go(b.dataset.tab);
}));

function greeting() {
  const h = +hourFmt.format(new Date());
  return h < 5 ? 'Hello' : h < 12 ? 'Good morning' : h < 17 ? 'Good afternoon' : 'Good evening';
}
// ---------- Today: the page you write on ----------
function renderToday() {
  const next = S.nextSession, hw = openHomework().length, tp = topics().length;
  const soon = next && dayDiff(next.date, S.today) >= 0 && dayDiff(next.date, S.today) <= 1;
  const getReady = soon && !S.moods.some((m) => m.session_id === next.id && m.phase === 'before');
  const earlier = S.notes.filter((n) => dayOf(n.created_at) === S.today && n.id !== composeId).sort((a, b) => a.created_at - b.created_at);
  const line = [next ? `${getReady ? 'Session' : 'Next session'} ${fmtDay(next.date).replace(/^(Today|Tomorrow),.*/, (m, w) => w.toLowerCase())}` : '', tp ? plural(tp, 'topic') + ' to bring' : '', hw ? `${hw} homework open` : ''].filter(Boolean);
  $('#todayHead').innerHTML = `<div class="hello"><h2>${esc(longDayFmt.format(dayDate(S.today)))}</h2><p class="muted">${greeting()}, David</p></div>`;
  $('#composeDay').max = S.today;
  if ($$('#composeTags input').map((c) => c.dataset.ctag).join('|') !== allTags(composeTagList()).join('|')) drawComposeTags();
  $('#todayBelow').innerHTML = `
    ${line.length ? `<button class="quiet-line" id="sessLine"><span>${esc(line.join(' · '))}${getReady ? ' · <b>Get ready</b>' : ''}</span><span aria-hidden="true">›</span></button>` : ''}
    ${earlier.length ? `<div class="section-h"><h3>Earlier today</h3></div><div id="todayList">${earlier.map(entryCard).join('')}</div>` : ''}
    ${S.onThisDay.length ? `<div class="section-h"><h3>On this day</h3></div><div id="onThisDay">${S.onThisDay.map((g) => `<button class="card memory" data-day="${g.day}"><span class="meta">${esc(g.label)} · ${esc(fmtDay(g.day, true))}</span>${g.notes.map((n) => `<span class="txt">${esc(n.text.length > 320 ? n.text.slice(0, 318) + '…' : n.text)}</span>`).join('')}</button>`).join('')}</div>` : ''}`;
  if ($('#sessLine')) $('#sessLine').addEventListener('click', () => {
    if (getReady) { openSessionId = next.id; renderSessions(); go('sessions'); const c = $('#beforeCard'); if (c) c.scrollIntoView({ block: 'start' }); } else go('sessions');
  });
  $$('#todayList [data-note]').forEach(bindNote);
  $$('#onThisDay [data-day]').forEach((b) => b.addEventListener('click', () => openDay(b.dataset.day)));
}
// Entries older than the window the app is sent (S.notesFrom) are fetched a month at a time.
const monthHere = (month) => month + '-01' >= S.notesFrom;
async function ensureMonth(month) {
  if (monthHere(month) || monthCache.has(month)) return;
  try { monthCache.set(month, (await api('api/notes?month=' + month)).notes); }
  catch (e) { if (e.message !== 'signed out') toast(e.message); }
}
const findNote = (id) => S && (S.notes.find((x) => x.id === id) || [...monthCache.values()].flat().find((x) => x.id === id));
/** Opens the Journal on one day. */
async function openDay(day, noteId) {
  await ensureMonth(day.slice(0, 7));
  journalMonth = day.slice(0, 7); journalDay = day; renderJournal(); go('journal');
  const card = noteId != null && $(`#tab-journal [data-note="${noteId}"]`);
  if (card) { card.scrollIntoView({ block: 'center' }); card.classList.add('flash'); setTimeout(() => card.classList.remove('flash'), 1600); }
}
function moodButtons(sel, attr, compact) {
  return `<div class="moods${compact ? ' compact' : ''}" role="group" aria-label="Mood from 1 (rough) to 5 (great)">${[1, 2, 3, 4, 5].map((n) => `<button type="button" data-${attr}="${n}" class="${sel === n ? 'on' : ''}" aria-pressed="${sel === n}" aria-label="${n}, ${MOOD[n]}"><b>${n}</b><span>${MOOD[n]}</span></button>`).join('')}</div>`;
}
// Text typed into prompt boxes, and their "keep private" boxes, survive re-renders (kept in memory
// only, never on the device). A private box that reset after each add would let the next answer go in un-private.
function bindDrafts(root) {
  $$('[data-draft]', root).forEach((el) => {
    const prop = el.type === 'checkbox' ? 'checked' : 'value';
    if (drafts.has(el.dataset.draft)) el[prop] = drafts.get(el.dataset.draft);
    el.addEventListener(prop === 'checked' ? 'change' : 'input', () => drafts.set(el.dataset.draft, el[prop]));
  });
}
function hwLi(i, showFrom) {
  const s = sessionById(i.session_id);
  return `<li class="${i.done ? 'done' : ''}" data-item="${i.id}"><input type="checkbox" class="cb" data-act="done" ${i.done ? 'checked' : ''} aria-label="Done">
    <div class="body"><div class="txt">${esc(i.text)}</div>${showFrom && s ? `<div class="meta">From ${esc(fmtDay(s.date))}${i.private ? ' <span class="tag priv">private</span>' : ''}</div>` : ''}</div></li>`;
}
function bindHw(root) {
  $$('[data-item] [data-act=done]', root).forEach((cb) => cb.addEventListener('change', async () => {
    const id = +cb.closest('[data-item]').dataset.item;
    try { await api('api/items/' + id, { method: 'PUT', body: { done: cb.checked } }); toast(cb.checked ? 'Nice work. Marked done.' : 'Marked not done.'); await load(); } catch (e) { cb.checked = !cb.checked; toast(e.message); }
  }));
}

// ---------- entries ----------
const moodChip = (score) => `<span class="chip mood">${score} · ${MOOD[score]}</span>`;
const tagPills = (attr, on) => allTags(on).map((t) => `<label class="pill sm"><input type="checkbox" data-${attr}="${esc(t)}" ${on.includes(t) ? 'checked' : ''}> <span>${esc(cap(t))}</span></label>`).join('');
// The entry's text, with the passage picked for a session marked in it.
function entryText(n) {
  const at = n.passage ? n.text.indexOf(n.passage) : -1;
  return at < 0 ? esc(n.text) : `${esc(n.text.slice(0, at))}<mark class="passage" title="Bringing this part to the session">${esc(n.passage)}</mark>${esc(n.text.slice(at + n.passage.length))}`;
}
// Text selected inside one entry: tapping "Session" then flags just that passage. Remembered for a moment after the
// selection goes, because the tap itself clears it on a phone.
let lastSel = null;
document.addEventListener('selectionchange', () => {
  const sel = getSelection(), text = sel && !sel.isCollapsed ? sel.toString().trim() : '';
  if (!text) { if (lastSel && !lastSel.gone) lastSel.gone = Date.now(); return; }
  const box = (node) => { const el = node && (node.nodeType === 1 ? node : node.parentElement); return el && el.closest('[data-note] .txt'); };
  const a = box(sel.anchorNode), b = box(sel.focusNode);
  lastSel = a && a === b ? { id: +a.closest('[data-note]').dataset.note, text, gone: 0 } : null;
});
const pickedPassage = (n) => (lastSel && lastSel.id === n.id && (!lastSel.gone || Date.now() - lastSel.gone < 1500) && lastSel.text.length >= 3 && lastSel.text.length < n.text.trim().length && n.text.includes(lastSel.text) ? lastSel.text.slice(0, 2000) : null);
function entryCard(n) {
  const s = n.covered_session_id && sessionById(n.covered_session_id);
  const editing = editingNote === n.id;
  const chips = [n.mood != null ? moodChip(n.mood) : '', ...(n.tags || []).map((t) => `<span class="chip">${esc(cap(t))}</span>`),
    n.ai && !n.private && aiMarks() ? '<span class="tag ai">AI can read</span>' : '',
    n.starred ? `<span class="tag starred">★ ${n.covered_at ? 'discussed' + (s ? ' ' + esc(fmtMD(s.date)) : '') : 'for session'}</span>` : '', n.private ? '<span class="tag priv">private</span>' : ''].join('');
  return `<article class="note-card entry ${n.starred && !n.covered_at ? 'starred' : ''}" data-note="${n.id}">
    <div class="body">
      <div class="meta"><span class="when">${esc(timeFmt.format(new Date(n.created_at)))}${n.updated_at - n.created_at > 120e3 && dayOf(n.updated_at) === dayOf(n.created_at) ? ' · edited' : ''}</span>${chips}</div>
      ${editing ? `<textarea class="edit" rows="8" maxlength="20000" aria-label="Edit entry">${esc(n.text)}</textarea>
        <div class="edit-more">${moodButtons(n.mood, 'emood', true)}<div class="tags" role="group" aria-label="Tags">${tagPills('etag', n.tags || [])}</div>
          <label class="field m0"><span>Date</span><input type="date" data-eday value="${dayOf(n.created_at)}" max="${S.today}"></label></div>` : `<div class="txt">${entryText(n)}</div>`}
      <div class="tools">
        ${editing ? '<span class="saved muted small" data-status></span>' : ''}
        <button class="icon-btn star ${n.starred ? 'on' : ''}" data-act="star" aria-pressed="${!!n.starred}" title="Bring to session. Select part of the entry first to bring only that part.">${n.starred ? '★' : '☆'}<span class="small">&nbsp;Session</span></button>
        ${aiMarks() && !n.private ? `<button class="icon-btn ai ${n.ai ? 'on' : ''}" data-act="ai" aria-pressed="${!!n.ai}" title="Let a connected AI read this entry">AI</button>` : ''}
        <button class="icon-btn priv ${n.private ? 'on' : ''}" data-act="private" aria-pressed="${!!n.private}" title="Keep private: never sent to any AI or shown on the prep sheet">${LOCK_SVG}<span class="small">&nbsp;Private</span></button>
        <button class="icon-btn" data-act="edit">${editing ? 'Done' : 'Edit'}</button>
        <button class="icon-btn" data-act="delete" title="Delete">Delete</button>
      </div>
    </div></article>`;
}
function bindNote(card) {
  const id = +card.dataset.note;
  const n = () => findNote(id);
  const put = async (body, msg) => { try { await api('api/notes/' + id, { method: 'PUT', body }); if (msg) toast(msg); await load(); } catch (e) { if (e.message !== 'signed out') toast(e.message); } };
  const star = card.querySelector('[data-act=star]');
  // pointerdown comes before the tap clears a selection: note the passage then, use it on the click
  let passage = null;
  star.addEventListener('pointerdown', () => { passage = pickedPassage(n()); });
  star.addEventListener('click', () => {
    const pas = passage || pickedPassage(n()); passage = null; lastSel = null;
    if (pas) return put({ passage: pas }, 'Flagged that passage for your next session.');
    put({ starred: !n().starred }, n().starred ? 'No longer a session topic.' : 'Flagged for your next session.');
  });
  if (card.querySelector('[data-act=ai]')) card.querySelector('[data-act=ai]').addEventListener('click', () => put({ ai: !n().ai }, n().ai ? 'A connected AI can no longer read this entry.' : 'A connected AI can read this entry.'));
  card.querySelector('[data-act=private]').addEventListener('click', () => put({ private: !n().private }, n().private ? 'No longer private.' : 'Private: never sent to any AI, and left off the prep sheet.'));
  card.querySelector('[data-act=delete]').addEventListener('click', () => deleteWithUndo('note', id, 'api/notes/' + id, 'Entry deleted.'));
  const ta = card.querySelector('textarea.edit');
  card.querySelector('[data-act=edit]').addEventListener('click', async () => {
    if (editingNote === id) { editingNote = null; await flushAll(); await load(); }
    else { await flushAll(); editingNote = id; renderEntries(); const t = $(`#tab-${tab} [data-note="${id}"] textarea`); if (t) { t.focus(); t.setSelectionRange(t.value.length, t.value.length); } }
  });
  if (!ta) return;
  const saver = autosaver(async (text) => { if (!text.trim()) return 'Empty, not saved'; await api('api/notes/' + id, { method: 'PUT', body: { text } }); const x = n(); if (x) x.text = text.trim(); }, () => card.querySelector('[data-status]'));
  ta.addEventListener('input', () => saver.push(ta.value));
  // mood, tags and date save at once; the text box keeps its place
  const quiet = async (body, then) => { try { await api('api/notes/' + id, { method: 'PUT', body }); const x = n(); if (x) Object.assign(x, body); if (then) then(); } catch (e) { if (e.message !== 'signed out') toast(e.message); } };
  $$('[data-emood]', card).forEach((b) => b.addEventListener('click', () => {
    const v = n().mood === +b.dataset.emood ? null : +b.dataset.emood;
    quiet({ mood: v }, () => $$('[data-emood]', card).forEach((x) => { const on = +x.dataset.emood === v; x.classList.toggle('on', on); x.setAttribute('aria-pressed', on); }));
  }));
  $$('[data-etag]', card).forEach((c) => c.addEventListener('change', () => quiet({ tags: $$('[data-etag]', card).filter((x) => x.checked).map((x) => x.dataset.etag) })));
  card.querySelector('[data-eday]').addEventListener('change', async (e) => {
    const day = e.target.value; if (!day) return;
    await flushAll();
    try { await api('api/notes/' + id, { method: 'PUT', body: { day } }); if (journalDay) { journalDay = day; journalMonth = day.slice(0, 7); } await load(); toast(`Moved to ${fmtDay(day)}.`); } catch (err) { if (err.message !== 'signed out') toast(err.message); }
  });
}

// ---------- Journal: read back by month and day ----------
function renderJournal() {
  const el = $('#tab-journal'), thisMonth = S.today.slice(0, 7), month = journalMonth || thisMonth;
  const y = +month.slice(0, 4), mo = +month.slice(5, 7);
  const days = new Map(); // day -> { notes, checkins }
  const slot = (d) => { if (!days.has(d)) days.set(d, { notes: [], checkins: [] }); return days.get(d); };
  const here = monthHere(month), loading = !here && !monthCache.has(month);
  if (loading) ensureMonth(month).then(() => { if (S && (journalMonth || S.today.slice(0, 7)) === month) { if (!monthCache.has(month)) monthCache.set(month, []); renderJournal(); } });
  for (const n of here ? S.notes : monthCache.get(month) || []) { const d = dayOf(n.created_at); if (d.startsWith(month)) slot(d).notes.push(n); }
  for (const d of Object.keys(S.days)) if (d.startsWith(month)) slot(d); // every day written, for the dots, even before its entries are here
  for (const m of S.moods) if (!m.phase && m.day.startsWith(month)) slot(m.day).checkins.push(m); // check-ins from before mood became part of an entry
  const count = loading ? Object.entries(S.days).reduce((t, [d, k]) => t + (d.startsWith(month) ? k : 0), 0) : [...days.values()].reduce((t, d) => t + d.notes.length, 0);
  const lead = new Date(Date.UTC(y, mo - 1, 1)).getUTCDay(), inMonth = new Date(Date.UTC(y, mo, 0)).getUTCDate();
  const shift = (k) => new Date(Date.UTC(y, mo - 1 + k, 1)).toISOString().slice(0, 7);
  const cells = Array.from({ length: inMonth }, (_, i) => {
    const d = `${month}-${String(i + 1).padStart(2, '0')}`, has = days.has(d);
    return `<button class="day ${has ? 'has' : ''} ${d === S.today ? 'today' : ''} ${d === journalDay ? 'sel' : ''}" data-cal="${d}" ${d > S.today ? 'disabled' : ''} aria-pressed="${d === journalDay}" aria-label="${esc(longDayFmt.format(dayDate(d)))}${has ? `, ${plural(days.get(d).notes.length, 'entry', 'entries')}` : ''}">${i + 1}</button>`;
  }).join('');
  const shown = journalDay ? [journalDay] : [...days.keys()].sort().reverse();
  const checkin = (m) => `<div class="note-card checkin" data-moodid="${m.id}"><div class="body"><div class="meta"><span class="when">Check-in</span>${moodChip(m.score)}${(m.tags || []).map((t) => `<span class="chip">${esc(cap(t))}</span>`).join('')}${m.private ? '<span class="tag priv">private</span>' : ''}</div>${m.note ? `<div class="txt">${esc(m.note)}</div>` : ''}</div><button class="icon-btn" data-act="delmood" title="Delete">Delete</button></div>`;
  el.innerHTML = `<div class="narrow">
    <div class="cal-head"><button class="btn ghost icon" id="calPrev" aria-label="Earlier month">‹</button><h2 id="calTitle">${esc(monthFmt.format(new Date(Date.UTC(y, mo - 1, 1))))}</h2><button class="btn ghost icon" id="calNext" aria-label="Later month" ${month >= thisMonth ? 'disabled' : ''}>›</button></div>
    <div class="cal" id="cal">${['S', 'M', 'T', 'W', 'T', 'F', 'S'].map((d) => `<span class="dow" aria-hidden="true">${d}</span>`).join('')}${'<span></span>'.repeat(lead)}${cells}</div>
    <p class="muted small row-sb" id="calNote"><span>${journalDay ? esc(fmtDay(journalDay, true)) : `${plural(count, 'entry', 'entries')} this month`}</span>${journalDay ? '<button class="btn ghost sm" id="calAll">Show the whole month</button>' : count ? '<button class="btn ghost sm" id="calExport">Read or export</button>' : ''}</p>
    <div id="journalList">${shown.map((d) => {
      const g = days.get(d) || { notes: [], checkins: [] };
      return `<div class="section-h day-h"><h3>${esc(fmtDay(d, true))}</h3>${journalDay && d !== S.today ? `<button class="btn ghost sm" data-write="${d}">Write for this day</button>` : ''}</div>
        ${g.notes.sort((a, b) => a.created_at - b.created_at).map(entryCard).join('')}${g.checkins.map(checkin).join('')}
        ${g.notes.length + g.checkins.length ? '' : loading ? '<p class="empty">Loading…</p>' : '<p class="empty">Nothing written on this day.</p>'}`;
    }).filter((x, i) => journalDay || loading || (days.get(shown[i]).notes.length + days.get(shown[i]).checkins.length)).join('') || `<p class="empty">Nothing written this month${month === thisMonth ? ' yet' : ''}.</p>`}</div></div>`;
  $('#calPrev').addEventListener('click', () => { journalMonth = shift(-1); journalDay = null; renderJournal(); });
  $('#calNext').addEventListener('click', () => { journalMonth = shift(1); journalDay = null; renderJournal(); });
  if ($('#calAll')) $('#calAll').addEventListener('click', () => { journalDay = null; renderJournal(); });
  if ($('#calExport')) $('#calExport').addEventListener('click', () => openMonth(month, [...days.entries()].filter(([, g]) => g.notes.length).sort(([a], [b]) => (a < b ? -1 : 1))));
  $$('[data-cal]', el).forEach((b) => b.addEventListener('click', async () => { await flushAll(); journalDay = journalDay === b.dataset.cal ? null : b.dataset.cal; renderJournal(); }));
  $$('[data-write]', el).forEach((b) => b.addEventListener('click', () => {
    $('#composeDay').value = b.dataset.write; $('#composeDay').dispatchEvent(new Event('change')); $('#composeMore').open = true;
    go('today'); $('#compose').focus();
  }));
  $$('#journalList [data-note]').forEach(bindNote);
  $$('[data-act=delmood]', el).forEach((b) => b.addEventListener('click', () => { const id = +b.closest('[data-moodid]').dataset.moodid; deleteWithUndo('mood', id, 'api/moods/' + id, 'Check-in deleted.'); }));
}

// One month laid out for reading, printing (or "Save as PDF" from the print box) and download as a text file.
function openMonth(month, days) {
  const title = monthFmt.format(dayDate(month + '-01'));
  $('#prep').innerHTML = `<div class="prep-inner">
    <div class="bar"><button class="btn ghost" id="prepClose">‹ Back</button><span class="row"><a class="btn" id="monthFile" href="api/journal/${month}.md" download>Download as text</a><button class="btn" id="prepPrint">Print or save as PDF</button></span></div>
    <h1 id="monthTitle">${esc(title)}</h1>
    ${days.map(([d, g]) => `<h3>${esc(longDayFmt.format(dayDate(d)))}</h3>${g.notes.map((n) => `<p class="muted small m0">${esc([timeFmt.format(new Date(n.created_at)), n.mood != null ? `${n.mood} · ${MOOD[n.mood]}` : '', (n.tags || []).map(cap).join(', ')].filter(Boolean).join(' · '))}</p><p class="month-txt">${esc(n.text)}</p>`).join('')}`).join('')}
  </div>`;
  $('#prep').hidden = false; document.body.style.overflow = 'hidden';
  $('#prepClose').addEventListener('click', closePrep);
  $('#prepPrint').addEventListener('click', () => print());
}

// composer: autosaves as you type (creates the entry on the first pause, then updates it; clearing the box deletes it).
// A change to the star, private, mood, tags or date goes out with the text save, so one that couldn't be sent (signed
// out, offline) is sent again with the next save instead of being lost while the page still shows it.
let composeId = null, composeFlags = {}, composeMood = null; // flags changed since the last save that got through
$('#composeMood').innerHTML = [1, 2, 3, 4, 5].map((n) => `<button type="button" data-cmood="${n}" aria-pressed="false" aria-label="${n}, ${MOOD[n]}"><b>${n}</b><span>${MOOD[n]}</span></button>`).join('');
const composeTagList = () => $$('#composeTags input').filter((c) => c.checked).map((c) => c.dataset.ctag);
const drawComposeTags = (on = composeTagList()) => { $('#composeTags').innerHTML = tagPills('ctag', on); }; // redrawn when the owner's tags change
drawComposeTags([]);
// Only if the owner turned it on for this device (Settings): what is in the writing box is also kept on the device,
// so it survives the app closing before it reached the server. It is removed as soon as the entry is finished.
const DRAFT_ON = 'notes-draft-on', DRAFT = 'notes-draft';
const draftOn = () => { try { return localStorage.getItem(DRAFT_ON) === '1'; } catch { return false; } };
const dropDraft = () => { try { localStorage.removeItem(DRAFT); } catch {} };
function keepDraft() {
  if (!draftOn()) return;
  const text = $('#compose').value;
  if (!text.trim()) return dropDraft();
  try { localStorage.setItem(DRAFT, JSON.stringify({ text, id: composeId, starred: $('#composeStar').checked, private: $('#composePrivate').checked, mood: composeMood, tags: composeTagList(), day: $('#composeDay').value })); } catch {}
}
/** After signing in: put a draft kept on this device back in the empty writing box, and save it. */
function bringBackDraft() {
  if (!draftOn() || $('#compose').value || composeId != null) return;
  let d = null; try { d = JSON.parse(localStorage.getItem(DRAFT) || 'null'); } catch {}
  if (!d || typeof d.text !== 'string' || !d.text.trim()) return;
  $('#compose').value = d.text; $('#composeStar').checked = !!d.starred; $('#composePrivate').checked = !!d.private;
  composeMood = [1, 2, 3, 4, 5].includes(d.mood) ? d.mood : null; showComposeMood();
  drawComposeTags(Array.isArray(d.tags) ? d.tags.filter((t) => typeof t === 'string') : []);
  $('#composeDay').value = typeof d.day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d.day) && d.day <= S.today ? d.day : '';
  // the entry it had already been saved as, if that is still there; its text and details are sent again either way
  composeId = Number.isInteger(d.id) && S.notes.some((n) => n.id === d.id) ? d.id : null;
  if (composeId != null) composeFlags = { starred: $('#composeStar').checked, private: $('#composePrivate').checked, mood: composeMood, tags: composeTagList() };
  composeSaver.push(d.text);
  toast('Brought back what you were writing.');
}
const showComposeMood = () => $$('[data-cmood]').forEach((b) => { const on = +b.dataset.cmood === composeMood; b.classList.toggle('on', on); b.setAttribute('aria-pressed', on); });
function resetComposer() {
  composeId = null; composeFlags = {}; composeMood = null; showComposeMood();
  $('#compose').value = ''; $('#composeStar').checked = false; $('#composePrivate').checked = false; $('#composeStatus').textContent = '';
  $$('#composeTags input').forEach((c) => { c.checked = false; }); $('#composeDay').value = ''; $('#composeMore').open = false;
  dropDraft();
}
let composeErr = null; // why the last composer save failed, for the Save entry button to show
const composeSaver = autosaver(async (text) => {
  try { await composeSave(text); } catch (e) { composeErr = e; throw e; }
}, $('#composeStatus'), 1200);
async function composeSave(text) {
  text = text.trim();
  if (!text) { if (composeId != null) { await api('api/notes/' + composeId, { method: 'DELETE', body: { discard: true } }); composeId = null; } return; }
  if (checkField('entryDay', $('#composeDay').value, { today: S && S.today })) return 'Not saved: pick today or an earlier day'; // the server would refuse it; the Save entry button explains
  const flags = { ...composeFlags };
  if (composeId == null) {
    const r = await api('api/notes', { method: 'POST', body: { text, starred: $('#composeStar').checked, private: $('#composePrivate').checked, mood: composeMood, tags: composeTagList(), ...($('#composeDay').value ? { day: $('#composeDay').value } : {}) } });
    composeId = r.id; keepDraft();
  } else await api('api/notes/' + composeId, { method: 'PUT', body: { text, ...flags } });
  for (const k of Object.keys(flags)) if (composeFlags[k] === flags[k]) delete composeFlags[k];
}
$('#compose').addEventListener('input', () => { composeSaver.push($('#compose').value); keepDraft(); });
const composeChanged = (key, value) => {
  composeFlags[key] = value; keepDraft();
  if (composeId != null || $('#compose').value.trim()) { composeSaver.push($('#compose').value); composeSaver.flush(); } // else the first save sends it
};
for (const [el, key] of [['#composeStar', 'starred'], ['#composePrivate', 'private']]) $(el).addEventListener('change', () => composeChanged(key, $(el).checked));
$$('[data-cmood]').forEach((b) => b.addEventListener('click', () => { composeMood = composeMood === +b.dataset.cmood ? null : +b.dataset.cmood; showComposeMood(); composeChanged('mood', composeMood); }));
$('#composeTags').addEventListener('change', () => composeChanged('tags', composeTagList()));
$('#composeDay').addEventListener('change', () => { if ($('#composeDay').value || composeId != null) composeChanged('day', $('#composeDay').value || (S ? S.today : undefined)); });
$('#composeAdd').addEventListener('click', async () => {
  const card = $('.composer'), row = $('#composeAdd').closest('.row-sb');
  const empty = checkField('entryText', $('#compose').value);
  if (!showProblems(card, [[$('#compose'), empty], [$('#composeDay'), checkField('entryDay', $('#composeDay').value, { today: S && S.today })]])) {
    if (empty && composeId != null) { composeSaver.push(''); composeSaver.quiet = true; await composeSaver.flush(); composeSaver.quiet = false; await load().catch(() => {}); } // drop the autosaved entry
    return;
  }
  $('#composeAdd').disabled = true;
  composeErr = null; composeSaver.quiet = true;
  try {
    composeSaver.push($('#compose').value); await composeSaver.flush();
    if (composeErr) throw composeErr;
    if (composeId == null) throw new Error('Not saved. Please try again.');
    const day = $('#composeDay').value;
    resetComposer();
    toast(day && S && day !== S.today ? `Saved to ${fmtDay(day)}.` : 'Saved to your journal.');
    await load();
  } catch (e) { refused(e, card, row); } finally { composeSaver.quiet = false; $('#composeAdd').disabled = false; }
});

// ---------- Sessions ----------
function renderSessions() {
  const el = $('#tab-sessions'), hw = openHomework(), tp = topics();
  if (openSessionId && sessionById(openSessionId)) return renderSession(el, sessionById(openSessionId));
  openSessionId = null;
  const items = (sid) => S.items.filter((i) => i.session_id === sid);
  el.innerHTML = `<div class="narrow">
    <div class="row-sb"><h2>Sessions</h2><button class="btn" id="sessPrep">Prep sheet</button></div>
    <div class="home-grid">
      <div class="card"><div class="row-sb"><h3>Bring to session</h3><span class="muted small">${plural(tp.length, 'topic')}</span></div>
        ${tp.length ? `<ul class="list" id="homeStarred">${tp.map((n) => `<li><span class="tag starred" aria-hidden="true">★</span><div class="body"><div class="txt">${esc(topicText(n).length > 280 ? topicText(n).slice(0, 278) + '…' : topicText(n))}</div><div class="meta">${esc(fmtStamp(n.created_at))}${n.private ? ' <span class="tag priv">private</span>' : ''}</div></div></li>`).join('')}</ul>` : '<p class="empty">Nothing flagged. Tap ☆ Session on a journal entry to bring it up. To bring only part of a long entry, select that part first.</p>'}
      </div>
      <div class="card"><div class="row-sb"><h3>Homework</h3><span class="muted small">${hw.length} open</span></div>
        ${hw.length ? `<ul class="list" id="homeHw">${hw.map((i) => hwLi(i, true)).join('')}</ul>` : '<p class="empty">Nothing open. Homework from a session shows here until you check it off.</p>'}
      </div>
    </div>
    <h3 class="mt2">All sessions</h3>
    <div class="card"><div class="row-sb"><h3>New session</h3><span class="muted small">* Required</span></div><label class="field m0" for="newDate"><span>Session date <span aria-hidden="true">*</span></span></label><div class="add-row"><input type="date" id="newDate" value="${S.today}" aria-required="true"><button class="btn primary" id="newSess">Create</button></div>
      <p class="muted small">Make one for an upcoming appointment, or right after a session to write it up.</p></div>
    ${S.sessions.length ? S.sessions.map((s) => {
      const it = items(s.id), tk = it.filter((i) => i.kind === 'takeaway').length, hw = it.filter((i) => i.kind === 'homework'), open = hw.filter((i) => !i.done).length;
      const bits = [s.discussed.trim() ? 'notes written' : dayDiff(s.date, S.today) > 0 ? 'upcoming' : 'not written yet', tk ? `${tk} takeaway${tk === 1 ? '' : 's'}` : '', hw.length ? `${hw.length} homework (${open} open)` : '', s.summary.trim() ? 'summary saved' : '', moodPair(s.id)].filter(Boolean);
      return `<button class="sess-item" data-sess="${s.id}"><span><span class="d">${esc(fmtDay(s.date, true))}</span><br><span class="muted small">${esc(bits.join(' · '))}</span></span><span aria-hidden="true">›</span></button>`;
    }).join('') : '<p class="empty">No sessions yet.</p>'}</div>`;
  $('#sessPrep').addEventListener('click', openPrep);
  bindHw(el);
  $('#newSess').addEventListener('click', async () => {
    const card = $('#newDate').closest('.card');
    if (!showProblems(card, [[$('#newDate'), checkField('sessionDate', $('#newDate').value)]])) return;
    const btn = $('#newSess'); btn.disabled = true; // a re-render replaces the button, so keep hold of this one
    try { const r = await api('api/sessions', { method: 'POST', body: { date: $('#newDate').value } }); openSessionId = r.id; await load(); toast('Session created.'); } catch (e) { refused(e, card, $('#newDate').closest('.add-row')); } finally { btn.disabled = false; }
  });
  $$('[data-sess]', el).forEach((b) => b.addEventListener('click', () => { openSessionId = +b.dataset.sess; renderSessions(); scrollTo(0, 0); }));
}

const phaseMood = (sid, ph) => { const x = S.moods.filter((m) => m.session_id === sid && m.phase === ph).at(-1); return x ? x.score : null; };
function moodPair(sid) {
  const b = phaseMood(sid, 'before'), a = phaseMood(sid, 'after');
  return b == null && a == null ? '' : `mood ${b ?? '–'} → ${a ?? '–'}`;
}
function promptBlock(sid, phase) {
  return PROMPTS[phase].map(([key, q]) => `<div class="prompt"><label for="pr-${phase}-${key}">${esc(q)} <span aria-hidden="true">*</span></label>
    <textarea id="pr-${phase}-${key}" rows="2" aria-required="true" maxlength="${phase === 'before' ? 4000 : 1000}" data-draft="${sid}:${phase}:${key}"></textarea>
    <div class="row">${phase === 'before'
      ? `<button class="btn sm" data-prompt="${key}" data-kind="topic">Add as topic</button>`
      : `<button class="btn sm" data-prompt="${key}" data-kind="takeaway">Add as takeaway</button><button class="btn sm" data-prompt="${key}" data-kind="homework">Add as homework</button>`}</div></div>`).join('');
}
function renderSession(el, s) {
  const mine = S.items.filter((i) => i.session_id === s.id);
  const takeaways = mine.filter((i) => i.kind === 'takeaway'), homework = mine.filter((i) => i.kind === 'homework');
  const coveredHere = S.notes.filter((n) => n.covered_session_id === s.id);
  const openNotes = topics();
  const ex = exclusions.get(s.id) || new Set(); exclusions.set(s.id, ex);
  const tone = tones.get(s.id) || s.summary_tone || 'warm';
  const therapist = S.settings.therapist;
  const itemLi = (i) => `<li class="${i.kind === 'homework' && i.done ? 'done' : ''}" data-item="${i.id}">
      ${i.kind === 'homework' ? `<input type="checkbox" class="cb" data-act="done" ${i.done ? 'checked' : ''} aria-label="Done">` : ''}
      <div class="body"><div class="txt">${esc(i.text)}</div>${i.private ? '<div class="meta"><span class="tag priv">private</span></div>' : ''}</div>
      <button class="icon-btn priv ${i.private ? 'on' : ''}" data-act="private" aria-pressed="${!!i.private}" title="Keep private">${LOCK_SVG}</button>
      <button class="icon-btn" data-act="del" title="Delete">Delete</button></li>`;
  const inc = (key, label, priv) => priv
    ? `<label class="locked"><input type="checkbox" class="cb" disabled> <span>${label} <span class="tag priv">kept private</span></span></label>`
    : `<label><input type="checkbox" class="cb" data-inc="${key}" ${ex.has(key) ? '' : 'checked'}> <span>${label}</span></label>`;
  const short = (t) => esc(t.length > 90 ? t.slice(0, 88) + '…' : t);
  const includeList = [
    ...coveredHere.map((n) => inc('n:' + n.id, 'Topic: ' + short(topicText(n)), n.private)),
    s.discussed.trim() ? inc('d', 'What we discussed', s.discussed_private) : '',
    ...takeaways.map((i) => inc('i:' + i.id, 'Takeaway: ' + short(i.text), i.private)),
    ...homework.map((i) => inc('i:' + i.id, 'Homework: ' + short(i.text), i.private)),
  ].filter(Boolean);
  el.innerHTML = `<div class="narrow">
    <button class="btn ghost sm" id="backSess">‹ All sessions</button>
    <h2 class="mt">${esc(fmtDay(s.date, true))}</h2>
    ${therapist ? `<p class="muted">Session with ${esc(therapist)}</p>` : ''}
    <div class="card"><label class="field m0"><span>Date</span><input type="date" id="sessDate" value="${s.date}"></label>
      ${aiMarks() ? `<label class="check small"><input type="checkbox" id="sessAi" ${s.ai ? 'checked' : ''}> A connected AI may read this session (never anything kept private)</label>` : ''}</div>

    <div class="card" id="beforeCard"><h3>Before the session</h3>
      <p class="muted small">How are you going in? Answer what helps, then tap once to turn an answer into a journal entry flagged for this session. * Required to add an answer.</p>
      <div class="sub">Mood going in</div>${moodButtons(phaseMood(s.id, 'before'), 'before', true)}
      ${promptBlock(s.id, 'before')}
      <label class="check small"><input type="checkbox" id="beforePrivate" data-draft="${s.id}:before:private"> Keep added topics private</label>
    </div>

    <div class="card"><h3>Topics covered</h3><p class="muted small">Journal entries you flagged for a session. Check off what you talked about; the rest stay flagged for next time.</p>
      ${coveredHere.length + openNotes.length ? `<ul class="list" id="sessTopics">${[...coveredHere, ...openNotes].map((n) => `<li><input type="checkbox" class="cb" data-topic="${n.id}" ${n.covered_session_id === s.id ? 'checked' : ''} aria-label="Covered in this session"><div class="body"><div class="txt">${esc(topicText(n))}</div>${n.private ? '<div class="meta"><span class="tag priv">private</span></div>' : ''}</div></li>`).join('')}</ul>` : '<p class="empty">Nothing flagged. Tap ☆ Session on a journal entry to bring it up.</p>'}
    </div>

    <div class="card"><div class="row-sb"><label class="h3" for="discussed">What we discussed</label><span class="saved muted small" id="discStatus"></span></div>
      <textarea id="discussed" rows="7" maxlength="20000" placeholder="What came up, in your own words…">${esc(s.discussed)}</textarea>
      <label class="check small"><input type="checkbox" id="discPrivate" ${s.discussed_private ? 'checked' : ''}> Keep private (never sent to the AI draft)</label>
    </div>

    <div class="card" id="afterCard"><h3>After the session</h3>
      <p class="muted small">How do you feel now? Tap once to turn an answer into a takeaway or homework below. * Required to add an answer.</p>
      <div class="sub">Mood coming out</div>${moodButtons(phaseMood(s.id, 'after'), 'after', true)}
      ${promptBlock(s.id, 'after')}
      <label class="check small"><input type="checkbox" id="afterPrivate" data-draft="${s.id}:after:private"> Keep added items private</label>
    </div>

    <div class="card"><div class="row-sb"><h3>Key takeaways</h3><span class="muted small">* Required</span></div>
      ${takeaways.length ? `<ul class="list" id="tkList">${takeaways.map(itemLi).join('')}</ul>` : '<p class="empty">None yet.</p>'}
      <label class="field m0" for="tkNew"><span>New takeaway <span aria-hidden="true">*</span></span></label><div class="add-row"><input type="text" id="tkNew" maxlength="1000" aria-required="true" placeholder="Add a takeaway"><button class="btn" id="tkAdd">Add</button></div>
    </div>

    <div class="card"><div class="row-sb"><h3>Homework and goals</h3><span class="muted small">* Required</span></div><p class="muted small">Open homework stays on the Sessions page until you check it off.</p>
      ${homework.length ? `<ul class="list" id="hwList">${homework.map(itemLi).join('')}</ul>` : '<p class="empty">None yet.</p>'}
      <label class="field m0" for="hwNew"><span>New homework or goal <span aria-hidden="true">*</span></span></label><div class="add-row"><input type="text" id="hwNew" maxlength="1000" aria-required="true" placeholder="Add homework or a goal"><button class="btn" id="hwAdd">Add</button></div>
    </div>

    <div class="card" id="summaryCard"><h3>Summary for Shelbi</h3>
      <p class="ai-note">Drafting sends the items checked below to Cloudflare's AI to write a first draft. Cloudflare says it doesn't train on or keep this content (<a href="${AI_POLICY}" target="_blank" rel="noopener noreferrer">its policy</a>). Anything marked private is never sent. This app never sends anything to Shelbi: you edit the draft, then copy and share it yourself.</p>
      <div class="row my"><span class="small muted">Tone</span>
        <div class="seg" role="radiogroup" aria-label="Tone">${['warm', 'short', 'detailed'].map((t) => `<label><input type="radio" name="tone" value="${t}" ${tone === t ? 'checked' : ''}>${t[0].toUpperCase() + t.slice(1)}</label>`).join('')}</div></div>
      <div class="include" id="includeList"><div class="small muted">Include in this draft:</div>${includeList.length ? includeList.join('') : '<p class="empty">Write some notes above first.</p>'}</div>
      <div class="row"><button class="btn primary" id="draftBtn" ${S.ai.enabled ? '' : 'disabled'}>Draft summary</button><span class="muted small" id="draftStatus">${S.ai.draftsToday} of ${S.ai.limit} drafts used today</span></div>
      <p class="err" id="draftErr" role="alert"></p>
      <div class="row-sb"><label class="h3 m0" for="summaryText">Your summary</label><span class="saved muted small" id="sumStatus">${s.summary_at ? 'Saved ' + esc(fmtStamp(s.summary_at)) : ''}</span></div>
      <textarea id="summaryText" maxlength="10000" placeholder="Your draft appears here. Edit it however you like.">${esc(s.summary)}</textarea>
      <div class="row mt"><button class="btn" id="copySum">Copy</button>${navigator.share ? '<button class="btn" id="shareSum">Share</button>' : ''}<button class="btn" id="saveSum">Save</button></div>
      <details class="versions" id="versions"><summary>Earlier versions</summary><div id="versionList" class="mt"></div></details>
    </div>

    <div class="row end"><button class="btn danger ghost" id="delSess">Delete session</button></div>
  </div>`;

  const sid = s.id;
  const putS = (body) => api('api/sessions/' + sid, { method: 'PUT', body });
  $('#backSess').addEventListener('click', async () => { await flushAll(); openSessionId = null; renderSessions(); scrollTo(0, 0); });
  if ($('#sessAi')) $('#sessAi').addEventListener('change', async (e) => { try { await putS({ ai: e.target.checked }); const x = sessionById(sid); if (x) x.ai = e.target.checked ? 1 : 0; toast(e.target.checked ? 'A connected AI can read this session.' : 'A connected AI can no longer read this session.'); } catch (err) { e.target.checked = !e.target.checked; if (err.message !== 'signed out') toast(err.message); } });
  $('#sessDate').addEventListener('change', async (e) => { if (!e.target.value) return; try { await putS({ date: e.target.value }); await load(); toast('Date updated.'); } catch (err) { toast(err.message); } });
  $$('[data-topic]', el).forEach((cb) => cb.addEventListener('change', async () => {
    try { await api('api/notes/' + cb.dataset.topic, { method: 'PUT', body: cb.checked ? { covered: true, session_id: sid } : { covered: false } }); await load(); } catch (e) { cb.checked = !cb.checked; toast(e.message); }
  }));
  const disc = autosaver(async (v) => { await putS({ discussed: v }); const x = S && sessionById(sid); if (x) x.discussed = v; }, $('#discStatus'));
  $('#discussed').addEventListener('input', (e) => disc.push(e.target.value));
  $('#discussed').addEventListener('blur', async () => { await disc.flush(); });
  $('#discPrivate').addEventListener('change', async (e) => { await disc.flush(); try { await putS({ discussed_private: e.target.checked }); await load(); } catch (err) { e.target.checked = !e.target.checked; toast(err.message); } }); // not saved: don't show it as private
  const addItem = async (kind, input) => {
    const card = input.closest('.card');
    if (!showProblems(card, [[input, checkField('itemText', input.value, { item: kind })]])) return;
    try { await api(`api/sessions/${sid}/items`, { method: 'POST', body: { kind, text: input.value.trim() } }); await load(); const again = $(kind === 'homework' ? '#hwNew' : '#tkNew'); if (again) again.focus(); } catch (e) { refused(e, card, input.closest('.add-row')); }
  };
  for (const [k, inp, btn] of [['takeaway', '#tkNew', '#tkAdd'], ['homework', '#hwNew', '#hwAdd']]) {
    $(btn).addEventListener('click', () => addItem(k, $(inp)));
    $(inp).addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); addItem(k, $(inp)); } });
  }
  bindHw(el);
  bindDrafts(el);
  for (const ph of ['before', 'after']) $$(`[data-${ph}]`, el).forEach((b) => b.addEventListener('click', async () => {
    try { await api('api/moods', { method: 'POST', body: { score: +b.dataset[ph], phase: ph, session_id: sid } }); toast(`Mood ${ph} the session saved.`); await load(); } catch (e) { if (e.message !== 'signed out') toast(e.message); }
  }));
  $$('[data-prompt]', el).forEach((b) => b.addEventListener('click', async () => {
    const box = b.closest('.prompt').querySelector('textarea'), text = box.value.trim(), kind = b.dataset.kind;
    const group = b.closest('.prompt');
    if (!showProblems(group, [[box, checkField('answer', box.value, { max: kind === 'topic' ? 4000 : 1000 })]])) return;
    b.disabled = true;
    try {
      if (kind === 'topic') await api('api/notes', { method: 'POST', body: { text, starred: true, private: $('#beforePrivate').checked } });
      else await api(`api/sessions/${sid}/items`, { method: 'POST', body: { kind, text, private: $('#afterPrivate').checked } });
      drafts.delete(box.dataset.draft);
      toast(kind === 'topic' ? 'Added to your journal, flagged for this session.' : kind === 'takeaway' ? 'Added as a takeaway.' : 'Added as homework. It stays on the Sessions page until done.');
      await load();
    } catch (e) { b.disabled = false; refused(e, group, b.closest('.row')); }
  }));
  $$('[data-item]', el).forEach((li) => {
    const id = +li.dataset.item, it = S.items.find((x) => x.id === id);
    li.querySelector('[data-act=private]').addEventListener('click', async () => { try { await api('api/items/' + id, { method: 'PUT', body: { private: !it.private } }); await load(); } catch (e) { toast(e.message); } });
    li.querySelector('[data-act=del]').addEventListener('click', () => deleteWithUndo('item', id, 'api/items/' + id, 'Deleted.'));
  });
  $$('[data-inc]', el).forEach((cb) => cb.addEventListener('change', () => { if (cb.checked) ex.delete(cb.dataset.inc); else ex.add(cb.dataset.inc); }));
  $$('input[name=tone]', el).forEach((r) => r.addEventListener('change', () => tones.set(sid, r.value)));
  const sum = autosaver(async (v) => { await putS({ summary: v, summary_tone: tones.get(sid) || tone }); const x = S && sessionById(sid); if (x) { x.summary = v; x.summary_at = Date.now(); } }, $('#sumStatus'), 1200);
  $('#summaryText').addEventListener('input', (e) => sum.push(e.target.value));
  $('#saveSum').addEventListener('click', async () => { sum.push($('#summaryText').value); await sum.flush(); toast('Summary saved.'); });
  $('#copySum').addEventListener('click', async () => {
    const ta = $('#summaryText');
    if (!ta.value.trim()) { toast('Nothing to copy yet.'); return; }
    try { await navigator.clipboard.writeText(ta.value); } catch { ta.select(); document.execCommand('copy'); }
    toast('Copied. Paste it wherever you like.');
  });
  if ($('#shareSum')) $('#shareSum').addEventListener('click', async () => {
    const v = $('#summaryText').value;
    if (!v.trim()) { toast('Nothing to share yet.'); return; }
    try { await navigator.share({ text: v }); } catch (e) { if (e.name !== 'AbortError') toast("Couldn't open sharing. Use Copy instead."); }
  });
  const showVersions = async () => {
    const box = $('#versionList'); if (!box) return;
    await sum.flush();
    let versions;
    try { ({ versions } = await api(`api/sessions/${sid}/versions`)); } catch (e) { if (e.message !== 'signed out') box.textContent = e.message; return; }
    box.innerHTML = versions.length
      ? `<ul class="list">${versions.map((v) => `<li data-ver="${v.id}"><div class="body"><div class="meta">${esc(fmtStamp(v.created_at))}${v.tone ? ' · ' + esc(v.tone) : ''}</div><div class="txt ver-txt">${esc(v.text)}</div></div><button class="btn sm" data-act="restore">Use this</button></li>`).join('')}</ul>`
      : '<p class="empty">None yet. When a new draft replaces your summary, the one it replaced is kept here (the last 10).</p>';
    $$('[data-act=restore]', box).forEach((b) => b.addEventListener('click', async () => {
      await sum.flush();
      try {
        const r = await api(`api/sessions/${sid}/versions/${b.closest('[data-ver]').dataset.ver}/restore`, { method: 'POST' });
        $('#summaryText').value = r.summary; $('#sumStatus').textContent = 'Saved';
        const x = sessionById(sid); if (x) Object.assign(x, { summary: r.summary, summary_tone: r.summary_tone, summary_at: r.summary_at });
        toast('Restored. The summary it replaced is kept here too.');
        showVersions();
      } catch (e) { if (e.message !== 'signed out') toast(e.message); }
    }));
  };
  $('#versions').addEventListener('toggle', () => { if ($('#versions').open) showVersions(); });
  $('#draftBtn').addEventListener('click', async () => {
    await flushAll();
    const cur = $('#summaryText').value.trim();
    if (cur && !confirm('Replace what is in the summary box with a new draft?')) return;
    const b = $('#draftBtn'); b.disabled = true; b.textContent = 'Drafting…'; $('#draftErr').textContent = '';
    const exclude = { discussed: ex.has('d'), items: [...ex].filter((k) => k.startsWith('i:')).map((k) => +k.slice(2)), notes: [...ex].filter((k) => k.startsWith('n:')).map((k) => +k.slice(2)) };
    const t = ($('input[name=tone]:checked') || {}).value || 'warm';
    try {
      const r = await api(`api/sessions/${sid}/draft`, { method: 'POST', body: { tone: t, exclude } });
      $('#summaryText').value = r.draft;
      S.ai.draftsToday = r.draftsToday;
      $('#draftStatus').textContent = `${r.draftsToday} of ${r.limit} drafts used today`;
      sum.push(r.draft); await sum.flush();
      if ($('#versions').open) showVersions();
      toast('Draft ready. Read it over and edit before sharing. The old summary is in Earlier versions.');
      $('#summaryText').focus();
    } catch (e) { if (e.message !== 'signed out') $('#draftErr').textContent = e.message; }
    finally { b.disabled = false; b.textContent = 'Draft summary'; }
  });
  $('#delSess').addEventListener('click', async () => {
    if (!confirm('Delete this session, its takeaways, homework and summary? Topics you checked off stay checked off. This cannot be undone.')) return;
    try { await api('api/sessions/' + sid, { method: 'DELETE' }); openSessionId = null; await load(); toast('Session deleted.'); } catch (e) { toast(e.message); }
  });
}

// ---------- prep sheet ----------
async function openPrep() {
  await flushAll();
  let p;
  try { p = await api('api/prep'); } catch (e) { if (e.message !== 'signed out') toast(e.message); return; }
  const li = (n) => `<li>${esc(n.text)}</li>`;
  $('#prep').innerHTML = `<div class="prep-inner">
    <div class="bar"><button class="btn ghost" id="prepClose">‹ Back</button><button class="btn" id="prepPrint">Print</button></div>
    <h1>Session prep</h1>
    <p class="muted">${p.next ? `Next session: ${esc(fmtDay(p.next.date, true))}` : 'Next session'}${p.therapist ? ` · with ${esc(p.therapist)}` : ''}</p>
    <h3>Bring to session</h3>${p.starred.length ? `<ol id="prepStarred">${p.starred.map(li).join('')}</ol>` : '<p class="empty">Nothing flagged. Tap ☆ Session on a journal entry to bring it up.</p>'}
    <h3>Homework in progress</h3>${p.homework.length ? `<ul id="prepHw">${p.homework.map((h) => `<li>${esc(h.text)}${h.from ? ` <span class="muted small">(from ${esc(fmtDay(h.from))})</span>` : ''}</li>`).join('')}</ul>` : '<p class="empty">None open.</p>'}
    ${p.mood && p.mood.n ? `<h3>Mood ${p.mood.since ? 'since the last session' : 'this past week'}</h3><p id="prepMood">Average ${p.mood.avg} of 5 over ${p.mood.n} mood${p.mood.n === 1 ? '' : 's'} logged (low ${p.mood.low}, high ${p.mood.high}).</p>${p.mood.notes.length ? `<ul id="prepMoodNotes">${p.mood.notes.map((m) => `<li>${esc(m.note)} <span class="muted small">(${esc(fmtDay(m.day))}, ${m.score} of 5)</span></li>`).join('')}</ul>` : ''}` : ''}
    ${p.hiddenPrivate ? `<p class="muted small mt2">${p.hiddenPrivate} private item${p.hiddenPrivate === 1 ? ' is' : 's are'} not shown here.</p>` : ''}
  </div>`;
  $('#prep').hidden = false;
  document.body.style.overflow = 'hidden';
  $('#prepClose').addEventListener('click', closePrep);
  $('#prepPrint').addEventListener('click', () => print());
}
function closePrep() { $('#prep').hidden = true; $('#prep').innerHTML = ''; if ($('#search').hidden) document.body.style.overflow = ''; }
addEventListener('keydown', (e) => { if (e.key !== 'Escape') return; if (!$('#search').hidden) closeSearch(); else if (!$('#prep').hidden) closePrep(); });

// ---------- insights (plain counting and SVG charts, no AI) ----------
function moodChart(points, from, to) {
  if (!points.length) return '<p class="empty" id="moodChartEmpty">No mood logged in this range. It is optional: add one to an entry under "Mood, tags and date".</p>';
  const W = 360, H = 170, L = 26, R = 12, T = 8, B = 24, span = Math.max(1, dayDiff(to, from));
  const x = (d) => L + (W - L - R) * (dayDiff(d, from) / span), y = (v) => T + (H - T - B) * (5 - v) / 4;
  const grid = [1, 2, 3, 4, 5].map((v) => `<line class="grid" x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}"/><text class="axis" x="${L - 8}" y="${y(v) + 3.5}" text-anchor="end">${v}</text>`).join('');
  const xy = points.map((p) => `${x(p.day).toFixed(1)},${y(p.avg).toFixed(1)}`);
  return `<svg class="chart" id="moodChart" viewBox="0 0 ${W} ${H}" role="img" aria-label="Mood over time, ${points.length} day${points.length === 1 ? '' : 's'} with a mood">${grid}
    <text class="axis" x="${L}" y="${H - 6}">${esc(fmtMD(from))}</text><text class="axis" x="${W - R}" y="${H - 6}" text-anchor="end">${esc(fmtMD(to))}</text>
    ${points.length > 1 ? `<polyline class="line" points="${xy.join(' ')}"/>` : ''}
    ${points.map((p, i) => `<circle class="pt" cx="${xy[i].split(',')[0]}" cy="${xy[i].split(',')[1]}" r="3.5"><title>${esc(fmtMD(p.day))}: ${p.avg}${p.n > 1 ? ` (average of ${p.n})` : ''}</title></circle>`).join('')}</svg>`;
}
function beforeAfterChart(rows) {
  const W = 360, rowH = 32, top = 20, L = 74, R = 300, H = top + rows.length * rowH;
  const x = (v) => L + (R - L) * (v - 1) / 4;
  const axis = [1, 2, 3, 4, 5].map((v) => `<text class="axis" x="${x(v)}" y="12" text-anchor="middle">${v}</text><line class="grid" x1="${x(v)}" x2="${x(v)}" y1="17" y2="${H}"/>`).join('');
  const body = rows.map((r, i) => {
    const cy = top + i * rowH + rowH / 2;
    const link = r.before != null && r.after != null ? `<line class="link ${r.after > r.before ? 'up' : ''}" x1="${x(r.before)}" x2="${x(r.after)}" y1="${cy}" y2="${cy}"/>` : '';
    const ch = r.change == null ? '' : r.change > 0 ? '+' + r.change : r.change < 0 ? '−' + Math.abs(r.change) : '0';
    return `<text class="label" x="0" y="${cy + 4}">${esc(fmtMD(r.date))}</text>${link}
      ${r.before != null ? `<circle class="pt before" cx="${x(r.before)}" cy="${cy}" r="6"><title>Before: ${r.before}</title></circle>` : ''}
      ${r.after != null ? `<circle class="pt" cx="${x(r.after)}" cy="${cy}" r="6"><title>After: ${r.after}</title></circle>` : ''}
      <text class="label" x="${W}" y="${cy + 4}" text-anchor="end">${ch}</text>`;
  }).join('');
  return `<svg class="chart" id="baChart" viewBox="0 0 ${W} ${H}" role="img" aria-label="Mood before and after each session">${axis}${body}</svg>`;
}
function wordsChart(words) {
  const W = 360, rowH = 26, L = 112, R = 326, max = Math.max(...words.map((w) => w.count));
  return `<svg class="chart" id="wordsChart" viewBox="0 0 ${W} ${words.length * rowH}" role="img" aria-label="Words that come up most in your notes">${words.map((w, i) => {
    const y = i * rowH;
    return `<text class="label" x="0" y="${y + 18}">${esc(w.word.length > 13 ? w.word.slice(0, 12) + '…' : w.word)}</text><rect class="track" x="${L}" y="${y + 6}" width="${R - L}" height="14" rx="4"/><rect class="bar" x="${L}" y="${y + 6}" width="${Math.max(4, (R - L) * w.count / max).toFixed(1)}" height="14" rx="4"/><text class="label" x="${W}" y="${y + 18}" text-anchor="end">${w.count}</text>`;
  }).join('')}</svg>`;
}
function writingChart(weeks) {
  const W = 360, H = 150, L = 4, B = 22, T = 16, max = Math.max(1, ...weeks.map((w) => w.words)), bw = (W - L * 2) / weeks.length;
  return `<svg class="chart" id="writingChart" viewBox="0 0 ${W} ${H}" role="img" aria-label="Words written per week, last ${weeks.length} weeks">${weeks.map((w, i) => {
    const h = w.words ? Math.max(3, (H - B - T) * w.words / max) : 0, x = L + i * bw;
    return `<rect class="track" x="${(x + 3).toFixed(1)}" y="${T}" width="${(bw - 6).toFixed(1)}" height="${H - B - T}" rx="4"/>${h ? `<rect class="bar" x="${(x + 3).toFixed(1)}" y="${(H - B - h).toFixed(1)}" width="${(bw - 6).toFixed(1)}" height="${h.toFixed(1)}" rx="4"><title>Week of ${esc(fmtMD(w.start))}: ${plural(w.words, 'word')} in ${plural(w.entries, 'entry', 'entries')}</title></rect>` : ''}`;
  }).join('')}<text class="axis" x="${L}" y="${H - 5}">${esc(fmtMD(weeks[0].start))}</text><text class="axis" x="${W - L}" y="${H - 5}" text-anchor="end">this week</text></svg>`;
}
function renderInsights() {
  const I = S.insights, wr = I.writing, el = $('#tab-insights');
  const first = I.byDay.length ? I.byDay[0].day : S.today;
  const from = insightRange ? addDay(S.today, -(insightRange - 1)) : (first < S.today ? first : addDay(S.today, -6));
  const pts = I.byDay.filter((d) => d.day >= from && d.day <= S.today);
  const ba = I.beforeAfter, rows = ba.rows.slice(0, 8);
  const trend = I.avg7 != null && I.avgPrev7 != null ? (I.avg7 > I.avgPrev7 ? ' ↑' : I.avg7 < I.avgPrev7 ? ' ↓' : '') : '';
  el.innerHTML = `<div class="narrow">
    <h2>Insights</h2>
    <p class="muted small">Simple counts from your own journal. Nothing here is sent anywhere.</p>
    <div class="stats" id="stats">
      <div class="stat"><b id="statEntries">${wr.entries}</b><span>${wr.entries === 1 ? 'entry' : 'entries'}</span></div>
      <div class="stat"><b id="statDays">${wr.days30}</b><span>days written, last 30</span></div>
      <div class="stat"><b>${wr.words.toLocaleString('en-US')}</b><span>words in all</span></div>
    </div>
    <div class="insights-grid">
    <div class="card"><h3>Writing over time</h3>
      ${wr.entries ? writingChart(wr.byWeek) + `<p class="muted small">Words per week, last ${wr.byWeek.length} weeks. You have written on ${plural(wr.days, 'day')} in all.</p>` : '<p class="empty">Write an entry on Today and it shows up here.</p>'}
    </div>
    <div class="card"><h3>What comes up most</h3>
      ${I.words.length ? wordsChart(I.words) + '<p class="muted small">Words in your entries, counted once per entry. Common words are left out.</p>' : '<p class="empty">Write a few entries to see recurring themes.</p>'}
    </div>
    <div class="card"><div class="row-sb"><h3>Mood, where you logged it</h3><span class="muted small">${I.avg7 != null ? `7-day average ${I.avg7}${trend}` : ''}</span></div>
      <div class="seg" role="radiogroup" aria-label="Range">${[[30, '30 days'], [90, '90 days'], [0, 'All']].map(([v, l]) => `<label><input type="radio" name="range" value="${v}" ${insightRange === v ? 'checked' : ''}>${l}</label>`).join('')}</div>
      ${moodChart(pts, from, S.today)}
      <p class="muted small">Daily average, 1 (rough) to 5 (great), on days with a mood (${I.total} in all). Days without one are simply left out.</p>
    </div>
    <div class="card"><h3>Before and after sessions</h3>
      ${rows.length ? `<div class="legend"><span><span class="dot before"></span>Before</span><span><span class="dot"></span>After</span></div>${beforeAfterChart(rows)}
        <p class="muted small" id="baSummary">${ba.pairs ? `Across ${ba.pairs} session${ba.pairs === 1 ? '' : 's'} with both, mood changed by ${ba.avgChange > 0 ? '+' : ''}${ba.avgChange} on average.` : 'Log both a before and an after mood on a session to see the change.'}</p>`
        : '<p class="empty">Log your mood before and after a session (on the session page) to compare.</p>'}
    </div>
    <div class="card"><h3>Mood by tag</h3>
      ${I.tags.length ? `<ul class="list" id="tagList">${I.tags.map((t) => `<li><div class="body"><div class="txt"><b>${cap(t.tag)}</b> · average ${t.avg}</div><div class="meta">${t.n} time${t.n === 1 ? '' : 's'}${t.n >= 3 ? ` · ${t.diff > 0 ? '+' + t.diff + ' vs your usual' : t.diff < 0 ? '−' + Math.abs(t.diff) + ' vs your usual' : 'same as your usual'}` : ''}</div></div></li>`).join('')}</ul>
        <p class="muted small">Compared with your usual once a tag has 3 moods.</p>` : '<p class="empty">Give an entry a mood and a tag (sleep, work…) to see how each goes with your mood.</p>'}
    </div>
    </div></div>`;
  $$('input[name=range]', el).forEach((r) => r.addEventListener('change', () => { insightRange = +r.value; renderInsights(); }));
}

// ---------- settings ----------
function renderSettings() {
  const theme = document.documentElement.dataset.theme || 'auto';
  $('#tab-settings').innerHTML = `<div class="narrow">
    <h2>Settings</h2>
    <div class="card"><h3>Therapist</h3><p class="muted small">Optional. Shown on the prep sheet and your sessions. Never sent to the AI.</p>
      <label class="field m0" for="therapist"><span>Name</span></label><div class="add-row"><input type="text" id="therapist" maxlength="80" value="${esc(S.settings.therapist)}" placeholder="Name"><button class="btn" id="saveTherapist">Save</button></div></div>
    <div class="card"><h3>Sessions</h3><p class="muted small">Repeat adds your next session for you, counting from your latest session's date. Delete one to skip that week.</p>
      <div class="seg" role="radiogroup" aria-label="Sessions repeat">${[[0, 'Off'], [7, 'Weekly'], [14, 'Every 2 weeks']].map(([v, l]) => `<label><input type="radio" name="repeat" value="${v}" ${S.settings.repeat_every === v ? 'checked' : ''}>${l}</label>`).join('')}</div></div>
    <div class="card"><h3>Appearance</h3>
      <div class="seg" role="radiogroup" aria-label="Theme">${[['auto', 'Match phone'], ['light', 'Light'], ['dark', 'Dark']].map(([v, l]) => `<label><input type="radio" name="theme" value="${v}" ${theme === v ? 'checked' : ''}>${l}</label>`).join('')}</div></div>
    <div class="card"><h3>Sign-in</h3>
      <p class="muted small">${signedInAs ? `Signed in as <b>${esc(signedInAs)}</b> through Cloudflare Access.` : 'Signed in through Cloudflare Access.'} How long you stay signed in, and who is allowed in, are set in Cloudflare Zero Trust (Access, Applications). To sign out every device, revoke sessions there.</p>
      <div class="row"><button class="btn" id="lock2">Sign out</button></div></div>
    <div class="card"><h3>Backup</h3><p class="muted small">Download everything (journal entries, sessions, takeaways, homework, summaries, moods) as a JSON file. Keep it somewhere private.</p>
      <div class="row"><a class="btn" id="exportBtn" href="api/export" download>Download my data</a><label class="btn" for="restoreFile">Restore from a backup</label><input type="file" id="restoreFile" accept="application/json,.json" hidden></div>
      <p class="muted small">Restoring only adds back what's missing. Nothing already in the app is changed or removed.</p>
      ${S.features && S.features.backups ? `<p class="muted small">A copy is also saved automatically every day (the last 30 are kept, in your own private Cloudflare storage).</p>
      <div class="row"><button class="btn" id="showBackups">Saved copies</button></div><div id="backupList" hidden></div>` : ''}</div>
    ${S.features && S.features.email ? `<div class="card"><h3>Session reminder</h3>
      <label class="check"><input type="checkbox" id="remind" ${S.settings.remind ? 'checked' : ''}> Email me the evening before a session</label>
      <p class="muted small">It only says that you have a session tomorrow and how many topics are flagged. It never includes anything you wrote. Sent to ${signedInAs ? `<b>${esc(signedInAs)}</b>` : 'your sign-in address'}.</p>
      <div class="row"><button class="btn" id="testRemind">Send a test email</button></div></div>` : ''}
    <div class="card"><h3>Tags</h3><p class="muted small">Your own tags, next to the built-in ones (${MOOD_TAGS.map(cap).join(', ')}). Removing one here doesn't take it off entries that have it.</p>
      <div class="tags" id="myTags">${S.settings.tags.map((t) => `<span class="pill sm">${esc(cap(t))} <button class="x" data-untag="${esc(t)}" aria-label="Remove ${esc(t)}">×</button></span>`).join('') || '<span class="muted small">None yet.</span>'}</div>
      <div class="row-sb"><label for="tagNew" class="small"><b>New tag <span aria-hidden="true">*</span></b></label><span class="muted small">* Required</span></div><div class="add-row"><input type="text" id="tagNew" maxlength="24" aria-required="true" placeholder="A person, place or project"><button class="btn" id="tagAdd">Add</button></div></div>
    <div class="card"><h3>Recently deleted</h3><p class="muted small">A deleted entry is kept for 30 days, then removed for good.</p>
      <div class="row"><button class="btn" id="showTrash">Show</button></div><div id="trashList" hidden></div></div>
    <div class="card"><h3>This device</h3>
      <label class="check"><input type="checkbox" id="draftOn" ${draftOn() ? 'checked' : ''}> Keep what I'm writing on this device until it is saved</label>
      <p class="muted small">Off unless you turn it on, and only for this phone or computer. Normally nothing you write is stored on the device. With this on, the entry in the writing box is also kept here, so it isn't lost if the app closes or the connection drops before it is saved; it is removed once the entry is saved. Anyone who can open this browser could read it meanwhile.</p></div>
    ${S.features && S.features.mcp ? `<div class="card"><h3>AI connection</h3>
      <label class="check"><input type="checkbox" id="aiConnect" ${S.settings.ai_connect ? 'checked' : ''}> Let an AI assistant I connect read my journal</label>
      <label class="check"><input type="checkbox" id="aiWrite" ${S.settings.ai_write ? 'checked' : ''} ${S.settings.ai_connect ? '' : 'disabled'}> Let it add entries when I ask it to</label>
      <div class="sub">What it can read</div>
      <div class="seg" role="radiogroup" aria-label="What the AI can read">${[['marked', 'Only what I mark'], ['all', 'Everything not private']].map(([v, l]) => `<label><input type="radio" name="aiScope" value="${v}" ${S.settings.ai_scope === v ? 'checked' : ''}>${l}</label>`).join('')}</div>
      <p class="muted small">All off unless you turn it on. This is for an assistant you have connected and signed in through Cloudflare Access (Claude, for example). <b>Only what I mark</b>: it reads just the entries you tap "AI" on and the sessions you tick. <b>Everything not private</b>: it reads all entries, sessions, takeaways, homework and moods except what is marked "Keep private". Either way it never sees anything private or your therapist's name, and it can't change or delete anything. What it reads goes to that assistant's company.</p>
      <p class="muted small" id="aiLast">${S.ai.lastUsed ? `Last used ${esc(fmtStamp(S.ai.lastUsed))}.` : 'Not used yet.'}</p>
      <div class="row"><button class="btn" id="showAiLog">What it did</button></div><div id="aiLog" hidden></div></div>` : ''}
    <div class="card"><h3>Privacy</h3><p class="muted small">Only the email addresses allowed in Cloudflare Access can sign in. Your journal is stored in your own Cloudflare database (not end-to-end encrypted). No ads, trackers or analytics. The only time any text leaves the database is when you tap "Draft summary", which sends that session's non-private notes to Cloudflare's AI. Moods and insights are never sent to that AI; insights are simple counts worked out from your own data. The app never sends anything to anyone else${S.features && S.features.mcp ? ', unless you turn on the AI connection above' : ''}. Search asks your own server; it sends nothing anywhere else.</p></div>
  </div>`;
  $('#saveTherapist').addEventListener('click', async () => {
    const card = $('#therapist').closest('.card');
    if (!showProblems(card, [[$('#therapist'), checkField('therapist', $('#therapist').value)]])) return;
    try { await api('api/settings', { method: 'PUT', body: { therapist: $('#therapist').value } }); await load(); toast('Saved.'); } catch (e) { refused(e, card, $('#therapist').closest('.add-row')); }
  });
  $$('input[name=theme]').forEach((r) => r.addEventListener('change', () => {
    try { if (r.value === 'auto') localStorage.removeItem('notes-theme'); else localStorage.setItem('notes-theme', r.value); } catch {}
    if (r.value === 'auto') delete document.documentElement.dataset.theme; else document.documentElement.dataset.theme = r.value;
  }));
  $('#lock2').addEventListener('click', () => signOut());
  $$('input[name=repeat]').forEach((r) => r.addEventListener('change', async () => {
    try { await api('api/settings', { method: 'PUT', body: { repeat_every: +r.value } }); await load(); toast(+r.value ? 'Sessions repeat. The next one is added for you.' : 'Sessions no longer repeat.'); } catch (e) { if (e.message !== 'signed out') toast(e.message); }
  }));
  const kb = (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
  const drawBackups = (r) => {
    const el = $('#backupList'); if (!el) return;
    el.hidden = false;
    el.innerHTML = `${r.backups.length ? `<ul class="list">${r.backups.map((b) => `<li><div class="body"><div class="txt">${esc(fmtDay(b.day, true))}</div><div class="meta">${esc(kb(b.size))} · <a href="api/backups/${encodeURIComponent(b.name)}" download>Download</a></div></div></li>`).join('')}</ul>` : '<p class="empty">No copies yet. The first is saved this evening.</p>'}
      <div class="row"><button class="btn" id="backupNow">Save a copy now</button></div>
      <p class="muted small">To bring one back, download it, then use "Restore from a backup".</p>`;
    $('#backupNow').addEventListener('click', async () => { try { drawBackups(await api('api/backups', { method: 'POST' })); toast('Saved a copy.'); } catch (e) { if (e.message !== 'signed out') toast(e.message); } });
  };
  if ($('#showBackups')) $('#showBackups').addEventListener('click', async () => { try { drawBackups(await api('api/backups')); } catch (e) { if (e.message !== 'signed out') toast(e.message); } });
  if ($('#remind')) $('#remind').addEventListener('change', async (e) => {
    try { await api('api/settings', { method: 'PUT', body: { remind: e.target.checked } }); S.settings.remind = e.target.checked; toast(e.target.checked ? 'You\'ll get an email the evening before a session.' : 'Reminders are off.'); }
    catch (err) { e.target.checked = !e.target.checked; if (err.message !== 'signed out') toast(err.message); }
  });
  const setting = async (e, body, msg) => { // a checkbox or choice that goes back if it couldn't be saved
    try { Object.assign(S.settings, await api('api/settings', { method: 'PUT', body })); delete S.settings.ok; if (msg) toast(msg); return true; }
    catch (err) { if (e && e.target.type === 'checkbox') e.target.checked = !e.target.checked; if (err.message !== 'signed out') toast(err.message); return false; }
  };
  if ($('#aiConnect')) {
    $('#aiConnect').addEventListener('change', async (e) => { await setting(e, { ai_connect: e.target.checked }, e.target.checked ? (S.settings.ai_scope === 'marked' ? 'On. A connected assistant can read what you mark for it.' : 'On. A connected assistant can read everything not private.') : 'Off. A connected assistant gets nothing.'); render(); });
    $('#aiWrite').addEventListener('change', (e) => setting(e, { ai_write: e.target.checked }, e.target.checked ? 'It can add entries when you ask.' : 'It can no longer add entries.'));
    $$('input[name=aiScope]').forEach((r) => r.addEventListener('change', async () => {
      if (r.value === 'all' && !confirm('Let a connected AI read every entry and session that is not marked "Keep private"?')) { renderSettings(); return; }
      await setting(null, { ai_scope: r.value }, r.value === 'all' ? 'It can read everything not private.' : 'It reads only what you mark.'); render();
    }));
    const TOOL = { get_overview: 'Looked at the overview', list_entries: 'Read entries', search: 'Searched', list_sessions: 'Read sessions', get_mood: 'Read moods', add_entry: 'Added an entry' };
    $('#showAiLog').addEventListener('click', async () => {
      try {
        const r = await api('api/ai-log'), el = $('#aiLog'); el.hidden = false;
        el.innerHTML = r.log.length ? `<ul class="list">${r.log.map((x) => `<li><div class="body"><div class="txt">${esc(TOOL[x.tool] || x.tool)}${x.ok ? '' : ' <span class="muted small">(refused or failed)</span>'}</div><div class="meta">${esc(fmtStamp(x.at))}</div></div></li>`).join('')}</ul><p class="muted small">The newest 30. Only what it did and when is kept, never what it asked or read.</p>` : '<p class="empty">Nothing yet.</p>';
      } catch (e) { if (e.message !== 'signed out') toast(e.message); }
    });
  }
  // tags of your own
  const saveTags = async (tags) => { if (await setting(null, { tags })) render(); };
  const addTag = async () => {
    const card = $('#tagNew').closest('.card'), row = $('#tagNew').closest('.add-row');
    if (!showProblems(card, [[$('#tagNew'), checkField('tag', $('#tagNew').value, { existing: allTags(), ownCount: S.settings.tags.length })]])) return;
    const t = $('#tagNew').value.toLowerCase().replace(/\s+/g, ' ').trim();
    const btn = $('#tagAdd'); btn.disabled = true;
    try { Object.assign(S.settings, await api('api/settings', { method: 'PUT', body: { tags: [...S.settings.tags, t] } })); delete S.settings.ok; render(); }
    catch (e) { if (e.status === 400) setFieldError($('#tagNew'), e.message); else refused(e, card, row); } // the server names this field only for tag rules
    finally { btn.disabled = false; }
  };
  $('#tagAdd').addEventListener('click', addTag);
  $('#tagNew').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); addTag(); } });
  $$('[data-untag]').forEach((b) => b.addEventListener('click', () => saveTags(S.settings.tags.filter((t) => t !== b.dataset.untag))));
  // recently deleted
  const drawTrash = async () => {
    let r; try { r = await api('api/trash'); } catch (e) { if (e.message !== 'signed out') toast(e.message); return; }
    const el = $('#trashList'); if (!el) return; el.hidden = false;
    el.innerHTML = r.items.length ? `<ul class="list">${r.items.map((x) => `<li data-trash="${x.id}"><div class="body"><div class="txt">${esc(x.text)}${x.long ? '…' : ''}</div><div class="meta">${x.created_at ? 'Written ' + esc(fmtStamp(x.created_at)) + ' · ' : ''}${x.days_left <= 1 ? 'removed for good tomorrow' : `${x.days_left} days left`}</div></div><button class="btn sm" data-act="untrash">Put back</button><button class="icon-btn" data-act="forever" title="Delete for good">Delete</button></li>`).join('')}</ul>
      <div class="row end"><button class="btn danger ghost sm" id="emptyTrash">Delete all for good</button></div>` : '<p class="empty">Nothing here.</p>';
    $$('[data-act=untrash]', el).forEach((b) => b.addEventListener('click', async () => { try { const x = await api(`api/trash/${b.closest('[data-trash]').dataset.trash}/restore`, { method: 'POST' }); await load(); toast(`Put back on ${fmtDay(dayOf(x.created_at))}.`); $('#showTrash').click(); } catch (e) { if (e.message !== 'signed out') toast(e.message); } }));
    $$('[data-act=forever]', el).forEach((b) => b.addEventListener('click', async () => { if (!confirm('Delete this entry for good? This cannot be undone.')) return; try { await api('api/trash/' + b.closest('[data-trash]').dataset.trash, { method: 'DELETE' }); drawTrash(); } catch (e) { if (e.message !== 'signed out') toast(e.message); } }));
    if ($('#emptyTrash')) $('#emptyTrash').addEventListener('click', async () => { if (!confirm('Delete everything here for good? This cannot be undone.')) return; try { await api('api/trash', { method: 'DELETE' }); drawTrash(); } catch (e) { if (e.message !== 'signed out') toast(e.message); } });
  };
  $('#showTrash').addEventListener('click', drawTrash);
  // keeping the draft on this device
  $('#draftOn').addEventListener('change', (e) => {
    try { if (e.target.checked) localStorage.setItem(DRAFT_ON, '1'); else { localStorage.removeItem(DRAFT_ON); dropDraft(); } } catch { e.target.checked = false; toast("This browser won't store it."); return; }
    keepDraft(); toast(e.target.checked ? 'On for this device.' : 'Off. Nothing you write is kept on this device.');
  });
  if ($('#testRemind')) $('#testRemind').addEventListener('click', async () => {
    try { const r = await api('api/remind/test', { method: 'POST' }); toast(`Sent to ${r.to}. Check your inbox.`); } catch (e) { if (e.message !== 'signed out') toast(e.message); }
  });
  $('#restoreFile').addEventListener('change', async (e) => {
    const f = e.target.files[0]; e.target.value = '';
    if (!f) return;
    if (f.size > 30e6) { toast('That file is too large to be a Notes backup.'); return; }
    let data;
    try { data = JSON.parse(await f.text()); } catch { toast("That file isn't a Notes backup."); return; }
    if (!confirm(`Restore from ${f.name}? Anything missing is added back; nothing already here changes.`)) return;
    try {
      const r = await api('api/import', { method: 'POST', body: data });
      const a = r.added, parts = [[a.notes, 'entry', 'entries'], [a.sessions, 'session'], [a.items, 'takeaway or homework', 'takeaways or homework'], [a.checkins, 'check-in'], [a.versions, 'summary version']].filter(([n]) => n).map(([n, one, many]) => `${n} ${n === 1 ? one : many || one + 's'}`);
      await load();
      toast(`${parts.length ? 'Added back ' + parts.join(', ') : 'Nothing was missing'}.${r.alreadyHere ? ` ${r.alreadyHere} already here.` : ''}${r.skippedBad ? ` ${r.skippedBad} unreadable skipped.` : ''}`);
    } catch (err) { if (err.message !== 'signed out') toast(err.message); }
  });
}

// ---------- toast ----------
let toastT;
function toast(msg, action) {
  const t = $('#toast'); t.textContent = msg;
  if (action) { const b = document.createElement('button'); b.className = 'toast-btn'; b.textContent = action.label; b.addEventListener('click', () => { t.hidden = true; action.run(); }); t.append(' ', b); }
  t.hidden = false; clearTimeout(toastT); toastT = setTimeout(() => { t.hidden = true; }, action ? UNDO_MS : 3200);
}

// ---------- delete with undo ----------
// A delete waits a few seconds so it can be undone; until then it is only hidden here. Signing out or leaving the app
// sends it right away. If the app is signed out first, it was never deleted and shows up again.
const UNDO_MS = 6000;
const doomed = new Map(); // 'note:3' -> { timer, commit }
function hideDoomed() {
  if (!S || !doomed.size) return;
  const keep = (kind) => (x) => !doomed.has(kind + ':' + x.id);
  const going = new Map([...S.notes, ...[...monthCache.values()].flat()].filter((x) => !keep('note')(x)).map((x) => [x.id, x]));
  for (const x of going.values()) { const d = dayOf(x.created_at); if (S.days[d] > 1) S.days[d]--; else delete S.days[d]; } // the calendar dot goes with it
  S.notes = S.notes.filter(keep('note'));
  for (const [k, v] of monthCache) monthCache.set(k, v.filter(keep('note')));
  S.onThisDay = S.onThisDay.map((g) => ({ ...g, notes: g.notes.filter(keep('note')) })).filter((g) => g.notes.length);
  S.items = S.items.filter(keep('item'));
  S.moods = S.moods.filter(keep('mood'));
}
async function deleteWithUndo(kind, id, path, msg) {
  await flushAll(); // the re-render below must not show older text than what was typed
  const key = kind + ':' + id;
  const commit = async () => {
    const d = doomed.get(key); if (!d) return;
    clearTimeout(d.timer); doomed.delete(key);
    try { await api(path, { method: 'DELETE' }); } catch (e) { if (e.message !== 'signed out' && e.status !== 404) toast(e.message); }
  };
  doomed.set(key, { timer: setTimeout(commit, UNDO_MS), commit });
  if (kind === 'note' && editingNote === id) editingNote = null;
  hideDoomed(); render();
  toast(msg, { label: 'Undo', run: () => { const d = doomed.get(key); if (!d) return; clearTimeout(d.timer); doomed.delete(key); load().then(() => toast('Restored.')).catch(() => {}); } });
}
const commitDeletes = () => Promise.all([...doomed.values()].map((d) => d.commit()));

// ---------- search (in what's already loaded; nothing is sent anywhere) ----------
const fold = (s) => String(s || '').toLowerCase().replace(/[’‘]/g, "'");
function marked(text, words) {
  const f = fold(text), hits = [];
  for (const w of words) for (let i = f.indexOf(w); i >= 0; i = f.indexOf(w, i + w.length)) hits.push([i, i + w.length]);
  hits.sort((a, b) => a[0] - b[0]);
  let out = '', pos = 0;
  for (const [a, b] of hits) { if (a < pos) continue; out += esc(text.slice(pos, a)) + '<mark>' + esc(text.slice(a, b)) + '</mark>'; pos = b; }
  return out + esc(text.slice(pos));
}
function clip(text, words, len = 180) { // the part around the first match
  const f = fold(text), at = Math.min(text.length, ...words.map((w) => f.indexOf(w)).filter((i) => i >= 0));
  const start = text.length > len ? Math.max(0, Math.min(at - 60, text.length - len)) : 0;
  return (start ? '…' : '') + marked(text.slice(start, start + len), words) + (start + len < text.length ? '…' : '');
}
// Entries are searched on the server (the app only holds the recent ones); sessions, homework and old check-ins in
// what is already loaded.
async function searchAll(query) {
  const words = [...new Set(fold(query).split(/\s+/).filter(Boolean))];
  if (!words.length) return null;
  const hit = (t) => { const f = fold(t); return words.every((w) => f.includes(w)); };
  const dayMs = (d) => dayDate(d).getTime();
  const found = (await api('api/search', { method: 'POST', body: { q: words.join(' ') } })).notes;
  const out = found.filter((n) => !doomed.has('note:' + n.id)).map((n) => ({ kind: 'Entry', text: n.text, t: n.created_at, when: fmtStamp(n.created_at), note: n }));
  for (const s of S.sessions) {
    if (hit(s.discussed)) out.push({ kind: 'What we discussed', text: s.discussed, t: dayMs(s.date), when: fmtDay(s.date), sid: s.id });
    if (hit(s.summary)) out.push({ kind: 'Summary for Shelbi', text: s.summary, t: dayMs(s.date), when: fmtDay(s.date), sid: s.id });
  }
  for (const i of S.items) if (hit(i.text)) { const s = sessionById(i.session_id); out.push({ kind: i.kind === 'homework' ? 'Homework' : 'Takeaway', text: i.text, t: s ? dayMs(s.date) : i.created_at, when: s ? fmtDay(s.date) : '', sid: i.session_id }); }
  for (const m of S.moods) if (m.note && hit(m.note)) out.push({ kind: `Check-in · ${m.score} ${MOOD[m.score]}`, text: m.note, t: dayMs(m.day), when: fmtDay(m.day), mood: m });
  return { words, results: out.sort((a, b) => b.t - a.t) };
}
function openSearch() {
  if (!S) return;
  $('#search').innerHTML = `<div class="prep-inner"><div class="bar"><button class="btn ghost" id="searchClose">‹ Back</button></div>
    <input type="search" id="q" placeholder="Search entries, sessions, homework" aria-label="Search" autocomplete="off" enterkeyhint="search">
    <div id="results" class="results" aria-live="polite"></div></div>`;
  $('#search').hidden = false; document.body.style.overflow = 'hidden';
  $('#searchClose').addEventListener('click', closeSearch);
  const q = $('#q'), box = $('#results');
  let shown = [];
  let seq = 0, wait = null;
  q.addEventListener('input', () => {
    clearTimeout(wait);
    const mine = ++seq;
    wait = setTimeout(async () => {
      let r;
      try { r = await searchAll(q.value); } catch (e) { if (e.message !== 'signed out' && mine === seq) box.innerHTML = `<p class="err">${esc(e.message)}</p>`; return; }
      if (mine !== seq || $('#search').hidden) return; // a newer search has started
      if (!r) { box.innerHTML = ''; shown = []; return; }
      shown = r.results.slice(0, 100);
      box.innerHTML = `<p class="muted small" id="resultCount">${r.results.length ? `${r.results.length} result${r.results.length === 1 ? '' : 's'}${r.results.length > 100 ? ', showing the newest 100' : ''}` : 'Nothing found.'}</p>` +
        shown.map((x, i) => `<button class="result" data-r="${i}"><span class="meta">${esc(x.kind)}${x.when ? ' · ' + esc(x.when) : ''}</span><span class="txt">${clip(x.text, r.words)}</span></button>`).join('');
    }, 250);
  });
  box.addEventListener('click', (e) => {
    const b = e.target.closest('[data-r]'); if (!b) return;
    const x = shown[+b.dataset.r];
    closeSearch();
    if (x.sid != null && sessionById(x.sid)) { openSessionId = x.sid; renderSessions(); go('sessions'); return; }
    if (x.mood) return x.mood.session_id && sessionById(x.mood.session_id) ? (openSessionId = x.mood.session_id, renderSessions(), go('sessions')) : openDay(x.mood.day);
    openDay(dayOf(x.note.created_at), x.note.id);
  });
  q.focus();
}
function closeSearch() { $('#search').hidden = true; $('#search').innerHTML = ''; if ($('#prep').hidden) document.body.style.overflow = ''; }
$('#searchBtn').addEventListener('click', async () => { await flushAll(); openSearch(); });

// ---------- boot ----------
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
load().catch((e) => { if (e.message !== 'signed out') showLogin("Couldn't reach the server. Check your connection."); });
