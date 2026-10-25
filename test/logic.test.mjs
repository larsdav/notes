// Unit tests for the pure logic: carry-over, prep sheet, privacy in the AI prompt, sessions.
import test from 'node:test';
import assert from 'node:assert/strict';
import { toLocal, dayOf, validDay, addDays, lastHeld, nextSession, weekView, prepSheet, buildSummaryPrompt, extractText, isQuotaError, sessionValid, SYSTEM_PROMPT, IDLE_MS, KEEP_IDLE_MS, ABS_MS } from '../src/logic.js';

// Chicago noon on a day, as epoch ms (CDT/CST handled by picking UTC 17:00/18:00, both still that day)
const at = (day, hh = 12) => Date.parse(`${day}T${String(hh + 5).padStart(2, '0')}:00:00Z`);
const note = (id, day, o = {}) => ({ id, text: `TEST note ${id}`, starred: 0, private: 0, covered_at: null, covered_session_id: null, created_at: at(day), updated_at: at(day), ...o });
const ses = (id, date, o = {}) => ({ id, date, discussed: '', discussed_private: 0, summary: '', ...o });
const item = (id, session_id, kind, o = {}) => ({ id, session_id, kind, text: `TEST ${kind} ${id}`, private: 0, done: 0, ...o });

test('Chicago day boundaries and DST', () => {
  assert.equal(dayOf(Date.parse('2026-10-25T04:59:00Z')), '2026-10-24'); // 11:59 PM CDT
  assert.equal(dayOf(Date.parse('2026-10-25T05:00:00Z')), '2026-10-25');
  assert.equal(dayOf(Date.parse('2026-12-01T05:59:00Z')), '2026-11-30'); // CST
  assert.equal(toLocal(Date.parse('2026-11-01T07:30:00Z')), '2026-11-01T01:30'); // after fall-back
  assert.equal(addDays('2026-03-07', 1), '2026-03-08');
  assert.ok(validDay('2026-02-28') && !validDay('2026-02-30') && !validDay('26-1-1') && !validDay(null));
});

test('last held / next session', () => {
  const sessions = [ses(1, '2026-10-13', { discussed: 'x' }), ses(2, '2026-10-20'), ses(3, '2026-10-27'), ses(4, '2026-10-25')];
  assert.equal(lastHeld(sessions, [], '2026-10-25').id, 2);          // today's (4) not written yet -> not held
  assert.equal(nextSession(sessions, [], '2026-10-25').id, 4);       // today's unwritten session is next
  const written = sessions.map((s) => (s.id === 4 ? { ...s, discussed: 'TEST' } : s));
  assert.equal(lastHeld(written, [], '2026-10-25').id, 4);
  assert.equal(nextSession(written, [], '2026-10-25').id, 3);
  assert.equal(lastHeld(sessions, [item(9, 4, 'homework')], '2026-10-25').id, 4); // an item also counts as written
  assert.equal(lastHeld([], [], '2026-10-25'), null);
  assert.equal(nextSession([], [], '2026-10-25'), null);
});

test('carry-over: open notes from before the last session carry over, covered ones drop off', () => {
  const sessions = [ses(1, '2026-10-20', { discussed: 'TEST' })];
  const notes = [
    note(1, '2026-10-15'),                                                            // open, before -> carried
    note(2, '2026-10-16', { covered_at: at('2026-10-20'), covered_session_id: 1 }),  // covered at last session -> covered list
    note(3, '2026-10-22'),                                                            // new since
    note(4, '2026-10-23', { starred: 1 }),                                            // new, starred -> first
    note(5, '2026-10-10', { covered_at: at('2026-10-12') }),                         // covered long ago -> hidden
    note(6, '2026-10-20'),                                                            // same day as session, open -> carried
  ];
  const w = weekView(notes, sessions, [], '2026-10-25');
  assert.deepEqual(w.fresh.map((n) => n.id), [4, 3]);
  assert.deepEqual(w.carried.map((n) => n.id), [1, 6]);
  assert.deepEqual(w.covered.map((n) => n.id), [2]);
  assert.equal(w.lastSession.id, 1);
  // next session happens and covers note 4 only: 1, 3, 6 carry over
  const s2 = [...sessions, ses(2, '2026-10-27', { discussed: 'TEST' })];
  const n2 = notes.map((n) => (n.id === 4 ? { ...n, covered_at: at('2026-10-27'), covered_session_id: 2 } : n));
  const w2 = weekView(n2, s2, [], '2026-10-28');
  assert.deepEqual(w2.fresh.map((n) => n.id), []);
  assert.deepEqual(w2.carried.map((n) => n.id).sort(), [1, 3, 6]);
  assert.deepEqual(w2.covered.map((n) => n.id), [4]);
});

test('no sessions yet: every open note is new', () => {
  const w = weekView([note(1, '2026-10-01'), note(2, '2026-10-24', { starred: 1 })], [], [], '2026-10-25');
  assert.deepEqual(w.fresh.map((n) => n.id), [2, 1]);
  assert.equal(w.carried.length, 0);
});

test('prep sheet: starred first, open next, open homework, private items hidden and counted', () => {
  const sessions = [ses(1, '2026-10-20', { discussed: 'TEST' }), ses(2, '2026-10-27')];
  const notes = [note(1, '2026-10-21', { starred: 1 }), note(2, '2026-10-22'), note(3, '2026-10-22', { starred: 1, private: 1 }), note(4, '2026-10-23', { private: 1 }), note(5, '2026-10-19', { covered_at: at('2026-10-20') })];
  const items = [item(1, 1, 'homework'), item(2, 1, 'homework', { done: 1 }), item(3, 1, 'homework', { private: 1 }), item(4, 1, 'takeaway')];
  const p = prepSheet(notes, sessions, items, '2026-10-25', 'TEST Therapist');
  assert.deepEqual(p.starred.map((n) => n.id), [1]);
  assert.deepEqual(p.open.map((n) => n.id), [2]);
  assert.deepEqual(p.homework.map((h) => h.id), [1]);
  assert.equal(p.homework[0].from, '2026-10-20');
  assert.equal(p.hiddenPrivate, 3); // notes 3, 4 and homework 3
  assert.equal(p.next.id, 2);
  assert.equal(p.therapist, 'TEST Therapist');
  const all = JSON.stringify(p);
  assert.ok(!all.includes('TEST note 3') && !all.includes('TEST note 4') && !all.includes('TEST homework 3'), 'no private text anywhere in the prep payload');
});

test('AI prompt: private and excluded content never reaches the model', () => {
  const s = ses(7, '2026-10-20', { discussed: 'TEST We talked about communication around chores.' });
  const items = [
    item(1, 7, 'takeaway', { text: 'TEST pause before reacting' }),
    item(2, 7, 'takeaway', { text: 'TEST SECRET-TAKEAWAY zebra', private: 1 }),
    item(3, 7, 'homework', { text: 'TEST Sunday check-in' }),
    item(4, 7, 'homework', { text: 'TEST EXCLUDED-HW giraffe' }),
    item(5, 8, 'homework', { text: 'TEST other session homework' }),
  ];
  const notes = [
    note(1, '2026-10-18', { text: 'TEST chores topic', covered_session_id: 7, covered_at: at('2026-10-20') }),
    note(2, '2026-10-18', { text: 'TEST SECRET-NOTE okapi', private: 1, covered_session_id: 7, covered_at: at('2026-10-20') }),
    note(3, '2026-10-18', { text: 'TEST EXCLUDED-NOTE lemur', covered_session_id: 7, covered_at: at('2026-10-20') }),
    note(4, '2026-10-18', { text: 'TEST open uncovered topic' }),
  ];
  const p = buildSummaryPrompt({ session: s, items, notes, tone: 'short', exclude: { items: [4], notes: [3] } });
  const sent = JSON.stringify(p.messages);
  for (const secret of ['SECRET-TAKEAWAY', 'SECRET-NOTE', 'EXCLUDED-HW', 'EXCLUDED-NOTE', 'other session', 'open uncovered']) assert.ok(!sent.includes(secret), `"${secret}" must not be sent`);
  for (const keep of ['communication around chores', 'pause before reacting', 'Sunday check-in', 'TEST chores topic']) assert.ok(sent.includes(keep), `"${keep}" should be sent`);
  assert.deepEqual(p.used, { discussed: true, topics: 1, takeaways: 1, homework: 1 });
  assert.equal(p.tone, 'short');
  assert.equal(p.messages[0].content, SYSTEM_PROMPT);
  assert.match(SYSTEM_PROMPT, /ONLY facts/); assert.match(SYSTEM_PROMPT, /Never diagnose/); assert.match(SYSTEM_PROMPT, /ONLY if the notes say so/);

  const priv = buildSummaryPrompt({ session: { ...s, discussed_private: 1 }, items, notes, exclude: {} });
  assert.ok(!JSON.stringify(priv.messages).includes('communication around chores'), 'private "discussed" is not sent');
  const ex = buildSummaryPrompt({ session: s, items, notes, exclude: { discussed: true } });
  assert.ok(!JSON.stringify(ex.messages).includes('communication around chores'), 'excluded "discussed" is not sent');
  assert.equal(ex.tone, 'warm');

  const empty = buildSummaryPrompt({ session: ses(9, '2026-10-20', { discussed: 'TEST all private', discussed_private: 1 }), items: [item(1, 9, 'takeaway', { private: 1 })], notes: [] });
  assert.equal(empty.empty, true);
  assert.equal(empty.messages, undefined);
});

test('extractText handles the Workers AI response shapes', () => {
  assert.equal(extractText({ choices: [{ message: { content: '  Hi **Shelbi**\n\nDavid ' } }] }), 'Hi Shelbi\n\nDavid');
  assert.equal(extractText({ response: '<think>hmm</think>\nHello' }), 'Hello');
  assert.equal(extractText({ output: [{ type: 'reasoning', content: [{ text: 'x' }] }, { type: 'message', content: [{ type: 'output_text', text: 'From output' }] }] }), 'From output');
  assert.equal(extractText(null), '');
});

test('free-allocation errors are recognised', () => {
  assert.ok(isQuotaError('AiError: 4006: you have used up your daily free allocation of 10,000 neurons, please upgrade'));
  assert.ok(!isQuotaError('AiError: 3040: Capacity temporarily exceeded, please try again.'));
  assert.ok(!isQuotaError(''));
});

test('auth session expiry: 30 min idle, 14 days kept, 30-day cap', () => {
  const now = Date.parse('2026-10-25T12:00:00Z');
  assert.ok(sessionValid({ created_at: now - 1e3, last_seen: now - IDLE_MS + 1e3, keep: 0 }, now));
  assert.ok(!sessionValid({ created_at: now - 1e3, last_seen: now - IDLE_MS - 1e3, keep: 0 }, now));
  assert.ok(sessionValid({ created_at: now - 5 * 864e5, last_seen: now - 5 * 864e5, keep: 1 }, now));
  assert.ok(!sessionValid({ created_at: now - 15 * 864e5, last_seen: now - KEEP_IDLE_MS - 1e3, keep: 1 }, now));
  assert.ok(!sessionValid({ created_at: now - ABS_MS - 1e3, last_seen: now, keep: 1 }, now));
  assert.ok(!sessionValid(null, now));
});
