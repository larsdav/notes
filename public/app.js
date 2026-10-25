'use strict';
// Notes client. All data comes from /api (same origin, cookie session). Nothing is stored on the device
// except the light/dark theme choice.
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

// ---------- API ----------
async function api(path, { method = 'GET', body } = {}) {
  const opt = { method, credentials: 'same-origin', headers: {} };
  if (method !== 'GET') { opt.headers['x-notes'] = '1'; opt.headers['content-type'] = 'application/json'; opt.body = JSON.stringify(body || {}); }
  let res;
  try { res = await fetch(path, opt); } catch { throw new Error("Couldn't reach the server. Check your connection."); }
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && path !== '/api/login') { showLogin(S ? 'You were signed out. Please sign in again.' : ''); throw new Error('signed out'); }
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
const fmtStamp = (ms) => stampFmt.format(new Date(ms)).replace(/, (\d+:\d\d)/, ' · $1');
function fmtDay(d, long) {
  const n = dayDiff(d, S.today);
  const base = (long ? longDayFmt : shortDayFmt).format(dayDate(d));
  const yr = d.slice(0, 4) !== S.today.slice(0, 4) ? `, ${d.slice(0, 4)}` : '';
  return n === 0 ? `Today, ${base.split(', ').slice(1).join(', ')}` : n === 1 ? `Tomorrow, ${base.split(', ').slice(1).join(', ')}` : n === -1 ? `Yesterday, ${base.split(', ').slice(1).join(', ')}` : base + yr;
}

// ---------- autosave ----------
const savers = new Set();
function autosaver(fn, statusEl, delay = 900) {
  let t = null, pending = null, chain = Promise.resolve();
  const status = (s) => { const el = typeof statusEl === 'function' ? statusEl() : statusEl; if (el) el.textContent = s; };
  const run = () => {
    clearTimeout(t); t = null;
    const v = pending; pending = null; savers.delete(api_);
    if (v === null) return chain;
    status('Saving…');
    chain = chain.then(() => fn(v)).then(() => { if (pending === null) status('Saved'); }).catch((e) => { status('Not saved'); if (e.message !== 'signed out') toast(e.message); });
    return chain;
  };
  const api_ = { push(v) { pending = v; status('…'); clearTimeout(t); t = setTimeout(run, delay); savers.add(api_); }, flush: run };
  return api_;
}
const flushAll = () => Promise.all([...savers].map((s) => s.flush()));

// ---------- login / lock ----------
function wipe() {
  S = null; openSessionId = null; editingNote = null; exclusions.clear();
  for (const id of ['home', 'sessions', 'settings']) $('#tab-' + id).innerHTML = '';
  $('#weekList').innerHTML = ''; $('#compose').value = ''; $('#composeStar').checked = false; $('#composePrivate').checked = false; $('#composeStatus').textContent = '';
  composeId = null;
  $('#prep').innerHTML = ''; $('#prep').hidden = true;
}
function showLogin(msg) {
  savers.clear(); wipe();
  $('#app').hidden = true;
  document.body.className = 'out';
  $('#login').hidden = false;
  $('#password').value = '';
  $('#loginErr').textContent = msg || '';
  clearTimeout(idleTimer);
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
  if (document.visibilityState === 'hidden') { flushAll().catch(() => {}); return; }
  const a = document.activeElement;
  if (S && !(a && (a.tagName === 'TEXTAREA' || a.tagName === 'INPUT'))) load().catch(() => {});
});

// ---------- load + render ----------
async function load() {
  const [st, me] = await Promise.all([api('/api/state'), api('/api/me')]);
  keepSignedIn = me.keep;
  S = st;
  document.body.className = 'in';
  $('#login').hidden = true; $('#app').hidden = false;
  render();
  bumpIdle();
}
function render() { renderHome(); renderWeek(); renderSessions(); renderSettings(); }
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
  $('#tab-home').innerHTML = `
    <div class="hello"><h2>${greeting()}, David</h2>
      <p class="muted" id="nextLine">${next ? `Next session: ${esc(fmtDay(next.date, true))}${therapist ? ` with ${esc(therapist)}` : ''}` : 'No upcoming session yet.'}</p></div>
    <div class="actions">
      <button class="btn primary big" id="homeAdd">Add a note</button>
      <button class="btn big" id="homePrep">Next session prep</button>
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
  const n = () => S.notes.find((x) => x.id === id);
  const put = async (body, msg) => { try { await api('/api/notes/' + id, { method: 'PUT', body }); if (msg) toast(msg); await load(); } catch (e) { toast(e.message); } };
  card.querySelector('[data-act=cover]').addEventListener('click', () => put({ covered: !n().covered_at }, n().covered_at ? 'Moved back to open.' : 'Checked off.'));
  card.querySelector('[data-act=star]').addEventListener('click', () => put({ starred: !n().starred }));
  card.querySelector('[data-act=private]').addEventListener('click', () => put({ private: !n().private }, n().private ? 'No longer private.' : 'Private: left out of AI drafts and the prep sheet.'));
  card.querySelector('[data-act=delete]').addEventListener('click', async () => {
    if (!confirm('Delete this note? This cannot be undone.')) return;
    try { await api('/api/notes/' + id, { method: 'DELETE' }); toast('Deleted.'); if (editingNote === id) editingNote = null; await load(); } catch (e) { toast(e.message); }
  });
  const ta = card.querySelector('textarea.edit');
  card.querySelector('[data-act=edit]').addEventListener('click', async () => {
    if (editingNote === id) { editingNote = null; await flushAll(); await load(); }
    else { await flushAll(); editingNote = id; renderWeek(); const t = $(`[data-note="${id}"] textarea`); t.focus(); t.setSelectionRange(t.value.length, t.value.length); }
  });
  if (ta) {
    const saver = autosaver(async (text) => { if (!text.trim()) return; await api('/api/notes/' + id, { method: 'PUT', body: { text } }); const x = n(); if (x) x.text = text.trim(); }, () => card.querySelector('[data-status]'));
    ta.addEventListener('input', () => saver.push(ta.value));
  }
}

// composer: autosaves as you type (creates the note on the first pause, then updates it)
let composeId = null;
const composeSaver = autosaver(async (text) => {
  text = text.trim();
  if (!text) return;
  if (composeId == null) { const r = await api('/api/notes', { method: 'POST', body: { text, starred: $('#composeStar').checked, private: $('#composePrivate').checked } }); composeId = r.id; }
  else await api('/api/notes/' + composeId, { method: 'PUT', body: { text } });
}, $('#composeStatus'), 1200);
$('#compose').addEventListener('input', () => composeSaver.push($('#compose').value));
for (const [el, key] of [['#composeStar', 'starred'], ['#composePrivate', 'private']]) {
  $(el).addEventListener('change', async () => { await composeSaver.flush(); if (composeId != null) api('/api/notes/' + composeId, { method: 'PUT', body: { [key]: $(el).checked } }).catch((e) => toast(e.message)); });
}
$('#composeAdd').addEventListener('click', async () => {
  const text = $('#compose').value.trim();
  if (!text && composeId == null) { $('#compose').focus(); toast('Write something first.'); return; }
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
      const bits = [s.discussed.trim() ? 'notes written' : dayDiff(s.date, S.today) > 0 ? 'upcoming' : 'not written yet', tk ? `${tk} takeaway${tk === 1 ? '' : 's'}` : '', hw.length ? `${hw.length} homework (${open} open)` : '', s.summary.trim() ? 'summary saved' : ''].filter(Boolean);
      return `<button class="sess-item" data-sess="${s.id}"><span><span class="d">${esc(fmtDay(s.date, true))}</span><br><span class="muted small">${esc(bits.join(' · '))}</span></span><span aria-hidden="true">›</span></button>`;
    }).join('') : '<p class="empty">No sessions yet.</p>'}</div>`;
  $('#sessPrep').addEventListener('click', openPrep);
  $('#newSess').addEventListener('click', async () => {
    try { const r = await api('/api/sessions', { method: 'POST', body: { date: $('#newDate').value } }); openSessionId = r.id; await load(); toast('Session created.'); } catch (e) { toast(e.message); }
  });
  $$('[data-sess]', el).forEach((b) => b.addEventListener('click', () => { openSessionId = +b.dataset.sess; renderSessions(); scrollTo(0, 0); }));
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

    <div class="card"><h3>Topics covered</h3><p class="muted small">Check off what you talked about. Unchecked topics stay open and carry over.</p>
      ${coveredHere.length + openNotes.length ? `<ul class="list" id="sessTopics">${[...coveredHere, ...openNotes].map((n) => `<li><input type="checkbox" class="cb" data-topic="${n.id}" ${n.covered_session_id === s.id ? 'checked' : ''} aria-label="Covered in this session"><div class="body"><div class="txt">${n.starred ? '<span class="tag starred">★</span> ' : ''}${esc(n.text)}</div>${n.private ? '<div class="meta"><span class="tag priv">private</span></div>' : ''}</div></li>`).join('')}</ul>` : '<p class="empty">No open topics. Add notes in This week.</p>'}
    </div>

    <div class="card"><div class="row-sb"><label class="h3" for="discussed">What we discussed</label><span class="saved muted small" id="discStatus"></span></div>
      <textarea id="discussed" rows="7" maxlength="20000" placeholder="What came up, in your own words…">${esc(s.discussed)}</textarea>
      <label class="check small"><input type="checkbox" id="discPrivate" ${s.discussed_private ? 'checked' : ''}> Keep private (never sent to the AI draft)</label>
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
      <div class="row mt"><button class="btn" id="copySum">Copy</button><button class="btn" id="saveSum">Save</button></div>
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
  const disc = autosaver(async (v) => { await putS({ discussed: v }); sessionById(sid).discussed = v; }, $('#discStatus'));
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
  $$('[data-item]', el).forEach((li) => {
    const id = +li.dataset.item, it = S.items.find((x) => x.id === id);
    li.querySelector('[data-act=private]').addEventListener('click', async () => { try { await api('/api/items/' + id, { method: 'PUT', body: { private: !it.private } }); await load(); } catch (e) { toast(e.message); } });
    li.querySelector('[data-act=del]').addEventListener('click', async () => { if (!confirm('Delete this item?')) return; try { await api('/api/items/' + id, { method: 'DELETE' }); await load(); } catch (e) { toast(e.message); } });
  });
  $$('[data-inc]', el).forEach((cb) => cb.addEventListener('change', () => { if (cb.checked) ex.delete(cb.dataset.inc); else ex.add(cb.dataset.inc); }));
  $$('input[name=tone]', el).forEach((r) => r.addEventListener('change', () => tones.set(sid, r.value)));
  const sum = autosaver(async (v) => { await putS({ summary: v, summary_tone: tones.get(sid) || tone }); const x = sessionById(sid); x.summary = v; x.summary_at = Date.now(); }, $('#sumStatus'), 1200);
  $('#summaryText').addEventListener('input', (e) => sum.push(e.target.value));
  $('#saveSum').addEventListener('click', async () => { sum.push($('#summaryText').value); await sum.flush(); toast('Summary saved.'); });
  $('#copySum').addEventListener('click', async () => {
    const ta = $('#summaryText');
    if (!ta.value.trim()) { toast('Nothing to copy yet.'); return; }
    try { await navigator.clipboard.writeText(ta.value); } catch { ta.select(); document.execCommand('copy'); }
    toast('Copied. Paste it wherever you like.');
  });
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
      toast('Draft ready. Read it over and edit before sharing.');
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
    ${p.hiddenPrivate ? `<p class="muted small mt2">${p.hiddenPrivate} private item${p.hiddenPrivate === 1 ? ' is' : 's are'} not shown here.</p>` : ''}
  </div>`;
  $('#prep').hidden = false;
  document.body.style.overflow = 'hidden';
  $('#prepClose').addEventListener('click', closePrep);
  $('#prepPrint').addEventListener('click', () => print());
}
function closePrep() { $('#prep').hidden = true; $('#prep').innerHTML = ''; document.body.style.overflow = ''; }
addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('#prep').hidden) closePrep(); });

// ---------- settings ----------
function renderSettings() {
  const theme = document.documentElement.dataset.theme || 'auto';
  $('#tab-settings').innerHTML = `<div class="narrow">
    <h2>Settings</h2>
    <div class="card"><h3>Therapist</h3><p class="muted small">Optional. Shown on the prep sheet and your sessions. Never sent to the AI.</p>
      <div class="add-row"><input type="text" id="therapist" maxlength="80" value="${esc(S.settings.therapist)}" placeholder="Name" aria-label="Therapist name"><button class="btn" id="saveTherapist">Save</button></div></div>
    <div class="card"><h3>Appearance</h3>
      <div class="seg" role="radiogroup" aria-label="Theme">${[['auto', 'Match phone'], ['light', 'Light'], ['dark', 'Dark']].map(([v, l]) => `<label><input type="radio" name="theme" value="${v}" ${theme === v ? 'checked' : ''}>${l}</label>`).join('')}</div></div>
    <div class="card"><h3>This device</h3>
      <label class="check"><input type="checkbox" id="keepToggle" ${keepSignedIn ? 'checked' : ''}> Keep me signed in on this device</label>
      <p class="muted small">On: stays signed in up to 30 days (signs out after 14 days unused). Off: signs out after 30 minutes of inactivity.</p>
      <div class="row"><button class="btn" id="lock2">Lock now</button><button class="btn danger" id="logoutAll">Sign out everywhere</button></div></div>
    <div class="card"><h3>Backup</h3><p class="muted small">Download everything (notes, sessions, takeaways, homework, summaries) as a JSON file. Keep it somewhere private.</p>
      <a class="btn" id="exportBtn" href="/api/export" download>Download my data</a></div>
    <div class="card"><h3>Privacy</h3><p class="muted small">Only you can sign in. Notes are stored in your own Cloudflare database (not end-to-end encrypted). No ads, trackers or analytics. The only time any text leaves the database is when you tap "Draft summary", which sends that session's non-private notes to Cloudflare's AI. The app never sends anything to anyone else.</p></div>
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
  $('#logoutAll').addEventListener('click', async () => {
    if (!confirm('Sign out on every device, including this one?')) return;
    await flushAll().catch(() => {});
    try { await api('/api/logout-all', { method: 'POST' }); } catch {}
    showLogin('Signed out everywhere.');
  });
}

// ---------- toast ----------
let toastT;
function toast(msg) { const t = $('#toast'); t.textContent = msg; t.hidden = false; clearTimeout(toastT); toastT = setTimeout(() => { t.hidden = true; }, 3200); }

// ---------- boot ----------
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
load().catch((e) => { if (e.message !== 'signed out') showLogin("Couldn't reach the server. Check your connection."); });
