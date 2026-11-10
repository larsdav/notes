// Unit tests for the pure logic: carry-over, prep sheet, privacy in the AI prompt, sessions.
import test from 'node:test';
import assert from 'node:assert/strict';
import { toLocal, dayOf, validDay, addDays, lastHeld, nextSession, weekView, prepSheet, buildSummaryPrompt, extractText, isQuotaError, SYSTEM_PROMPT, streakInfo, moodByDay, beforeAfter, topWords, insights, moodSince, cleanTags, tagInsights, nextRepeatDate, cleanBackup } from '../src/logic.js';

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

test("prep sheet: the next session's own text (private or not) is not in the payload", () => {
  const sessions = [ses(1, '2026-10-20', { discussed: 'TEST' }), ses(2, '2026-10-27', { discussed: 'TEST PRIVATE walrus', discussed_private: 1, summary: 'TEST summary narwhal' })];
  const p = prepSheet([], sessions, [], '2026-10-25');
  assert.deepEqual(p.next, { id: 2, date: '2026-10-27' });
  assert.ok(!/walrus|narwhal/.test(JSON.stringify(p)));
  assert.equal(prepSheet([], [], [], '2026-10-25').next, null);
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

// ---------- mood check-ins, streaks, insights ----------
const mood = (id, day, score, o = {}) => ({ id, day, score, note: '', private: 0, session_id: null, phase: null, created_at: at(day) + id, ...o });

test('streak: consecutive Chicago days with a check-in or a note', () => {
  const today = '2026-10-25';
  assert.deepEqual(streakInfo([], [], today), { current: 0, longest: 0, today: false, checkedInToday: false });
  // check-ins on 23 and 24, a note today -> 3 days, alive and logged today (but no mood today)
  let s = streakInfo([mood(1, '2026-10-23', 3), mood(2, '2026-10-24', 4)], [note(1, '2026-10-25')], today);
  assert.deepEqual(s, { current: 3, longest: 3, today: true, checkedInToday: false });
  // nothing yet today: a streak ending yesterday is still alive
  s = streakInfo([mood(1, '2026-10-23', 3), mood(2, '2026-10-24', 4)], [], today);
  assert.equal(s.current, 2); assert.equal(s.today, false);
  // a gap of a whole day breaks it; longest remembers the older run
  s = streakInfo([mood(1, '2026-10-10', 3), mood(2, '2026-10-11', 3), mood(3, '2026-10-12', 3), mood(4, '2026-10-23', 4)], [], today);
  assert.equal(s.current, 0); assert.equal(s.longest, 3);
  // several check-ins on one day count once; future days are ignored
  s = streakInfo([mood(1, today, 2), mood(2, today, 5), mood(3, '2026-10-26', 3)], [], today);
  assert.deepEqual(s, { current: 1, longest: 1, today: true, checkedInToday: true });
  // across the fall-back DST change and a month boundary
  s = streakInfo([mood(1, '2026-10-31', 3), mood(2, '2026-11-01', 3), mood(3, '2026-11-02', 3)], [], '2026-11-02');
  assert.equal(s.current, 3);
  // a note written at 11:30 PM Chicago counts for that day, not the next UTC day
  s = streakInfo([mood(1, '2026-10-25', 3)], [{ ...note(9, '2026-10-24'), created_at: Date.parse('2026-10-25T04:30:00Z') }], today);
  assert.equal(s.current, 2);
});

test('mood by day: daily averages, oldest first', () => {
  const r = moodByDay([mood(1, '2026-10-24', 2), mood(2, '2026-10-22', 5), mood(3, '2026-10-24', 3)]);
  assert.deepEqual(r, [{ day: '2026-10-22', avg: 5, n: 1 }, { day: '2026-10-24', avg: 2.5, n: 2 }]);
  assert.deepEqual(moodByDay([]), []);
});

test('before vs after per session, newest first, latest check-in per phase wins', () => {
  const sessions = [ses(1, '2026-10-13'), ses(2, '2026-10-20'), ses(3, '2026-10-27')];
  const moods = [
    mood(1, '2026-10-13', 2, { session_id: 1, phase: 'before' }), mood(2, '2026-10-13', 4, { session_id: 1, phase: 'after' }),
    mood(3, '2026-10-20', 3, { session_id: 2, phase: 'before' }), mood(4, '2026-10-20', 1, { session_id: 2, phase: 'before', created_at: at('2026-10-20') + 99 }),
    mood(5, '2026-10-20', 2, { session_id: 2, phase: 'after' }),
    mood(6, '2026-10-21', 5), // daily, no session
  ];
  const r = beforeAfter(moods, sessions);
  assert.deepEqual(r.rows.map((x) => [x.id, x.before, x.after, x.change]), [[2, 1, 2, 1], [1, 2, 4, 2]]);
  assert.equal(r.pairs, 2); assert.equal(r.avgChange, 1.5);
  const one = beforeAfter([mood(1, '2026-10-27', 3, { session_id: 3, phase: 'before' })], sessions);
  assert.deepEqual(one.rows[0], { id: 3, date: '2026-10-27', before: 3, after: null, change: null });
  assert.equal(one.avgChange, null);
});

test('top words: stopwords ignored, counted once per note, ties alphabetical', () => {
  const w = topWords(["I can't sleep and work is stressful", 'Work work work, and my sleep', "Shelbi's birthday; sleep again", 'The the and of a'], 3);
  assert.deepEqual(w, [{ word: 'sleep', count: 3 }, { word: 'work', count: 2 }, { word: 'birthday', count: 1 }]);
  assert.ok(topWords(["Shelbi's"]).some((x) => x.word === 'shelbi'));
  assert.deepEqual(topWords(['', null, 'and the']), []);
});

test('insights bundle: 7-day averages and totals', () => {
  const today = '2026-10-25';
  const moods = [mood(1, '2026-10-25', 4), mood(2, '2026-10-20', 2), mood(3, '2026-10-15', 1), mood(4, '2026-10-12', 3)];
  const I = insights(moods, [note(1, '2026-10-25', { text: 'TEST chores chores' })], [], today);
  assert.equal(I.avg7, 3); assert.equal(I.avgPrev7, 2); assert.equal(I.total, 4);
  assert.equal(I.streak.current, 1); assert.equal(I.byDay.length, 4);
  assert.deepEqual(I.words.map((x) => x.word), ['chores', 'test']);
  assert.equal(insights([], [], [], today).avg7, null);
});

test('prep sheet mood: private check-ins and their notes never appear', () => {
  const moods = [mood(1, '2026-10-21', 2, { note: 'TEST rough morning' }), mood(2, '2026-10-22', 4, { note: 'TEST PRIVATE heron', private: 1 }), mood(3, '2026-10-23', 5), mood(4, '2026-10-19', 1)];
  const m = moodSince(moods, '2026-10-20', '2026-10-25');
  assert.deepEqual({ n: m.n, hidden: m.hidden, avg: m.avg, low: m.low, high: m.high }, { n: 2, hidden: 1, avg: 3.5, low: 2, high: 5 });
  assert.deepEqual(m.notes, [{ day: '2026-10-21', score: 2, note: 'TEST rough morning' }]);
  const p = prepSheet([], [ses(1, '2026-10-20', { discussed: 'TEST' })], [], '2026-10-25', '', moods);
  assert.equal(p.mood.n, 2); assert.equal(p.mood.since, '2026-10-20'); assert.equal(p.hiddenPrivate, 1);
  assert.ok(!JSON.stringify(p).includes('heron'));
  assert.equal(prepSheet([], [], [], '2026-10-25').mood.n, 0); // no moods -> nothing, no crash
});

test('AI prompt never includes mood check-ins', () => {
  const p = buildSummaryPrompt({ session: ses(1, '2026-10-20', { discussed: 'TEST talk' }), items: [], notes: [], moods: [mood(1, '2026-10-20', 1, { note: 'TEST osprey', session_id: 1, phase: 'before' })] });
  assert.ok(!JSON.stringify(p.messages).includes('osprey'));
});

test('AI prompt ignores a malformed exclude list instead of throwing', () => {
  const s = ses(1, '2026-10-20', { discussed: 'TEST talk' });
  assert.equal(buildSummaryPrompt({ session: s, exclude: { items: 5, notes: 'x' } }).empty, false);
  assert.equal(buildSummaryPrompt({ session: s, exclude: 'nope' }).used.discussed, true);
});

test('AI prompt falls back to warm for an unknown or prototype tone name', () => {
  const s = ses(1, '2026-10-20', { discussed: 'TEST talk' });
  for (const tone of ['constructor', '__proto__', 'toString', 'loud', undefined]) {
    const p = buildSummaryPrompt({ session: s, tone });
    assert.equal(p.tone, 'warm', String(tone));
    assert.ok(!/function|\[object/.test(p.messages[1].content), String(tone));
  }
  assert.equal(buildSummaryPrompt({ session: s, tone: 'short' }).tone, 'short');
});

test('mood tags: known tags only, once each; per-tag average against the overall one', () => {
  assert.deepEqual(cleanTags(['work', 'sleep', 'work', 'nope', '__proto__']), ['sleep', 'work']);
  assert.deepEqual(cleanTags('sleep'), []);
  const ms = [mood(1, '2026-10-20', 2, { tags: ['sleep'] }), mood(2, '2026-10-21', 2, { tags: ['sleep', 'work'] }), mood(3, '2026-10-22', 5), mood(4, '2026-10-23', 5)];
  assert.deepEqual(tagInsights(ms), [{ tag: 'sleep', n: 2, avg: 2, diff: -1.5 }, { tag: 'work', n: 1, avg: 2, diff: -1.5 }]);
  assert.deepEqual(tagInsights([]), []);
  assert.equal(insights(ms, [], [], '2026-10-23').tags.length, 2);
});

test('repeating sessions: next date steps from the latest session to today or later', () => {
  const ss = [ses(1, '2026-10-01'), ses(2, '2026-10-15')];
  assert.equal(nextRepeatDate(ss, 7, '2026-10-16'), '2026-10-22');
  assert.equal(nextRepeatDate(ss, 7, '2026-10-22'), '2026-10-22');   // today is the day
  assert.equal(nextRepeatDate(ss, 7, '2026-11-02'), '2026-11-05');   // skipped weeks stay on the same weekday
  assert.equal(nextRepeatDate(ss, 14, '2026-10-16'), '2026-10-29');
  assert.equal(nextRepeatDate(ss, 0, '2026-10-16'), null);
  assert.equal(nextRepeatDate(ss, 5, '2026-10-16'), null);
  assert.equal(nextRepeatDate([], 7, '2026-10-16'), null);
});

test('restore: a backup is checked row by row, bad rows are counted and dropped', () => {
  assert.equal(cleanBackup({ app: 'Other' }), null);
  assert.equal(cleanBackup(null), null);
  const b = cleanBackup({
    app: 'Notes',
    settings: { therapist: '  TEST Dr  ', repeat_every: '7', repeat_made: '2026-10-01', other: 'x' },
    notes: [{ id: 1, text: 'TEST a', starred: 1, private: 0, covered_at: null, covered_session_id: null, created_at: 1, updated_at: 1 }, { id: 2, text: '   ', created_at: 1, updated_at: 1 }, { id: -1, text: 'x', created_at: 1, updated_at: 1 }, 'junk'],
    sessions: [{ id: 3, date: '2026-10-20', discussed: 'TEST d', summary: '', summary_tone: 'warm', created_at: 1, updated_at: 1 }, { id: 4, date: '2026-13-01', created_at: 1, updated_at: 1 }, { id: 5, date: '2026-10-20', summary_tone: 'constructor', created_at: 1, updated_at: 1 }],
    items: [{ id: 6, session_id: 3, kind: 'homework', text: 'TEST hw', done: 1, done_at: 5, created_at: 1 }, { id: 7, session_id: 3, kind: 'other', text: 'x', created_at: 1 }],
    mood_checkins: [{ id: 8, day: '2026-10-20', score: 4, note: '', session_id: null, phase: null, created_at: 1, tags: ['sleep', 'bogus'] }, { id: 9, day: '2026-10-20', score: 9, created_at: 1 }, { id: 10, day: '2026-10-20', score: 3, session_id: 3, phase: null, created_at: 1 }],
    summary_versions: [{ id: 11, session_id: 3, text: 'TEST old', tone: null, created_at: 1 }, { id: 12, session_id: 3, text: '', created_at: 1 }],
  });
  assert.deepEqual([b.notes.length, b.sessions.length, b.items.length, b.moods.length, b.versions.length], [1, 1, 1, 1, 1]);
  assert.equal(b.bad, 9);
  assert.deepEqual(b.settings, { therapist: 'TEST Dr', repeat_every: '7' });
  assert.deepEqual(b.moods[0].tags, ['sleep']);
  assert.equal(b.notes[0].starred, 1);
  assert.equal(b.items[0].private, 0);
});

import { sessionReminder, backupName, isBackupName, dowOf } from '../src/logic.js';
test('reminder the evening before a session: says there is one and how much is waiting, never what was written', () => {
  const notes = [
    { id: 1, text: 'SECRET topic about work', starred: 1, private: 0, covered_at: null, created_at: 1 },
    { id: 2, text: 'another SECRET', starred: 0, private: 1, covered_at: null, created_at: 2 },
    { id: 3, text: 'done', starred: 1, private: 0, covered_at: 5, created_at: 3 },
  ];
  const sessions = [{ id: 7, date: '2026-11-11', discussed: '' }, { id: 6, date: '2026-11-04', discussed: 'SECRET talk' }];
  const items = [{ id: 1, session_id: 6, kind: 'homework', text: 'SECRET homework', done: 0 }, { id: 2, session_id: 6, kind: 'homework', text: 'x', done: 1 }];
  const m = sessionReminder(notes, sessions, items, '2026-11-10', 'https://notes.example');
  assert.equal(m.for, '2026-11-11');
  assert.equal(m.subject, 'Notes: a session tomorrow');
  assert.match(m.text, /Waiting in Notes: 2 open topics \(1 starred\) and 1 homework item\./);
  assert.match(m.html, /https:\/\/notes\.example/);
  for (const out of [m.subject, m.text, m.html]) assert.equal(/SECRET|therap/i.test(out), false);
  // not the evening before: nothing
  assert.equal(sessionReminder(notes, sessions, items, '2026-11-09'), null);
  assert.equal(sessionReminder(notes, sessions, items, '2026-11-11'), null);
  assert.equal(sessionReminder([], [], [], '2026-11-10'), null);
  assert.match(sessionReminder([], [{ id: 1, date: '2026-11-11', discussed: '' }], [], '2026-11-10').text, /Nothing is waiting in Notes yet\./);
});
test('backup names and weekdays', () => {
  assert.equal(backupName('2026-11-08'), 'notes-backup-2026-11-08.json');
  assert.ok(isBackupName('notes-backup-2026-11-08.json'));
  for (const bad of ['notes-backup-2026-11-08.json.bak', '../notes-backup-2026-11-08.json', 'x', 5]) assert.equal(isBackupName(bad), false);
  assert.equal(dowOf('2026-11-08'), 0); assert.equal(dowOf('2026-11-10'), 2);
});
