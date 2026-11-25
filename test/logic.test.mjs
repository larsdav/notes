// Unit tests for the pure logic: carry-over, prep sheet, privacy in the AI prompt, sessions.
import test from 'node:test';
import assert from 'node:assert/strict';
import { toLocal, dayOf, validDay, addDays, lastHeld, nextSession, topics, atDay, monthsBack, onThisDay, writingStats, moodPoints, prepSheet, buildSummaryPrompt, extractText, isQuotaError, SYSTEM_PROMPT, moodByDay, beforeAfter, topWords, insights, moodSince, cleanTags, tagInsights, nextRepeatDate, cleanBackup, checkField, tabFromHash } from '../src/logic.js';
import { readFileSync } from 'node:fs';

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

test('topics for the next session: flagged entries not yet covered, oldest first', () => {
  const notes = [note(1, '2026-10-15'), note(2, '2026-10-16', { starred: 1, covered_at: at('2026-10-20'), covered_session_id: 1 }), note(4, '2026-10-23', { starred: 1 }), note(3, '2026-10-22', { starred: 1, private: 1 })];
  assert.deepEqual(topics(notes).map((n) => n.id), [3, 4]); // an unflagged entry is just a journal entry
  assert.deepEqual(topics([]), []);
});

test('back-dating: an entry for another day lands on that Chicago day, at the same time of day', () => {
  const now = Date.parse('2026-11-10T21:15:30Z'); // 3:15 PM CST
  assert.equal(toLocal(atDay('2026-11-03', now)), '2026-11-03T15:15');
  assert.equal(toLocal(atDay('2026-07-04', now)), '2026-07-04T15:15'); // CDT that day
  assert.equal(dayOf(atDay('2026-11-10', now)), '2026-11-10');
  // 2:30 AM doesn't exist on the spring-forward day: still that day
  assert.equal(dayOf(atDay('2026-03-08', Date.parse('2026-11-10T08:30:00Z'))), '2026-03-08');
  // late evening stays on the chosen day, not the next UTC day
  assert.equal(toLocal(atDay('2026-01-31', Date.parse('2026-11-11T05:45:00Z'))), '2026-01-31T23:45');
});

test('on this day: a month, six months and whole years ago', () => {
  const today = '2026-10-25';
  const notes = [note(1, '2026-09-25'), note(2, '2026-04-25'), note(3, '2025-10-25'), note(4, '2023-10-25'), note(5, '2026-10-24'), note(6, '2025-10-25', { created_at: at('2025-10-25', 8) })];
  const o = onThisDay(notes, today);
  assert.deepEqual(o.map((g) => [g.label, g.day, g.notes.map((n) => n.id)]), [['A month ago', '2026-09-25', [1]], ['Six months ago', '2026-04-25', [2]], ['A year ago', '2025-10-25', [6, 3]], ['3 years ago', '2023-10-25', [4]]]);
  assert.deepEqual(onThisDay([], today), []);
  assert.equal(monthsBack('2026-03-31', 1), null); // no February 31st
  assert.equal(monthsBack('2026-03-28', 1), '2026-02-28');
  assert.equal(monthsBack('2024-02-29', 12), null);
  assert.equal(monthsBack('2026-01-15', 6), '2025-07-15');
});

test('writing counts: entries, words, days written and words per week', () => {
  const today = '2026-10-25'; // a Sunday
  const notes = [note(1, '2026-10-25', { text: 'one two three' }), note(2, '2026-10-25', { text: 'four' }), note(3, '2026-10-24', { text: 'five six' }), note(4, '2026-09-01', { text: 'old  entry\nhere' })];
  const w = writingStats(notes, today, 4);
  assert.equal(w.entries, 4); assert.equal(w.words, 9); assert.equal(w.days, 3); assert.equal(w.days30, 2);
  assert.deepEqual(w.byWeek, [{ start: '2026-10-04', words: 0, entries: 0 }, { start: '2026-10-11', words: 0, entries: 0 }, { start: '2026-10-18', words: 2, entries: 1 }, { start: '2026-10-25', words: 4, entries: 2 }]);
  assert.deepEqual(writingStats([], today, 2).byWeek.map((b) => b.words), [0, 0]);
});

test('every mood: check-ins plus the mood on an entry, which is private when its entry is', () => {
  const notes = [note(1, '2026-10-24', { mood: 4, tags: ['sleep'] }), note(2, '2026-10-25', { mood: null }), note(3, '2026-10-25', { mood: 2, private: 1, tags: [] })];
  const moods = [{ id: 9, day: '2026-10-25', score: 5, note: 'x', private: 0, session_id: null, phase: null, created_at: at('2026-10-25', 9), tags: [] }];
  const all = moodPoints(notes, moods);
  assert.deepEqual(all.map((m) => [m.id, m.day, m.score, m.private]), [['n1', '2026-10-24', 4, 0], [9, '2026-10-25', 5, 0], ['n3', '2026-10-25', 2, 1]]);
  assert.deepEqual(all[0].tags, ['sleep']);
  assert.equal(moodSince(all, '2026-10-20', '2026-10-25').n, 2); // the private one is hidden and counted
  assert.equal(insights(all, notes, [], '2026-10-25').total, 3);
});

test('prep sheet: flagged topics, open homework, private items hidden and counted', () => {
  const sessions = [ses(1, '2026-10-20', { discussed: 'TEST' }), ses(2, '2026-10-27')];
  const notes = [note(1, '2026-10-21', { starred: 1 }), note(2, '2026-10-22'), note(3, '2026-10-22', { starred: 1, private: 1 }), note(4, '2026-10-23', { private: 1 }), note(5, '2026-10-19', { covered_at: at('2026-10-20') })];
  const items = [item(1, 1, 'homework'), item(2, 1, 'homework', { done: 1 }), item(3, 1, 'homework', { private: 1 }), item(4, 1, 'takeaway')];
  const p = prepSheet(notes, sessions, items, '2026-10-25', 'TEST Therapist');
  assert.deepEqual(p.starred.map((n) => n.id), [1]);
  assert.equal('open' in p, false); // an unflagged entry is not a topic
  assert.deepEqual(p.homework.map((h) => h.id), [1]);
  assert.equal(p.homework[0].from, '2026-10-20');
  assert.equal(p.hiddenPrivate, 2); // flagged note 3 and homework 3 (note 4 is private but not a topic)
  assert.equal(p.next.id, 2);
  assert.equal(p.therapist, 'TEST Therapist');
  const all = JSON.stringify(p);
  assert.ok(!all.includes('TEST note 2') && !all.includes('TEST note 3') && !all.includes('TEST note 4') && !all.includes('TEST homework 3'), 'no private text anywhere in the prep payload');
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

// ---------- mood, insights ----------
const mood = (id, day, score, o = {}) => ({ id, day, score, note: '', private: 0, session_id: null, phase: null, created_at: at(day) + id, ...o });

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
  assert.equal(I.writing.entries, 1); assert.equal(I.writing.words, 3); assert.equal(I.byDay.length, 4);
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

test('tags: any tag of the right shape, once each, tidied; per-tag average against the overall one', () => {
  assert.deepEqual(cleanTags(['Work', ' sleep ', 'work', 'dog   walks', 'José', '__proto__', '<b>', 'a,b', '', '-x', 7, null, 'x'.repeat(25)]), ['dog walks', 'josé', 'sleep', 'work']);
  assert.deepEqual(cleanTags('sleep'), []);
  assert.equal(cleanTags(Array.from({ length: 30 }, (_, i) => 'tag ' + i)).length, 12);
  assert.equal(cleanTag('x'.repeat(24)), 'x'.repeat(24)); assert.equal(cleanTag('Mom-in-law'), 'mom-in-law');
  assert.deepEqual(customTags('["Sleep","Dog Walks","dog walks","<x>"]'), ['dog walks']); // built-in ones are not the owner's
  assert.deepEqual(customTags('not json'), []); assert.deepEqual(customTags(undefined), []);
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
  assert.deepEqual(b.moods[0].tags, ['bogus', 'sleep']); // any tag of the right shape is kept
  assert.equal(b.notes[0].starred, 1);
  assert.equal(b.items[0].private, 0);
});

import { sessionReminder, backupName, isBackupName, dowOf, cleanTag, customTags, topicText, journalText, validMonth } from '../src/logic.js';
test('restore keeps a passage, tags of your own and the AI mark, and never the AI switches', () => {
  const b = cleanBackup({ app: 'Notes', settings: { tags: '["dog walks","sleep"]', ai_connect: '1', ai_write: '1', ai_scope: 'all' },
    notes: [{ id: 1, text: 'TEST a long entry', starred: 1, created_at: 1, updated_at: 1, passage: 'long', ai: 1, tags: ['dog walks'] }, { id: 2, text: 'TEST b', created_at: 1, updated_at: 1, passage: 'x'.repeat(2001) }],
    sessions: [{ id: 3, date: '2026-10-20', created_at: 1, updated_at: 1, ai: 1 }] });
  assert.deepEqual([b.notes.length, b.bad], [1, 1]);
  assert.deepEqual([b.notes[0].passage, b.notes[0].ai, b.notes[0].tags, b.sessions[0].ai], ['long', 1, ['dog walks'], 1]);
  assert.deepEqual(b.settings, { tags: '["dog walks"]' });
});

test('a passage is what a flagged entry brings to the session; the prompt and prep sheet use it', () => {
  const n = { id: 1, text: 'TEST long entry. The part about Mom matters. More.', passage: 'The part about Mom matters.', starred: 1, private: 0, covered_at: null, covered_session_id: 7, created_at: at('2026-10-21'), updated_at: 1 };
  assert.equal(topicText(n), 'The part about Mom matters.'); assert.equal(topicText({ text: 'TEST whole', passage: null }), 'TEST whole');
  assert.deepEqual(prepSheet([n], [], [], '2026-10-25').starred.map((x) => x.text), ['The part about Mom matters.']);
  const sent = JSON.stringify(buildSummaryPrompt({ session: ses(7, '2026-10-20'), notes: [n] }).messages);
  assert.ok(sent.includes('The part about Mom matters.') && !sent.includes('TEST long entry'));
});

test('a month as text: days in order, time, mood and tags; other months left out', () => {
  const notes = [note(2, '2026-10-21', { text: 'TEST second', mood: 2, tags: ['work'], private: 1 }), note(1, '2026-10-03', { text: 'TEST first\nline two' }), note(3, '2026-11-01', { text: 'TEST november' })];
  const t = journalText(notes, '2026-10');
  assert.ok(t.startsWith('# Journal: October 2026\n'));
  assert.ok(t.indexOf('## Saturday, October 3, 2026') < t.indexOf('TEST first\nline two') && t.indexOf('TEST first') < t.indexOf('## Wednesday, October 21, 2026'));
  assert.ok(t.includes('*12:00 PM · mood 2 of 5 (Low) · work · private*') && !t.includes('november'));
  assert.ok(journalText([], '2026-10').includes('Nothing written this month.'));
  assert.ok(validMonth('2026-02') && !validMonth('2026-13') && !validMonth('2026-2') && !validMonth(null) && !validMonth('1999-12'));
});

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
  assert.match(m.text, /Waiting in Notes: 1 topic to bring and 1 homework item\./);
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

// ---------- form checks ----------
const TODAY = '2026-10-25';
const TAGS = ['sleep', 'work', 'dog walks'];
const own40 = Array.from({ length: 40 }, (_, i) => 'own ' + i);
// every case: [kind, value, ctx, expected message or null]; the copy in public/app.js must answer the same
const FIELD_CASES = [
  ['entryText', '', {}, 'Write something to save.'],
  ['entryText', '  \n ', {}, 'Write something to save.'],
  ['entryText', undefined, {}, 'Write something to save.'],
  ['entryText', 'T'.repeat(20000), {}, null],
  ['entryText', 'T'.repeat(20001), {}, 'Use 20,000 characters or fewer.'],
  ['entryDay', '', { today: TODAY }, null],
  ['entryDay', TODAY, { today: TODAY }, null],
  ['entryDay', '2026-10-01', { today: TODAY }, null],
  ['entryDay', '2026-10-26', { today: TODAY }, 'Pick today or an earlier day.'],
  ['entryDay', '2026-02-30', { today: TODAY }, 'Pick today or an earlier day.'],
  ['entryDay', 'tomorrow', { today: TODAY }, 'Pick today or an earlier day.'],
  ['sessionDate', '', {}, 'Pick a date for the session.'],
  ['sessionDate', undefined, {}, 'Pick a date for the session.'],
  ['sessionDate', '2026-02-30', {}, 'Pick a date for the session.'],
  ['sessionDate', '2026-10-25', {}, null],
  ['sessionDate', '2027-01-06', {}, null],
  ['answer', '', { max: 1000 }, 'Write an answer first.'],
  ['answer', '   ', { max: 4000 }, 'Write an answer first.'],
  ['answer', 'a'.repeat(1000), { max: 1000 }, null],
  ['answer', 'a'.repeat(1001), { max: 1000 }, 'Use 1,000 characters or fewer.'],
  ['answer', 'a'.repeat(4000), { max: 4000 }, null],
  ['answer', 'a'.repeat(4001), { max: 4000 }, 'Use 4,000 characters or fewer.'],
  ['itemText', '', { item: 'takeaway' }, 'Write a takeaway to add.'],
  ['itemText', '  ', { item: 'homework' }, 'Write the homework or goal to add.'],
  ['itemText', '', {}, 'Write something first.'],
  ['itemText', 'a'.repeat(1000), { item: 'homework' }, null],
  ['itemText', 'a'.repeat(1001), { item: 'homework' }, 'Use 1,000 characters or fewer.'],
  ['therapist', '', {}, null],
  ['therapist', 'a'.repeat(80), {}, null],
  ['therapist', 'a'.repeat(81), {}, 'Use 80 letters or fewer.'],
  ['tag', '', { existing: TAGS }, 'Enter a tag name.'],
  ['tag', '   ', { existing: TAGS }, 'Enter a tag name.'],
  ['tag', '-x', { existing: TAGS }, 'Use letters, numbers, spaces or hyphens, up to 24.'],
  ['tag', 'a'.repeat(25), { existing: TAGS }, 'Use letters, numbers, spaces or hyphens, up to 24.'],
  ['tag', 'a'.repeat(24), { existing: TAGS }, null],
  ['tag', 'a_b', { existing: TAGS }, 'Use letters, numbers, spaces or hyphens, up to 24.'],
  ['tag', 'Sleep', { existing: TAGS }, 'You already have that tag.'],
  ['tag', ' Dog   Walks ', { existing: TAGS }, 'You already have that tag.'],
  ['tag', 'Dog Park', { existing: TAGS, ownCount: 39 }, null],
  ['tag', 'Dog Park', { existing: [...TAGS, ...own40], ownCount: 40 }, 'You can have up to 40 tags of your own.'],
];
test('checkField: each kind says what is wrong in plain words, or nothing', () => {
  for (const [kind, value, ctx, want] of FIELD_CASES) assert.equal(checkField(kind, value, ctx), want, `${kind} ${String(value).slice(0, 30)}`);
  assert.equal(checkField('nothing', 'x'), null);
});
test('the copy of the rules in public/app.js answers every case the same as src/logic.js', () => {
  const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const m = app.match(/\/\/ FORM RULES START\n([\s\S]*?)\/\/ FORM RULES END/);
  assert.ok(m, 'public/app.js has the FORM RULES START / END markers');
  const copy = new Function(`${m[1]}\nreturn checkField;`)();
  for (const [kind, value, ctx, want] of FIELD_CASES) assert.equal(copy(kind, value, ctx), want, `app.js: ${kind} ${String(value).slice(0, 30)}`);
  for (const [kind, value, ctx] of [['entryText', 5, {}], ['tag', null, {}], ['x', 'y', {}], ['entryDay', '2100-12-31', { today: '2100-12-31' }], ['entryDay', '2101-01-01', {}], ['sessionDate', '1999-12-31', {}]]) assert.equal(copy(kind, value, ctx), checkField(kind, value, ctx), `app.js: ${kind} ${value}`);
});

const TAB_CASES = [['#journal', 'journal'], ['sessions', 'sessions'], ['#settings', 'settings'], ['#insights', 'insights'], ['#today', 'today'], ['', 'today'], [undefined, 'today'], ['#nonsense', 'today'], ['#<script>', 'today'], ['#Journal', 'today']];
test('tabFromHash: a real tab in the address opens it, anything else opens Today', () => {
  const tabs = ['today', 'journal', 'sessions', 'insights', 'settings'];
  for (const [hash, want] of TAB_CASES) assert.equal(tabFromHash(hash, tabs, 'today'), want, String(hash));
});
test('the copy of tabFromHash in public/app.js answers every case the same', () => {
  const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const m = app.match(/\/\/ TAB FROM HASH START\n([\s\S]*?)\/\/ TAB FROM HASH END/);
  assert.ok(m, 'public/app.js has the TAB FROM HASH START / END markers');
  const { copy, tabs } = new Function(`${m[1]}\nreturn { copy: tabFromHash, tabs: TABS };`)();
  assert.deepEqual(tabs, ['today', 'journal', 'sessions', 'insights', 'settings']);
  for (const [hash, want] of TAB_CASES) assert.equal(copy(hash, tabs, 'today'), want, `app.js: ${hash}`);
});

test('inside Home: only a plain path counts as a prefix, and the manifest gets its own identity there', async () => {
  const { prefixOf, manifestFor } = await import('../src/logic.js');
  assert.equal(prefixOf('/notes'), '/notes');
  for (const v of [null, '', '/', '/Notes', '/notes/', '//x', '/notes/x', 'notes', '/a b']) assert.equal(prefixOf(v), '', String(v));
  const text = JSON.stringify({ name: 'Notes', id: '/', start_url: './', scope: './' });
  assert.equal(manifestFor(text, ''), text); // its own address: byte for byte the same
  const m = JSON.parse(manifestFor(text, '/notes'));
  assert.equal(m.id, '/notes/'); // not "/", which inside Home is Home's own install identity
  assert.equal(m.start_url, './');
  assert.equal(manifestFor('not json', '/notes'), 'not json');
});
