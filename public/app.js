'use strict';
// Notes client. All data comes from /api (same origin, cookie session). Nothing is stored on the device
// except the light/dark theme choice. (A passkey lives in the phone's own password manager, not in this app.)
const TZ = 'America/Chicago';
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const LOCK_SVG = '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/></svg>';
const AI_POLICY = 'https://developers.cloudflare.com/workers-ai/platform/data-usage/';
let S = null;                 // last /api/state
let tab = 'home';
let openSessionId = null;     // session detail being viewed
let editingNote = null;       // note id being edited inline
let keepSignedIn = false;
let idleTimer = null;
const exclusions = new Map(); // session id -> Set of keys left out of the next AI draft ('d', 'i:<id>', 'n:<id>')
const tones = new Map();      // session id -> tone
const drafts = new Map();     // unsent text in check-in / prompt boxes, kept across re-renders (memory only)
let homeMood = null;          // score picked on Home but not saved yet
let insightRange = 30;        // days shown in the mood chart (0 = all)
const MOOD = ['', 'Rough', 'Low', 'Okay', 'Good', 'Great'];
const MOOD_TAGS = ['sleep', 'work', 'family', 'relationship', 'health', 'money', 'friends', 'exercise']; // same list as src/logic.js
const cap = (s) => s[0].toUpperCase() + s.slice(1);
const UNSAVED = 'You were signed out. Sign in again and what you were typing will be saved.';
const PROMPTS = {
  before: [['weigh', "What's weighing on me this week?"], ['want', 'What do I want from this session?'], ['avoid', "Anything I've been putting off bringing up?"]],
  after: [['stuck', 'What stuck with me?'], ['try', 'What will I try before next time?'], ['remember', 'Anything else I want to remember?']],
};

// ---------- API ----------
async function api(path, { method = 'GET', body } = {}) {
  const opt = { method, credentials: 'same-origin', headers: {} };
  if (method !== 'GET') { opt.headers['x-notes'] = '1'; opt.headers['content-type'] = 'application/json'; opt.body = JSON.stringify(body || {}); }
  let res;
  try { res = await fetch(path, opt); } catch { throw new Error("Couldn't reach the server. Check your connection."); }
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && path !== '/api/login') { showLogin(S ? 'You were signed out. Please sign in again.' : '', true); throw new Error('signed out'); }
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
      if (e.message === 'signed out') { if (pending === null) { pending = v; savers.add(api_); } $('#loginErr').textContent = UNSAVED; return; }
      status('Not saved'); toast(e.message);
    });
    const c = chain; inflight.add(c); c.finally(() => inflight.delete(c));
    return chain;
  };
  const api_ = { push(v) { pending = v; status('…'); clearTimeout(t); t = setTimeout(run, delay); savers.add(api_); }, flush: run };
  return api_;
}
// Waits for pending and in-flight saves, so a re-render never shows (and then re-saves) text older than what was typed.
const flushAll = () => Promise.all([...[...savers].map((s) => s.flush()), ...inflight]);

// ---------- login / lock ----------
// keep: signed out by the server, or saves still waiting. Unsaved text, the composer and where you were stay in memory
// (never on the device) and are saved after you sign back in. A lock with everything saved clears all of it.
function wipe(keep) {
  S = null;
  for (const id of ['home', 'sessions', 'insights', 'settings']) $('#tab-' + id).innerHTML = '';
  $('#weekList').innerHTML = '';
  closePrep(); closeSearch();
  for (const d of doomed.values()) clearTimeout(d.timer);
  doomed.clear(); // not deleted on the server yet, so they come back
  if (keep) return;
  openSessionId = null; editingNote = null; exclusions.clear(); drafts.clear(); homeMood = null;
  $('#compose').value = ''; $('#composeStar').checked = false; $('#composePrivate').checked = false; $('#composeStatus').textContent = '';
  composeId = null;
}
function showLogin(msg, keep) {
  wipe(keep || savers.size > 0);
  $('#app').hidden = true;
  document.body.className = 'out';
  $('#login').hidden = false;
  $('#password').value = '';
  $('#loginErr').textContent = savers.size ? UNSAVED : msg || '';
  clearTimeout(idleTimer);
  showPasskeyButton();
}
$('#loginForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('#loginErr').textContent = '';
  $('#loginBtn').disabled = true;
  try {
    const r = await api('/api/login', { method: 'POST', body: { password: $('#password').value, keep: $('#keep').checked } });
    keepSignedIn = r.keep;
    $('#password').value = '';
    await load();
  } catch (err) { $('#loginErr').textContent = err.message; }
  finally { $('#loginBtn').disabled = false; }
});
async function lock(msg = 'Locked.') {
  await flushAll().catch(() => {});
  await commitDeletes();
  try { await api('/api/logout', { method: 'POST' }); } catch {}
  showLogin(msg);
}
$('#lockBtn').addEventListener('click', () => lock());
function bumpIdle() {
  clearTimeout(idleTimer);
  if (S && !keepSignedIn) idleTimer = setTimeout(() => lock('Signed out after 30 minutes of inactivity.'), 30 * 60e3);
}
for (const ev of ['pointerdown', 'keydown']) addEventListener(ev, bumpIdle, { passive: true });
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') { flushAll().catch(() => {}); commitDeletes(); return; }
  const a = document.activeElement;
  if (S && !(a && (a.tagName === 'TEXTAREA' || a.tagName === 'INPUT'))) load().catch(() => {});
});

// ---------- load + render ----------
let loadSeq = 0;
async function load() {
  await flushAll();
  const seq = ++loadSeq;
  const [st, me] = await Promise.all([api('/api/state'), api('/api/me')]);
  if (seq !== loadSeq) return; // a newer load started meanwhile (two quick taps); let that one draw
  keepSignedIn = me.keep;
  S = st;
  hideDoomed();
  document.body.className = 'in';
  $('#login').hidden = true; $('#app').hidden = false;
  render();
  bumpIdle();
}
function render() { renderHome(); renderWeek(); renderSessions(); renderInsights(); renderSettings(); }
const sessionById = (id) => S.sessions.find((s) => s.id === id);
const openHomework = () => S.items.filter((i) => i.kind === 'homework' && !i.done);

function go(t) {
  tab = t;
  $$('#tabs button').forEach((x) => x.classList.toggle('on', x.dataset.tab === t));
  $$('.tab').forEach((el) => { el.hidden = el.id !== 'tab-' + t; });
  scrollTo(0, 0);
}
$$('#tabs button').forEach((b) => b.addEventListener('click', async () => {
  await flushAll();
  if (b.dataset.tab === 'sessions' && tab === 'sessions') { openSessionId = null; renderSessions(); }
  go(b.dataset.tab);
}));

function greeting() {
  const h = +hourFmt.format(new Date());
  return h < 5 ? 'Hello' : h < 12 ? 'Good morning' : h < 17 ? 'Good afternoon' : 'Good evening';
}
function renderHome() {
  const w = S.week, hw = openHomework();
  const starred = [...w.fresh, ...w.carried].filter((n) => n.starred);
  const openCount = w.fresh.length + w.carried.length;
  const next = w.nextSession;
  const therapist = S.settings.therapist;
  const st = S.insights.streak;
  const todays = S.moods.filter((m) => m.day === S.today);
  const soon = next && dayDiff(next.date, S.today) >= 0 && dayDiff(next.date, S.today) <= 1;
  const prepNudge = soon && !S.moods.some((m) => m.session_id === next.id && m.phase === 'before');
  $('#tab-home').innerHTML = `
    <div class="hello"><h2>${greeting()}, David</h2>
      <p class="muted" id="nextLine">${next ? `Next session: ${esc(fmtDay(next.date, true))}${therapist ? ` with ${esc(therapist)}` : ''}` : 'No upcoming session yet.'}</p></div>
    ${!st.checkedInToday ? `<div class="nudge" id="nudgeCheckin"><p>Check in today${st.current && !st.today ? ` <span class="muted small">and keep your ${st.current}-day streak going</span>` : ''}</p><button class="btn sm" id="nudgeCheckinBtn">Check in</button></div>` : ''}
    ${prepNudge ? `<div class="nudge" id="nudgePrep"><p>Your session is ${dayDiff(next.date, S.today) === 0 ? 'today' : 'tomorrow'}. <span class="muted small">A few questions can help you get ready.</span></p><button class="btn sm" id="nudgePrepBtn">Get ready</button></div>` : ''}
    <div class="actions">
      <button class="btn primary big" id="homeAdd">Add a note</button>
      <button class="btn big" id="homePrep">Next session prep</button>
    </div>
    <div class="card" id="checkinCard"><div class="row-sb"><h3>How are you today?</h3>${st.current ? `<span class="streak" id="streak">${st.current}-day streak</span>` : ''}</div>
      ${todays.length ? `<p class="mood-today muted small" id="moodToday">Today: ${todays.map((m) => `${m.score} · ${MOOD[m.score]}${m.phase ? ` (${m.phase} session)` : ''}`).join('; ')}</p>` : '<p class="mood-today muted small">Tap a number. A one-line note is optional.</p>'}
      ${moodButtons(homeMood, 'mood')}
      <div class="tags" role="group" aria-label="Tags (optional)">${MOOD_TAGS.map((t) => `<label class="pill sm"><input type="checkbox" data-tag="${t}" data-draft="home:tag:${t}"> <span>${cap(t)}</span></label>`).join('')}</div>
      <div class="add-row"><input type="text" id="moodNote" data-draft="home:moodNote" maxlength="200" enterkeyhint="done" placeholder="One line about it (optional)" aria-label="Check-in note"><button class="btn primary" id="moodSave" ${homeMood ? '' : 'disabled'}>Save</button></div>
      <label class="check small"><input type="checkbox" id="moodPrivate" data-draft="home:moodPrivate"> Keep private (left off the prep sheet)</label>
    </div>
    <div class="home-grid">
      <div class="card"><div class="row-sb"><h3>Homework</h3><span class="muted small">${hw.length} open</span></div>
        ${hw.length ? `<ul class="list" id="homeHw">${hw.map((i) => hwLi(i, true)).join('')}</ul>` : '<p class="empty">Nothing open. Homework from a session shows here until you check it off.</p>'}
      </div>
      <div class="card"><div class="row-sb"><h3>Bring to session</h3><span class="muted small">${openCount} open topic${openCount === 1 ? '' : 's'}</span></div>
        ${starred.length ? `<ul class="list" id="homeStarred">${starred.map((n) => `<li><span class="tag starred" aria-hidden="true">★</span><div class="body"><div class="txt">${esc(n.text)}</div><div class="meta">${esc(fmtStamp(n.created_at))}${n.private ? ' <span class="tag priv">private</span>' : ''}</div></div></li>`).join('')}</ul>` : `<p class="empty">No starred topics yet. Star a note in This week to bring it up.</p>`}
        <button class="btn ghost sm" id="homeWeek">Open this week</button>
      </div>
    </div>`;
  $('#homeAdd').addEventListener('click', () => { go('week'); $('#compose').focus(); });
  $('#homePrep').addEventListener('click', openPrep);
  $('#homeWeek').addEventListener('click', () => go('week'));
  bindHw($('#tab-home'));
  const home = $('#tab-home');
  bindDrafts(home);
  if ($('#nudgeCheckinBtn')) $('#nudgeCheckinBtn').addEventListener('click', () => { $('#checkinCard').scrollIntoView({ block: 'center' }); const b = $('#checkinCard [data-mood]'); if (b) b.focus(); });
  if ($('#nudgePrepBtn')) $('#nudgePrepBtn').addEventListener('click', () => { openSessionId = next.id; renderSessions(); go('sessions'); const c = $('#beforeCard'); if (c) c.scrollIntoView({ block: 'start' }); });
  $$('[data-mood]', home).forEach((b) => b.addEventListener('click', () => {
    homeMood = +b.dataset.mood;
    $$('[data-mood]', home).forEach((x) => { x.classList.toggle('on', x === b); x.setAttribute('aria-pressed', x === b); });
    $('#moodSave').disabled = false;
  }));
  const save = async () => {
    if (!homeMood) { toast('Tap a number from 1 to 5 first.'); return; }
    $('#moodSave').disabled = true;
    try {
      const tags = $$('[data-tag]', home).filter((c) => c.checked).map((c) => c.dataset.tag);
      await api('/api/moods', { method: 'POST', body: { score: homeMood, note: $('#moodNote').value, private: $('#moodPrivate').checked, tags } });
      homeMood = null; drafts.delete('home:moodNote'); drafts.delete('home:moodPrivate'); for (const t of MOOD_TAGS) drafts.delete('home:tag:' + t);
      toast('Checked in.');
      await load();
    } catch (e) { if (e.message !== 'signed out') toast(e.message); const b = $('#moodSave'); if (b) b.disabled = false; }
  };
  $('#moodSave').addEventListener('click', save);
  $('#moodNote').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); save(); } });
}
function moodButtons(sel, attr, compact) {
  return `<div class="moods${compact ? ' compact' : ''}" role="group" aria-label="Mood from 1 (rough) to 5 (great)">${[1, 2, 3, 4, 5].map((n) => `<button type="button" data-${attr}="${n}" class="${sel === n ? 'on' : ''}" aria-pressed="${sel === n}" aria-label="${n}, ${MOOD[n]}"><b>${n}</b><span>${MOOD[n]}</span></button>`).join('')}</div>`;
}
// Text typed into check-in and prompt boxes, and their "keep private" boxes, survive re-renders (kept in memory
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
    try { await api('/api/items/' + id, { method: 'PUT', body: { done: cb.checked } }); toast(cb.checked ? 'Nice work. Marked done.' : 'Marked not done.'); await load(); } catch (e) { cb.checked = !cb.checked; toast(e.message); }
  }));
}

// ---------- This week ----------
function noteCard(n) {
  const covered = !!n.covered_at, s = n.covered_session_id && sessionById(n.covered_session_id);
  const editing = editingNote === n.id;
  return `<div class="note-card ${n.starred && !covered ? 'starred' : ''} ${covered ? 'covered' : ''}" data-note="${n.id}">
    <button class="cover-btn ${covered ? 'on' : ''}" data-act="cover" aria-pressed="${covered}" aria-label="${covered ? 'Mark as not covered' : 'Mark as covered'}" title="${covered ? 'Covered' : 'Check off when covered'}">✓</button>
    <div class="body">
      ${editing ? `<textarea class="edit" rows="3" maxlength="4000" aria-label="Edit note">${esc(n.text)}</textarea>` : `<div class="txt">${esc(n.text)}</div>`}
      <div class="meta">Added ${esc(fmtStamp(n.created_at))}${n.updated_at - n.created_at > 120e3 ? ' · edited' : ''}${covered ? ` · Covered ${s ? 'in ' + esc(fmtDay(s.date)) + ' session' : esc(fmtStamp(n.covered_at))}` : ''}${n.private ? ' <span class="tag priv">private</span>' : ''}</div>
      <div class="tools">
        ${editing ? '<span class="saved muted small" data-status></span>' : ''}
        <button class="icon-btn star ${n.starred ? 'on' : ''}" data-act="star" aria-pressed="${!!n.starred}" title="Bring to session">${n.starred ? '★' : '☆'}<span class="small">&nbsp;Star</span></button>
        <button class="icon-btn priv ${n.private ? 'on' : ''}" data-act="private" aria-pressed="${!!n.private}" title="Keep private: never sent to the AI draft or shown on the prep sheet">${LOCK_SVG}<span class="small">&nbsp;Private</span></button>
        <button class="icon-btn" data-act="edit">${editing ? 'Done' : 'Edit'}</button>
        <button class="icon-btn" data-act="delete" title="Delete">Delete</button>
      </div>
    </div></div>`;
}
function renderWeek() {
  const w = S.week;
  const since = w.lastSession ? `since your ${esc(fmtDay(w.lastSession.date))} session` : 'this week';
  const sec = (title, sub, notes, empty, id) => `<div class="section-h"><h3>${title}</h3><span class="muted small">${sub}</span></div>
    <div id="${id}">${notes.length ? notes.map(noteCard).join('') : `<p class="empty">${empty}</p>`}</div>`;
  $('#weekList').innerHTML =
    sec('New', since, w.fresh, 'Nothing new yet. Add a note above any time.', 'wkFresh') +
    (w.carried.length ? sec('Carried over', 'still open from before', w.carried, '', 'wkCarried') : '') +
    (w.covered.length ? sec('Covered', w.lastSession ? 'since the last session' : 'recently', w.covered, '', 'wkCovered') : '');
  $$('#weekList [data-note]').forEach(bindNote);
}
function bindNote(card) {
  const id = +card.dataset.note;
  const n = () => S && S.notes.find((x) => x.id === id);
  const put = async (body, msg) => { try { await api('/api/notes/' + id, { method: 'PUT', body }); if (msg) toast(msg); await load(); } catch (e) { toast(e.message); } };
  card.querySelector('[data-act=cover]').addEventListener('click', () => put({ covered: !n().covered_at }, n().covered_at ? 'Moved back to open.' : 'Checked off.'));
  card.querySelector('[data-act=star]').addEventListener('click', () => put({ starred: !n().starred }));
  card.querySelector('[data-act=private]').addEventListener('click', () => put({ private: !n().private }, n().private ? 'No longer private.' : 'Private: left out of AI drafts and the prep sheet.'));
  card.querySelector('[data-act=delete]').addEventListener('click', () => deleteWithUndo('note', id, '/api/notes/' + id, 'Note deleted.'));
  const ta = card.querySelector('textarea.edit');
  card.querySelector('[data-act=edit]').addEventListener('click', async () => {
    if (editingNote === id) { editingNote = null; await flushAll(); await load(); }
    else { await flushAll(); editingNote = id; renderWeek(); const t = $(`[data-note="${id}"] textarea`); t.focus(); t.setSelectionRange(t.value.length, t.value.length); }
  });
  if (ta) {
    const saver = autosaver(async (text) => { if (!text.trim()) return 'Empty, not saved'; await api('/api/notes/' + id, { method: 'PUT', body: { text } }); const x = n(); if (x) x.text = text.trim(); }, () => card.querySelector('[data-status]'));
    ta.addEventListener('input', () => saver.push(ta.value));
  }
}

// composer: autosaves as you type (creates the note on the first pause, then updates it; clearing the box deletes it)
let composeId = null;
const composeSaver = autosaver(async (text) => {
  text = text.trim();
  if (!text) { if (composeId != null) { await api('/api/notes/' + composeId, { method: 'DELETE' }); composeId = null; } return; }
  if (composeId == null) { const r = await api('/api/notes', { method: 'POST', body: { text, starred: $('#composeStar').checked, private: $('#composePrivate').checked } }); composeId = r.id; }
  else await api('/api/notes/' + composeId, { method: 'PUT', body: { text } });
}, $('#composeStatus'), 1200);
$('#compose').addEventListener('input', () => composeSaver.push($('#compose').value));
for (const [el, key] of [['#composeStar', 'starred'], ['#composePrivate', 'private']]) {
  $(el).addEventListener('change', async () => { await composeSaver.flush(); if (composeId != null) api('/api/notes/' + composeId, { method: 'PUT', body: { [key]: $(el).checked } }).catch((e) => toast(e.message)); });
}
$('#composeAdd').addEventListener('click', async () => {
  const text = $('#compose').value.trim();
  if (!text) {
    if (composeId != null) { composeSaver.push(''); await composeSaver.flush(); await load().catch(() => {}); } // drop the autosaved note
    $('#compose').focus(); toast('Write something first.'); return;
  }
  $('#composeAdd').disabled = true;
  try {
    composeSaver.push($('#compose').value); await composeSaver.flush();
    if (composeId == null) throw new Error('Not saved. Please try again.');
    composeId = null; $('#compose').value = ''; $('#composeStar').checked = false; $('#composePrivate').checked = false; $('#composeStatus').textContent = '';
    toast('Note added.');
    await load();
  } catch (e) { if (e.message !== 'signed out') toast(e.message); } finally { $('#composeAdd').disabled = false; }
});

// ---------- Sessions ----------
function renderSessions() {
  const el = $('#tab-sessions');
  if (openSessionId && sessionById(openSessionId)) return renderSession(el, sessionById(openSessionId));
  openSessionId = null;
  const items = (sid) => S.items.filter((i) => i.session_id === sid);
  el.innerHTML = `<div class="narrow">
    <div class="row-sb"><h2>Sessions</h2><button class="btn" id="sessPrep">Prep sheet</button></div>
    <div class="card"><h3>New session</h3><div class="add-row"><input type="date" id="newDate" value="${S.today}" aria-label="Session date"><button class="btn primary" id="newSess">Create</button></div>
      <p class="muted small">Make one for an upcoming appointment, or right after a session to write it up.</p></div>
    ${S.sessions.length ? S.sessions.map((s) => {
      const it = items(s.id), tk = it.filter((i) => i.kind === 'takeaway').length, hw = it.filter((i) => i.kind === 'homework'), open = hw.filter((i) => !i.done).length;
      const bits = [s.discussed.trim() ? 'notes written' : dayDiff(s.date, S.today) > 0 ? 'upcoming' : 'not written yet', tk ? `${tk} takeaway${tk === 1 ? '' : 's'}` : '', hw.length ? `${hw.length} homework (${open} open)` : '', s.summary.trim() ? 'summary saved' : '', moodPair(s.id)].filter(Boolean);
      return `<button class="sess-item" data-sess="${s.id}"><span><span class="d">${esc(fmtDay(s.date, true))}</span><br><span class="muted small">${esc(bits.join(' · '))}</span></span><span aria-hidden="true">›</span></button>`;
    }).join('') : '<p class="empty">No sessions yet.</p>'}</div>`;
  $('#sessPrep').addEventListener('click', openPrep);
  $('#newSess').addEventListener('click', async () => {
    try { const r = await api('/api/sessions', { method: 'POST', body: { date: $('#newDate').value } }); openSessionId = r.id; await load(); toast('Session created.'); } catch (e) { toast(e.message); }
  });
  $$('[data-sess]', el).forEach((b) => b.addEventListener('click', () => { openSessionId = +b.dataset.sess; renderSessions(); scrollTo(0, 0); }));
}

const phaseMood = (sid, ph) => { const x = S.moods.filter((m) => m.session_id === sid && m.phase === ph).at(-1); return x ? x.score : null; };
function moodPair(sid) {
  const b = phaseMood(sid, 'before'), a = phaseMood(sid, 'after');
  return b == null && a == null ? '' : `mood ${b ?? '–'} → ${a ?? '–'}`;
}
function promptBlock(sid, phase) {
  return PROMPTS[phase].map(([key, q]) => `<div class="prompt"><label for="pr-${phase}-${key}">${esc(q)}</label>
    <textarea id="pr-${phase}-${key}" rows="2" maxlength="${phase === 'before' ? 4000 : 1000}" data-draft="${sid}:${phase}:${key}"></textarea>
    <div class="row">${phase === 'before'
      ? `<button class="btn sm" data-prompt="${key}" data-kind="topic">Add as topic</button>`
      : `<button class="btn sm" data-prompt="${key}" data-kind="takeaway">Add as takeaway</button><button class="btn sm" data-prompt="${key}" data-kind="homework">Add as homework</button>`}</div></div>`).join('');
}
function renderSession(el, s) {
  const mine = S.items.filter((i) => i.session_id === s.id);
  const takeaways = mine.filter((i) => i.kind === 'takeaway'), homework = mine.filter((i) => i.kind === 'homework');
  const coveredHere = S.notes.filter((n) => n.covered_session_id === s.id);
  const openNotes = S.notes.filter((n) => !n.covered_at).sort((a, b) => (b.starred - a.starred) || (a.created_at - b.created_at));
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
    ...coveredHere.map((n) => inc('n:' + n.id, 'Topic: ' + short(n.text), n.private)),
    s.discussed.trim() ? inc('d', 'What we discussed', s.discussed_private) : '',
    ...takeaways.map((i) => inc('i:' + i.id, 'Takeaway: ' + short(i.text), i.private)),
    ...homework.map((i) => inc('i:' + i.id, 'Homework: ' + short(i.text), i.private)),
  ].filter(Boolean);
  el.innerHTML = `<div class="narrow">
    <button class="btn ghost sm" id="backSess">‹ All sessions</button>
    <h2 class="mt">${esc(fmtDay(s.date, true))}</h2>
    ${therapist ? `<p class="muted">Session with ${esc(therapist)}</p>` : ''}
    <div class="card"><label class="field m0"><span>Date</span><input type="date" id="sessDate" value="${s.date}"></label></div>

    <div class="card" id="beforeCard"><h3>Before the session</h3>
      <p class="muted small">How are you going in? Answer what helps, then tap once to turn an answer into a starred topic in This week.</p>
      <div class="sub">Mood going in</div>${moodButtons(phaseMood(s.id, 'before'), 'before', true)}
      ${promptBlock(s.id, 'before')}
      <label class="check small"><input type="checkbox" id="beforePrivate" data-draft="${s.id}:before:private"> Keep added topics private</label>
    </div>

    <div class="card"><h3>Topics covered</h3><p class="muted small">Check off what you talked about. Unchecked topics stay open and carry over.</p>
      ${coveredHere.length + openNotes.length ? `<ul class="list" id="sessTopics">${[...coveredHere, ...openNotes].map((n) => `<li><input type="checkbox" class="cb" data-topic="${n.id}" ${n.covered_session_id === s.id ? 'checked' : ''} aria-label="Covered in this session"><div class="body"><div class="txt">${n.starred ? '<span class="tag starred">★</span> ' : ''}${esc(n.text)}</div>${n.private ? '<div class="meta"><span class="tag priv">private</span></div>' : ''}</div></li>`).join('')}</ul>` : '<p class="empty">No open topics. Add notes in This week.</p>'}
    </div>

    <div class="card"><div class="row-sb"><label class="h3" for="discussed">What we discussed</label><span class="saved muted small" id="discStatus"></span></div>
      <textarea id="discussed" rows="7" maxlength="20000" placeholder="What came up, in your own words…">${esc(s.discussed)}</textarea>
      <label class="check small"><input type="checkbox" id="discPrivate" ${s.discussed_private ? 'checked' : ''}> Keep private (never sent to the AI draft)</label>
    </div>

    <div class="card" id="afterCard"><h3>After the session</h3>
      <p class="muted small">How do you feel now? Tap once to turn an answer into a takeaway or homework below.</p>
      <div class="sub">Mood coming out</div>${moodButtons(phaseMood(s.id, 'after'), 'after', true)}
      ${promptBlock(s.id, 'after')}
      <label class="check small"><input type="checkbox" id="afterPrivate" data-draft="${s.id}:after:private"> Keep added items private</label>
    </div>

    <div class="card"><h3>Key takeaways</h3>
      ${takeaways.length ? `<ul class="list" id="tkList">${takeaways.map(itemLi).join('')}</ul>` : '<p class="empty">None yet.</p>'}
      <div class="add-row"><input type="text" id="tkNew" maxlength="1000" placeholder="Add a takeaway"><button class="btn" id="tkAdd">Add</button></div>
    </div>

    <div class="card"><h3>Homework and goals</h3><p class="muted small">Open homework stays on your home screen until you check it off.</p>
      ${homework.length ? `<ul class="list" id="hwList">${homework.map(itemLi).join('')}</ul>` : '<p class="empty">None yet.</p>'}
      <div class="add-row"><input type="text" id="hwNew" maxlength="1000" placeholder="Add homework or a goal"><button class="btn" id="hwAdd">Add</button></div>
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
  const putS = (body) => api('/api/sessions/' + sid, { method: 'PUT', body });
  $('#backSess').addEventListener('click', async () => { await flushAll(); openSessionId = null; renderSessions(); scrollTo(0, 0); });
  $('#sessDate').addEventListener('change', async (e) => { if (!e.target.value) return; try { await putS({ date: e.target.value }); await load(); toast('Date updated.'); } catch (err) { toast(err.message); } });
  $$('[data-topic]', el).forEach((cb) => cb.addEventListener('change', async () => {
    try { await api('/api/notes/' + cb.dataset.topic, { method: 'PUT', body: cb.checked ? { covered: true, session_id: sid } : { covered: false } }); await load(); } catch (e) { cb.checked = !cb.checked; toast(e.message); }
  }));
  const disc = autosaver(async (v) => { await putS({ discussed: v }); const x = S && sessionById(sid); if (x) x.discussed = v; }, $('#discStatus'));
  $('#discussed').addEventListener('input', (e) => disc.push(e.target.value));
  $('#discussed').addEventListener('blur', async () => { await disc.flush(); });
  $('#discPrivate').addEventListener('change', async (e) => { await disc.flush(); try { await putS({ discussed_private: e.target.checked }); await load(); } catch (err) { toast(err.message); } });
  const addItem = async (kind, input) => {
    const text = input.value.trim(); if (!text) { input.focus(); return; }
    try { await api(`/api/sessions/${sid}/items`, { method: 'POST', body: { kind, text } }); await load(); const again = $(kind === 'homework' ? '#hwNew' : '#tkNew'); if (again) again.focus(); } catch (e) { toast(e.message); }
  };
  for (const [k, inp, btn] of [['takeaway', '#tkNew', '#tkAdd'], ['homework', '#hwNew', '#hwAdd']]) {
    $(btn).addEventListener('click', () => addItem(k, $(inp)));
    $(inp).addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); addItem(k, $(inp)); } });
  }
  bindHw(el);
  bindDrafts(el);
  for (const ph of ['before', 'after']) $$(`[data-${ph}]`, el).forEach((b) => b.addEventListener('click', async () => {
    try { await api('/api/moods', { method: 'POST', body: { score: +b.dataset[ph], phase: ph, session_id: sid } }); toast(`Mood ${ph} the session saved.`); await load(); } catch (e) { if (e.message !== 'signed out') toast(e.message); }
  }));
  $$('[data-prompt]', el).forEach((b) => b.addEventListener('click', async () => {
    const box = b.closest('.prompt').querySelector('textarea'), text = box.value.trim(), kind = b.dataset.kind;
    if (!text) { box.focus(); toast('Write an answer first.'); return; }
    b.disabled = true;
    try {
      if (kind === 'topic') await api('/api/notes', { method: 'POST', body: { text, starred: true, private: $('#beforePrivate').checked } });
      else await api(`/api/sessions/${sid}/items`, { method: 'POST', body: { kind, text, private: $('#afterPrivate').checked } });
      drafts.delete(box.dataset.draft);
      toast(kind === 'topic' ? 'Added to This week as a starred topic.' : kind === 'takeaway' ? 'Added as a takeaway.' : 'Added as homework. It shows on Home until done.');
      await load();
    } catch (e) { b.disabled = false; if (e.message !== 'signed out') toast(e.message); }
  }));
  $$('[data-item]', el).forEach((li) => {
    const id = +li.dataset.item, it = S.items.find((x) => x.id === id);
    li.querySelector('[data-act=private]').addEventListener('click', async () => { try { await api('/api/items/' + id, { method: 'PUT', body: { private: !it.private } }); await load(); } catch (e) { toast(e.message); } });
    li.querySelector('[data-act=del]').addEventListener('click', () => deleteWithUndo('item', id, '/api/items/' + id, 'Deleted.'));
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
    try { ({ versions } = await api(`/api/sessions/${sid}/versions`)); } catch (e) { if (e.message !== 'signed out') box.textContent = e.message; return; }
    box.innerHTML = versions.length
      ? `<ul class="list">${versions.map((v) => `<li data-ver="${v.id}"><div class="body"><div class="meta">${esc(fmtStamp(v.created_at))}${v.tone ? ' · ' + esc(v.tone) : ''}</div><div class="txt ver-txt">${esc(v.text)}</div></div><button class="btn sm" data-act="restore">Use this</button></li>`).join('')}</ul>`
      : '<p class="empty">None yet. When a new draft replaces your summary, the one it replaced is kept here (the last 10).</p>';
    $$('[data-act=restore]', box).forEach((b) => b.addEventListener('click', async () => {
      await sum.flush();
      try {
        const r = await api(`/api/sessions/${sid}/versions/${b.closest('[data-ver]').dataset.ver}/restore`, { method: 'POST' });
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
      const r = await api(`/api/sessions/${sid}/draft`, { method: 'POST', body: { tone: t, exclude } });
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
    try { await api('/api/sessions/' + sid, { method: 'DELETE' }); openSessionId = null; await load(); toast('Session deleted.'); } catch (e) { toast(e.message); }
  });
}

// ---------- prep sheet ----------
async function openPrep() {
  await flushAll();
  let p;
  try { p = await api('/api/prep'); } catch (e) { if (e.message !== 'signed out') toast(e.message); return; }
  const li = (n) => `<li>${esc(n.text)}</li>`;
  $('#prep').innerHTML = `<div class="prep-inner">
    <div class="bar"><button class="btn ghost" id="prepClose">‹ Back</button><button class="btn" id="prepPrint">Print</button></div>
    <h1>Session prep</h1>
    <p class="muted">${p.next ? `Next session: ${esc(fmtDay(p.next.date, true))}` : 'Next session'}${p.therapist ? ` · with ${esc(p.therapist)}` : ''}</p>
    <h3>Bring to session</h3>${p.starred.length ? `<ol id="prepStarred">${p.starred.map(li).join('')}</ol>` : '<p class="empty">Nothing starred.</p>'}
    <h3>Other open topics</h3>${p.open.length ? `<ul id="prepOpen">${p.open.map(li).join('')}</ul>` : '<p class="empty">None.</p>'}
    <h3>Homework in progress</h3>${p.homework.length ? `<ul id="prepHw">${p.homework.map((h) => `<li>${esc(h.text)}${h.from ? ` <span class="muted small">(from ${esc(fmtDay(h.from))})</span>` : ''}</li>`).join('')}</ul>` : '<p class="empty">None open.</p>'}
    ${p.mood && p.mood.n ? `<h3>Mood ${p.mood.since ? 'since the last session' : 'this past week'}</h3><p id="prepMood">Average ${p.mood.avg} of 5 over ${p.mood.n} check-in${p.mood.n === 1 ? '' : 's'} (low ${p.mood.low}, high ${p.mood.high}).</p>${p.mood.notes.length ? `<ul id="prepMoodNotes">${p.mood.notes.map((m) => `<li>${esc(m.note)} <span class="muted small">(${esc(fmtDay(m.day))}, ${m.score} of 5)</span></li>`).join('')}</ul>` : ''}` : ''}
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
  if (!points.length) return '<p class="empty" id="moodChartEmpty">No check-ins in this range yet. Check in on Home to start your mood line.</p>';
  const W = 360, H = 170, L = 26, R = 12, T = 8, B = 24, span = Math.max(1, dayDiff(to, from));
  const x = (d) => L + (W - L - R) * (dayDiff(d, from) / span), y = (v) => T + (H - T - B) * (5 - v) / 4;
  const grid = [1, 2, 3, 4, 5].map((v) => `<line class="grid" x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}"/><text class="axis" x="${L - 8}" y="${y(v) + 3.5}" text-anchor="end">${v}</text>`).join('');
  const xy = points.map((p) => `${x(p.day).toFixed(1)},${y(p.avg).toFixed(1)}`);
  return `<svg class="chart" id="moodChart" viewBox="0 0 ${W} ${H}" role="img" aria-label="Mood over time, ${points.length} day${points.length === 1 ? '' : 's'} with check-ins">${grid}
    <text class="axis" x="${L}" y="${H - 6}">${esc(fmtMD(from))}</text><text class="axis" x="${W - R}" y="${H - 6}" text-anchor="end">${esc(fmtMD(to))}</text>
    ${points.length > 1 ? `<polyline class="line" points="${xy.join(' ')}"/>` : ''}
    ${points.map((p, i) => `<circle class="pt" cx="${xy[i].split(',')[0]}" cy="${xy[i].split(',')[1]}" r="3.5"><title>${esc(fmtMD(p.day))}: ${p.avg}${p.n > 1 ? ` (${p.n} check-ins)` : ''}</title></circle>`).join('')}</svg>`;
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
function renderInsights() {
  const I = S.insights, st = I.streak, el = $('#tab-insights');
  const first = I.byDay.length ? I.byDay[0].day : S.today;
  const from = insightRange ? addDay(S.today, -(insightRange - 1)) : (first < S.today ? first : addDay(S.today, -6));
  const pts = I.byDay.filter((d) => d.day >= from && d.day <= S.today);
  const ba = I.beforeAfter, rows = ba.rows.slice(0, 8);
  const recent = [...S.moods].sort((a, b) => b.created_at - a.created_at).slice(0, 10);
  const trend = I.avg7 != null && I.avgPrev7 != null ? (I.avg7 > I.avgPrev7 ? ' ↑' : I.avg7 < I.avgPrev7 ? ' ↓' : '') : '';
  el.innerHTML = `<div class="narrow">
    <h2>Insights</h2>
    <p class="muted small">Simple counts from your own check-ins and notes. Nothing here is sent anywhere.</p>
    <div class="stats" id="stats">
      <div class="stat"><b id="statStreak">${st.current}</b><span>day streak</span></div>
      <div class="stat"><b>${st.longest}</b><span>longest streak</span></div>
      <div class="stat"><b>${I.avg7 ?? '–'}${trend}</b><span>avg mood, 7 days</span></div>
    </div>
    <div class="insights-grid">
    <div class="card"><div class="row-sb"><h3>Mood over time</h3></div>
      <div class="seg" role="radiogroup" aria-label="Range">${[[30, '30 days'], [90, '90 days'], [0, 'All']].map(([v, l]) => `<label><input type="radio" name="range" value="${v}" ${insightRange === v ? 'checked' : ''}>${l}</label>`).join('')}</div>
      ${moodChart(pts, from, S.today)}
      <p class="muted small">Daily average, 1 (rough) to 5 (great). ${I.total} check-in${I.total === 1 ? '' : 's'} in all.</p>
    </div>
    <div class="card"><h3>Before and after sessions</h3>
      ${rows.length ? `<div class="legend"><span><span class="dot before"></span>Before</span><span><span class="dot"></span>After</span></div>${beforeAfterChart(rows)}
        <p class="muted small" id="baSummary">${ba.pairs ? `Across ${ba.pairs} session${ba.pairs === 1 ? '' : 's'} with both, mood changed by ${ba.avgChange > 0 ? '+' : ''}${ba.avgChange} on average.` : 'Log both a before and an after mood on a session to see the change.'}</p>`
        : '<p class="empty">Log your mood before and after a session (on the session page) to compare.</p>'}
    </div>
    <div class="card"><h3>Mood by tag</h3>
      ${I.tags.length ? `<ul class="list" id="tagList">${I.tags.map((t) => `<li><div class="body"><div class="txt"><b>${cap(t.tag)}</b> · average ${t.avg}</div><div class="meta">${t.n} check-in${t.n === 1 ? '' : 's'}${t.n >= 3 ? ` · ${t.diff > 0 ? '+' + t.diff + ' vs your usual' : t.diff < 0 ? '−' + Math.abs(t.diff) + ' vs your usual' : 'same as your usual'}` : ''}</div></div></li>`).join('')}</ul>
        <p class="muted small">Compared with your usual once a tag has 3 check-ins.</p>` : '<p class="empty">Tag a check-in on Home (sleep, work…) to see how each goes with your mood.</p>'}
    </div>
    <div class="card"><h3>What comes up most</h3>
      ${I.words.length ? wordsChart(I.words) + '<p class="muted small">Words in your notes, counted once per note. Common words are left out.</p>' : '<p class="empty">Add a few notes to see recurring themes.</p>'}
    </div>
    <div class="card"><h3>Recent check-ins</h3>
      ${recent.length ? `<ul class="list" id="moodList">${recent.map((m) => {
        const ses = m.session_id && sessionById(m.session_id);
        return `<li data-moodid="${m.id}"><div class="body"><div class="txt"><b>${m.score}</b> · ${MOOD[m.score]}${m.note ? ' · ' + esc(m.note) : ''}</div><div class="meta">${esc(fmtDay(m.day))}${ses ? ` · ${m.phase} the ${esc(fmtMD(ses.date))} session` : ''}${m.tags && m.tags.length ? ' · ' + m.tags.map(cap).join(', ') : ''}${m.private ? ' <span class="tag priv">private</span>' : ''}</div></div><button class="icon-btn" data-act="delmood" title="Delete">Delete</button></li>`;
      }).join('')}</ul>` : '<p class="empty">No check-ins yet.</p>'}
    </div>
    </div></div>`;
  $$('input[name=range]', el).forEach((r) => r.addEventListener('change', () => { insightRange = +r.value; renderInsights(); }));
  $$('[data-act=delmood]', el).forEach((b) => b.addEventListener('click', () => {
    const id = +b.closest('[data-moodid]').dataset.moodid;
    deleteWithUndo('mood', id, '/api/moods/' + id, 'Check-in deleted.');
  }));
}

// ---------- settings ----------
function renderSettings() {
  const theme = document.documentElement.dataset.theme || 'auto';
  $('#tab-settings').innerHTML = `<div class="narrow">
    <h2>Settings</h2>
    <div class="card"><h3>Therapist</h3><p class="muted small">Optional. Shown on the prep sheet and your sessions. Never sent to the AI.</p>
      <div class="add-row"><input type="text" id="therapist" maxlength="80" value="${esc(S.settings.therapist)}" placeholder="Name" aria-label="Therapist name"><button class="btn" id="saveTherapist">Save</button></div></div>
    <div class="card"><h3>Sessions</h3><p class="muted small">Repeat adds your next session for you, counting from your latest session's date. Delete one to skip that week.</p>
      <div class="seg" role="radiogroup" aria-label="Sessions repeat">${[[0, 'Off'], [7, 'Weekly'], [14, 'Every 2 weeks']].map(([v, l]) => `<label><input type="radio" name="repeat" value="${v}" ${S.settings.repeat_every === v ? 'checked' : ''}>${l}</label>`).join('')}</div></div>
    <div class="card" id="pkCard"><h3>Fingerprint unlock</h3>
      <p class="muted small">Sign in with your fingerprint or screen lock instead of typing your password. Set it up on each device. "Sign out everywhere" doesn't remove these, so if you lose a device, remove it here.</p>
      ${S.passkeys.length ? `<ul class="list" id="pkList">${S.passkeys.map((k) => `<li data-pk="${esc(k.id)}"><div class="body"><div class="txt">${esc(k.name)}</div><div class="meta">Added ${esc(fmtStamp(k.created_at))}${k.last_used ? ' · last used ' + esc(fmtStamp(k.last_used)) : ''}</div></div><button class="icon-btn" data-act="pkdel">Remove</button></li>`).join('')}</ul>` : ''}
      <div id="pkAdd">${PK ? '<button class="btn" id="pkStart">Set up on this device</button>' : '<p class="muted small">This browser can\'t do fingerprint sign-in.</p>'}</div></div>
    <div class="card"><h3>Appearance</h3>
      <div class="seg" role="radiogroup" aria-label="Theme">${[['auto', 'Match phone'], ['light', 'Light'], ['dark', 'Dark']].map(([v, l]) => `<label><input type="radio" name="theme" value="${v}" ${theme === v ? 'checked' : ''}>${l}</label>`).join('')}</div></div>
    <div class="card"><h3>This device</h3>
      <label class="check"><input type="checkbox" id="keepToggle" ${keepSignedIn ? 'checked' : ''}> Keep me signed in on this device</label>
      <p class="muted small">On: stays signed in up to 30 days (signs out after 14 days unused). Off: signs out after 30 minutes of inactivity.</p>
      <div class="row"><button class="btn" id="lock2">Lock now</button><button class="btn danger" id="logoutAll">Sign out everywhere</button></div></div>
    <div class="card"><h3>Backup</h3><p class="muted small">Download everything (notes, sessions, takeaways, homework, summaries, check-ins) as a JSON file. Keep it somewhere private.</p>
      <div class="row"><a class="btn" id="exportBtn" href="/api/export" download>Download my data</a><label class="btn" for="restoreFile">Restore from a backup</label><input type="file" id="restoreFile" accept="application/json,.json" hidden></div>
      <p class="muted small">Restoring only adds back what's missing. Nothing already in the app is changed or removed.</p></div>
    <div class="card"><h3>Privacy</h3><p class="muted small">Only you can sign in. Notes are stored in your own Cloudflare database (not end-to-end encrypted). No ads, trackers or analytics. The only time any text leaves the database is when you tap "Draft summary", which sends that session's non-private notes to Cloudflare's AI. Check-ins and insights are never sent to the AI; insights are simple counts worked out from your own data. The app never sends anything to anyone else.</p></div>
  </div>`;
  $('#saveTherapist').addEventListener('click', async () => { try { await api('/api/settings', { method: 'PUT', body: { therapist: $('#therapist').value } }); await load(); toast('Saved.'); } catch (e) { toast(e.message); } });
  $$('input[name=theme]').forEach((r) => r.addEventListener('change', () => {
    try { if (r.value === 'auto') localStorage.removeItem('notes-theme'); else localStorage.setItem('notes-theme', r.value); } catch {}
    if (r.value === 'auto') delete document.documentElement.dataset.theme; else document.documentElement.dataset.theme = r.value;
  }));
  $('#keepToggle').addEventListener('change', async (e) => {
    try { const r = await api('/api/session/keep', { method: 'POST', body: { keep: e.target.checked } }); keepSignedIn = r.keep; bumpIdle(); toast(r.keep ? 'This device will stay signed in.' : 'Back to the 30-minute auto-lock.'); } catch (err) { toast(err.message); }
  });
  $('#lock2').addEventListener('click', () => lock());
  $$('input[name=repeat]').forEach((r) => r.addEventListener('change', async () => {
    try { await api('/api/settings', { method: 'PUT', body: { repeat_every: +r.value } }); await load(); toast(+r.value ? 'Sessions repeat. The next one is added for you.' : 'Sessions no longer repeat.'); } catch (e) { if (e.message !== 'signed out') toast(e.message); }
  }));
  $$('[data-act=pkdel]').forEach((b) => b.addEventListener('click', async () => {
    if (!confirm('Remove fingerprint sign-in for this device?')) return;
    try { await api('/api/passkeys/' + b.closest('[data-pk]').dataset.pk, { method: 'DELETE' }); await load(); toast('Removed.'); } catch (e) { if (e.message !== 'signed out') toast(e.message); }
  }));
  if ($('#pkStart')) $('#pkStart').addEventListener('click', () => {
    $('#pkAdd').innerHTML = `<label class="field"><span>Your password, to confirm it's you</span><input type="password" id="pkPw" autocomplete="current-password" maxlength="1024"></label>
      <div class="row"><button class="btn primary" id="pkGo">Set up fingerprint</button><button class="btn ghost" id="pkCancel">Cancel</button></div><p class="err" id="pkErr" role="alert"></p>`;
    $('#pkPw').focus();
    $('#pkCancel').addEventListener('click', renderSettings);
    const go = async () => {
      $('#pkErr').textContent = ''; $('#pkGo').disabled = true;
      try { await addPasskey($('#pkPw').value); toast('Fingerprint sign-in is set up on this device.'); await load(); }
      catch (e) { const el = $('#pkErr'); if (el && e.message !== 'signed out') { el.textContent = e.message; $('#pkGo').disabled = false; } }
    };
    $('#pkGo').addEventListener('click', go);
    $('#pkPw').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); go(); } });
  });
  $('#restoreFile').addEventListener('change', async (e) => {
    const f = e.target.files[0]; e.target.value = '';
    if (!f) return;
    if (f.size > 30e6) { toast('That file is too large to be a Notes backup.'); return; }
    let data;
    try { data = JSON.parse(await f.text()); } catch { toast("That file isn't a Notes backup."); return; }
    if (!confirm(`Restore from ${f.name}? Anything missing is added back; nothing already here changes.`)) return;
    try {
      const r = await api('/api/import', { method: 'POST', body: data });
      const a = r.added, parts = [[a.notes, 'note'], [a.sessions, 'session'], [a.items, 'takeaway or homework', 'takeaways or homework'], [a.checkins, 'check-in'], [a.versions, 'summary version']].filter(([n]) => n).map(([n, one, many]) => `${n} ${n === 1 ? one : many || one + 's'}`);
      await load();
      toast(`${parts.length ? 'Added back ' + parts.join(', ') : 'Nothing was missing'}.${r.alreadyHere ? ` ${r.alreadyHere} already here.` : ''}${r.skippedBad ? ` ${r.skippedBad} unreadable skipped.` : ''}`);
    } catch (err) { if (err.message !== 'signed out') toast(err.message); }
  });
  $('#logoutAll').addEventListener('click', async () => {
    if (!confirm('Sign out on every device, including this one?')) return;
    await flushAll().catch(() => {});
    try { await api('/api/logout-all', { method: 'POST' }); } catch {}
    showLogin('Signed out everywhere.');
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
// A delete waits a few seconds so it can be undone; until then it is only hidden here. Locking or leaving the app
// sends it right away. If the app is signed out first, it was never deleted and shows up again.
const UNDO_MS = 6000;
const doomed = new Map(); // 'note:3' -> { timer, commit }
function hideDoomed() {
  if (!S || !doomed.size) return;
  const keep = (kind) => (x) => !doomed.has(kind + ':' + x.id);
  S.notes = S.notes.filter(keep('note'));
  for (const k of ['fresh', 'carried', 'covered']) S.week[k] = S.week[k].filter(keep('note'));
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
  const f = fold(text), at = Math.min(...words.map((w) => f.indexOf(w)).filter((i) => i >= 0));
  const start = text.length > len ? Math.max(0, Math.min(at - 60, text.length - len)) : 0;
  return (start ? '…' : '') + marked(text.slice(start, start + len), words) + (start + len < text.length ? '…' : '');
}
function searchAll(query) {
  const words = [...new Set(fold(query).split(/\s+/).filter(Boolean))];
  if (!words.length) return null;
  const hit = (t) => { const f = fold(t); return words.every((w) => f.includes(w)); };
  const dayMs = (d) => dayDate(d).getTime();
  const out = [];
  for (const n of S.notes) if (hit(n.text)) out.push({ kind: n.covered_at ? 'Note · covered' : 'Note', text: n.text, t: n.created_at, when: fmtStamp(n.created_at), note: n });
  for (const s of S.sessions) {
    if (hit(s.discussed)) out.push({ kind: 'What we discussed', text: s.discussed, t: dayMs(s.date), when: fmtDay(s.date), sid: s.id });
    if (hit(s.summary)) out.push({ kind: 'Summary for Shelbi', text: s.summary, t: dayMs(s.date), when: fmtDay(s.date), sid: s.id });
  }
  for (const i of S.items) if (hit(i.text)) { const s = sessionById(i.session_id); out.push({ kind: i.kind === 'homework' ? 'Homework' : 'Takeaway', text: i.text, t: s ? dayMs(s.date) : i.created_at, when: s ? fmtDay(s.date) : '', sid: i.session_id }); }
  for (const m of S.moods) if (m.note && hit(m.note)) out.push({ kind: `Check-in · ${m.score} ${MOOD[m.score]}`, text: m.note, t: dayMs(m.day), when: fmtDay(m.day), mood: true });
  return { words, results: out.sort((a, b) => b.t - a.t) };
}
function openSearch() {
  if (!S) return;
  $('#search').innerHTML = `<div class="prep-inner"><div class="bar"><button class="btn ghost" id="searchClose">‹ Back</button></div>
    <input type="search" id="q" placeholder="Search notes, sessions, homework, check-ins" aria-label="Search" autocomplete="off" enterkeyhint="search">
    <div id="results" class="results" aria-live="polite"></div></div>`;
  $('#search').hidden = false; document.body.style.overflow = 'hidden';
  $('#searchClose').addEventListener('click', closeSearch);
  const q = $('#q'), box = $('#results');
  let shown = [];
  q.addEventListener('input', () => {
    const r = searchAll(q.value);
    if (!r) { box.innerHTML = ''; shown = []; return; }
    shown = r.results.slice(0, 100);
    box.innerHTML = `<p class="muted small" id="resultCount">${r.results.length ? `${r.results.length} result${r.results.length === 1 ? '' : 's'}${r.results.length > 100 ? ', showing the newest 100' : ''}` : 'Nothing found.'}</p>` +
      shown.map((x, i) => `<button class="result" data-r="${i}"><span class="meta">${esc(x.kind)}${x.when ? ' · ' + esc(x.when) : ''}</span><span class="txt">${clip(x.text, r.words)}</span></button>`).join('');
  });
  box.addEventListener('click', (e) => {
    const b = e.target.closest('[data-r]'); if (!b) return;
    const x = shown[+b.dataset.r];
    closeSearch();
    if (x.mood) return go('insights');
    const sid = x.sid ?? (x.note.covered_at && x.note.covered_session_id);
    if (sid && sessionById(sid)) { openSessionId = sid; renderSessions(); go('sessions'); return; }
    go('week');
    const card = $(`[data-note="${x.note.id}"]`);
    if (!card) { toast(`Covered ${fmtStamp(x.note.covered_at)}. It's no longer listed in This week.`); return; }
    card.scrollIntoView({ block: 'center' }); card.classList.add('flash'); setTimeout(() => card.classList.remove('flash'), 1600);
  });
  q.focus();
}
function closeSearch() { $('#search').hidden = true; $('#search').innerHTML = ''; if ($('#prep').hidden) document.body.style.overflow = ''; }
$('#searchBtn').addEventListener('click', async () => { await flushAll(); openSearch(); });

// ---------- passkeys (fingerprint / screen lock) ----------
const PK = typeof PublicKeyCredential !== 'undefined' && !!navigator.credentials;
const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64u = (s) => { const t = s.replace(/-/g, '+').replace(/_/g, '/'); return Uint8Array.from(atob(t + '='.repeat((4 - (t.length % 4)) % 4)), (c) => c.charCodeAt(0)); };
const pkError = (e) => (e.name === 'NotAllowedError' ? 'Fingerprint sign-in was cancelled.' : e.name === 'InvalidStateError' ? 'This device is already set up.' : e.message);
async function showPasskeyButton() {
  $('#pkBox').hidden = true;
  if (!PK) return;
  try { $('#pkBox').hidden = !(await api('/api/passkey/available')).available; } catch {}
}
function deviceName() {
  const ua = navigator.userAgent;
  return /Android/.test(ua) ? 'Android phone' : /iPhone|iPad/.test(ua) ? 'iPhone or iPad' : /Windows/.test(ua) ? 'Windows computer' : /Mac/.test(ua) ? 'Mac' : /Linux|CrOS/.test(ua) ? 'Linux computer' : 'This device';
}
async function addPasskey(password) {
  const o = await api('/api/passkey/register-options', { method: 'POST', body: { password } });
  let cred;
  try {
    cred = await navigator.credentials.create({ publicKey: {
      challenge: unb64u(o.challenge), rp: { id: o.rpId, name: 'Notes' },
      user: { id: unb64u(o.userId), name: 'David', displayName: 'David' },
      pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
      authenticatorSelection: { userVerification: 'required', residentKey: 'preferred' },
      excludeCredentials: o.exclude.map((id) => ({ type: 'public-key', id: unb64u(id) })),
      attestation: 'none', timeout: 60000,
    } });
  } catch (e) { throw new Error(pkError(e)); }
  const r = cred.response, pub = r.getPublicKey ? r.getPublicKey() : null;
  if (!pub) throw new Error("This browser can't set up fingerprint sign-in.");
  await api('/api/passkey/register', { method: 'POST', body: { id: cred.id, clientDataJSON: b64u(r.clientDataJSON), authenticatorData: b64u(r.getAuthenticatorData()), publicKey: b64u(pub), alg: r.getPublicKeyAlgorithm(), name: deviceName() } });
}
$('#pkLogin').addEventListener('click', async () => {
  $('#loginErr').textContent = ''; $('#pkLogin').disabled = true;
  try {
    const o = await api('/api/passkey/login-options', { method: 'POST' });
    let cred;
    try { cred = await navigator.credentials.get({ publicKey: { challenge: unb64u(o.challenge), rpId: o.rpId, allowCredentials: o.allow.map((id) => ({ type: 'public-key', id: unb64u(id) })), userVerification: 'required', timeout: 60000 } }); }
    catch (e) { throw new Error(pkError(e) + ' Try again or use your password.'); }
    const r = cred.response;
    const res = await api('/api/passkey/login', { method: 'POST', body: { id: cred.id, clientDataJSON: b64u(r.clientDataJSON), authenticatorData: b64u(r.authenticatorData), signature: b64u(r.signature), keep: $('#keep').checked } });
    keepSignedIn = res.keep;
    await load();
  } catch (e) { $('#loginErr').textContent = e.message; }
  finally { $('#pkLogin').disabled = false; }
});

// ---------- boot ----------
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
load().catch((e) => { if (e.message !== 'signed out') showLogin("Couldn't reach the server. Check your connection."); });
