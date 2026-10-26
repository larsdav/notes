// Headless UI tests at 390px (phone) and 1280px (computer) + screenshots. Uses clearly fake "TEST" data and
// deletes it at the end. Password from NOTES_PASSWORD_DAVID (never printed; screenshots never show it).
//   BASE=... SHOTS=/workspace/song-requests-shots/notes node test/ui.mjs
import { chromium } from 'playwright-core';
import { mkdirSync } from 'node:fs';
const BASE = process.env.BASE.replace(/\/$/, '');
const ORIGIN = new URL(BASE).origin;
const SHOTS = process.env.SHOTS || '/tmp/wn-shots';
mkdirSync(SHOTS, { recursive: true });
const PW = process.env.NOTES_PASSWORD_DAVID;
let pass = 0, fail = 0; const out = [];
const ok = (c, n, x = '') => { c ? pass++ : fail++; out.push(`${c ? 'PASS' : 'FAIL'} ${n}${!c && x ? ' — ' + x : ''}`); };
const t0 = new Date();
const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox'] });

async function open(width, height) {
  const ctx = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: width < 500 ? 2 : 1, timezoneId: 'America/Chicago', permissions: ['clipboard-read', 'clipboard-write'] });
  const p = await ctx.newPage();
  const errors = []; p.on('pageerror', (e) => errors.push(e.message)); p.on('console', (m) => { if (m.type() === 'error' && !/status of 40[01]/.test(m.text())) errors.push(m.text()); });
  const external = []; p.on('request', (r) => { if (!r.url().startsWith(ORIGIN)) external.push(r.url()); });
  p.on('dialog', (d) => d.accept());
  await p.goto(BASE + '/');
  await p.waitForSelector('#login:not([hidden])');
  return { ctx, p, errors, external };
}
async function signIn(p, keep = false) {
  if (keep) await p.check('#keep');
  await p.fill('#password', PW);
  await p.click('#loginBtn');
  await p.waitForSelector('#app:not([hidden])');
  ok(await p.$eval('#password', (e) => e.value === ''), 'password field cleared after sign-in');
}
const tab = (p, t) => p.click(`#tabs button[data-tab=${t}]`);
const settle = (p) => p.waitForLoadState('networkidle').catch(() => {});

let draftText = '';
// ================= phone =================
{
  const { ctx, p, errors, external } = await open(390, 844);
  ok(await p.title() === 'Notes', 'phone: title is Notes');
  ok(!/therap|session/i.test(await p.textContent('#login')), 'phone: login screen is neutral');
  ok((await p.textContent('#loginErr')) === '', 'phone: no error message on first visit');
  await p.screenshot({ path: `${SHOTS}/login-390.png` });
  await p.fill('#password', 'TEST-wrong-on-purpose');
  await p.click('#loginBtn');
  await p.waitForFunction(() => document.querySelector('#loginErr').textContent.length > 0);
  ok(/didn't work/.test(await p.textContent('#loginErr')), 'phone: wrong password shows an error');
  await signIn(p);
  ok(/David/.test(await p.textContent('#tab-home h2')), 'phone: home greets David');
  ok(await p.isVisible('#homeAdd') && await p.isVisible('#homePrep'), 'phone: big Add a note + Next session prep buttons');
  const nav = await p.$eval('#tabs', (e) => getComputedStyle(e).position);
  ok(nav === 'fixed', 'phone: bottom tab bar', nav);

  // daily mood check-in + streak + in-app nudge
  ok(await p.isVisible('#nudgeCheckin'), 'phone: "Check in today" nudge when nothing logged today');
  ok(await p.isDisabled('#moodSave'), 'phone: Save waits for a mood tap');
  await p.click('#checkinCard [data-mood="4"]');
  ok(await p.getAttribute('#checkinCard [data-mood="4"]', 'aria-pressed') === 'true', 'phone: tapping 4 selects it');
  await p.fill('#moodNote', 'TEST feeling steady');
  await p.click('#moodSave');
  await p.waitForSelector('#streak');
  ok(/^\d+-day streak$/.test(await p.textContent('#streak')) && !(await p.isVisible('#nudgeCheckin')), 'phone: check-in saved, streak shown, nudge gone', await p.textContent('#streak'));
  ok(/4 · Good/.test(await p.textContent('#moodToday')) && (await p.inputValue('#moodNote')) === '', 'phone: today\'s check-in listed, note box cleared');
  ok(await p.$eval('#moodNote', (e) => e.type === 'text' && !e.readOnly), 'phone: check-in note is a normal text box (keyboard dictation works)');

  // add notes from the composer
  await p.click('#homeAdd');
  ok(await p.isVisible('#compose') && await p.evaluate(() => document.activeElement.id === 'compose'), 'phone: Add a note opens This week with the composer focused');
  await p.fill('#compose', 'TEST Communication around chores: I go quiet when I feel criticized');
  await p.check('#composeStar');
  await p.click('#composeAdd');
  await p.waitForSelector('#wkFresh [data-note]');
  for (const [txt, priv] of [['TEST Sleep schedule has been off', false], ['TEST Private thing just for me', true]]) {
    await p.fill('#compose', txt);
    if (priv) await p.check('#composePrivate');
    await p.click('#composeAdd');
    await p.waitForFunction((t) => [...document.querySelectorAll('#wkFresh .txt')].some((e) => e.textContent === t), txt);
  }
  // autosave: type and wait without pressing Add
  await p.fill('#compose', 'TEST Autosaved thought');
  await p.waitForFunction(() => document.querySelector('#composeStatus').textContent === 'Saved', null, { timeout: 8000 });
  ok(true, 'phone: composer autosaves while typing');
  await p.click('#composeAdd');
  await p.waitForFunction(() => document.querySelectorAll('#wkFresh [data-note]').length === 4);
  ok(true, 'phone: 4 TEST notes in This week');
  const sleepCard = p.locator('#wkFresh [data-note]', { hasText: 'TEST Sleep schedule' });
  await sleepCard.locator('[data-act=star]').click();
  await p.waitForFunction(() => [...document.querySelectorAll('#wkFresh [data-note].starred')].length === 2);
  ok(true, 'phone: star a note (Bring to session)');
  ok(/private/.test(await p.locator('#wkFresh [data-note]', { hasText: 'TEST Private thing' }).textContent()), 'phone: private tag shown');
  const stamp = await p.locator('#wkFresh [data-note] .meta').first().textContent();
  ok(/Added \w{3}, \w{3} \d+ · \d+:\d\d [AP]M/.test(stamp), 'phone: timestamp shown in Chicago time', stamp);
  // edit
  const auto = p.locator('#wkFresh [data-note]', { hasText: 'TEST Autosaved thought' });
  await auto.locator('[data-act=edit]').click();
  await p.fill('[data-note] textarea.edit', 'TEST Autosaved thought (edited)');
  await p.waitForFunction(() => (document.querySelector('[data-note] [data-status]') || {}).textContent === 'Saved', null, { timeout: 8000 });
  await p.locator('[data-note]', { has: p.locator('textarea.edit') }).locator('[data-act=edit]').click();
  await p.waitForSelector('text=TEST Autosaved thought (edited)');
  ok(true, 'phone: edit a note (autosaved)');
  await p.evaluate(() => { document.querySelector('#toast').hidden = true; scrollTo(0, 0); });
  await p.screenshot({ path: `${SHOTS}/week-390.png` });
  // delete the edited one
  await p.locator('#wkFresh [data-note]', { hasText: 'edited' }).locator('[data-act=delete]').click();
  await p.waitForFunction(() => document.querySelectorAll('#wkFresh [data-note]').length === 3);
  ok(true, 'phone: delete a note');

  await tab(p, 'home');
  const starredHome = await p.textContent('#homeStarred');
  ok(/chores/.test(starredHome) && /Sleep/.test(starredHome), 'phone: starred topics on home');

  // session
  await tab(p, 'sessions');
  await p.click('#newSess');
  await p.waitForSelector('#discussed');
  ok(/Today/.test(await p.textContent('#tab-sessions h2')), 'phone: create a session for today');
  await p.locator('#sessTopics li', { hasText: 'chores' }).locator('[data-topic]').check();
  await p.waitForFunction(() => [...document.querySelectorAll('#includeList label')].some((l) => /Topic: TEST Communication/.test(l.textContent)));
  ok(true, 'phone: check off a topic in the session');
  await p.fill('#discussed', 'TEST We talked about chores and how I go quiet when I feel criticized. I want to say what I need instead of keeping score. It would help if Shelbi tells me early when something bothers her.');
  await p.waitForFunction(() => document.querySelector('#discStatus').textContent === 'Saved', null, { timeout: 8000 });
  ok(true, 'phone: "What we discussed" autosaves');
  await p.fill('#tkNew', 'TEST Pause and name the feeling before reacting');
  await p.click('#tkAdd');
  await p.waitForSelector('#tkList [data-item]');
  await p.fill('#hwNew', 'TEST Try a 10-minute check-in on Sunday evenings');
  await p.press('#hwNew', 'Enter');
  await p.waitForSelector('#hwList [data-item]');
  ok(true, 'phone: add a takeaway and homework');
  await p.fill('#tkNew', 'TEST private takeaway');
  await p.click('#tkAdd');
  await p.waitForFunction(() => document.querySelectorAll('#tkList [data-item]').length === 2);
  await p.locator('#tkList [data-item]', { hasText: 'private takeaway' }).locator('[data-act=private]').click();
  await p.waitForFunction(() => /kept private/.test(document.querySelector('#includeList').textContent));
  ok(!(await p.locator('#includeList [data-inc]').allTextContents()).some((t) => /private takeaway/.test(t)), 'phone: private takeaway is locked out of the AI include list');
  await p.evaluate(() => scrollTo(0, 0)); await p.screenshot({ path: `${SHOTS}/session-390.png` });

  // guided prompts + before/after mood on the session
  await p.click('#beforeCard [data-before="2"]');
  await p.waitForSelector('#beforeCard [data-before="2"].on');
  ok(true, 'phone: mood before the session saved');
  await p.fill('#pr-after-stuck', 'TEST draft kept across re-render');
  await p.fill('#pr-before-weigh', 'TEST Work deadlines piling up');
  await p.locator('#beforeCard .prompt', { has: p.locator('#pr-before-weigh') }).locator('[data-kind=topic]').click();
  await p.waitForFunction(() => [...document.querySelectorAll('#sessTopics .txt')].some((e) => /Work deadlines piling up/.test(e.textContent)));
  ok((await p.inputValue('#pr-before-weigh')) === '', 'phone: before-prompt answer becomes a topic with one tap (box cleared)');
  ok((await p.inputValue('#pr-after-stuck')) === 'TEST draft kept across re-render', 'phone: unsent prompt text survives the re-render');
  await p.click('#afterCard [data-after="4"]');
  await p.waitForSelector('#afterCard [data-after="4"].on');
  await p.fill('#pr-after-stuck', 'TEST Small steps still count');
  await p.locator('#afterCard .prompt', { has: p.locator('#pr-after-stuck') }).locator('[data-kind=takeaway]').click();
  await p.waitForFunction(() => [...document.querySelectorAll('#tkList .txt')].some((e) => /Small steps still count/.test(e.textContent)));
  await p.fill('#pr-after-try', 'TEST Take a short walk after work');
  await p.locator('#afterCard .prompt', { has: p.locator('#pr-after-try') }).locator('[data-kind=homework]').click();
  await p.waitForFunction(() => [...document.querySelectorAll('#hwList .txt')].some((e) => /short walk/.test(e.textContent)));
  ok(true, 'phone: after-prompt answers become a takeaway and homework with one tap');
  await p.evaluate(() => { document.querySelector('#toast').hidden = true; scrollTo(0, document.querySelector('#beforeCard').getBoundingClientRect().top + scrollY - 70); });
  await p.screenshot({ path: `${SHOTS}/session-before-390.png` });
  await p.evaluate(() => { scrollTo(0, document.querySelector('#afterCard').getBoundingClientRect().top + scrollY - 70); });
  await p.screenshot({ path: `${SHOTS}/session-after-390.png` });

  const aiEnabled = await p.isEnabled('#draftBtn');
  if (aiEnabled) {
    await p.check('input[name=tone][value=warm]', { force: true });
    await p.click('#draftBtn');
    await p.waitForFunction(() => document.querySelector('#summaryText').value.length > 40 || document.querySelector('#draftErr').textContent, null, { timeout: 60000 });
    draftText = await p.inputValue('#summaryText');
    ok(draftText.length > 40 && !(await p.textContent('#draftErr')), 'phone: Draft summary fills the editable box', await p.textContent('#draftErr'));
    ok(!/private takeaway|Private thing|Sleep schedule/i.test(draftText), 'phone: draft leaves out private items and topics not in this session');
    await p.waitForFunction(() => /Saved/.test(document.querySelector('#sumStatus').textContent), null, { timeout: 8000 });
    ok(true, 'phone: draft saved to the session');
    await p.fill('#summaryText', draftText + '\n\nTEST edited by hand');
    await p.click('#saveSum');
    await p.waitForFunction(() => /Saved/.test(document.querySelector('#sumStatus').textContent));
    await p.click('#copySum');
    ok(/TEST edited by hand/.test(await p.evaluate(() => navigator.clipboard.readText())), 'phone: Copy puts the edited summary on the clipboard');
    await p.evaluate(() => { document.querySelector('#toast').hidden = true; scrollTo(0, document.querySelector('#summaryCard').getBoundingClientRect().top + scrollY - 70); });
    await p.screenshot({ path: `${SHOTS}/summary-390.png` });
  } else {
    out.push('SKIP AI draft (no AI binding on this server)');
    await p.locator('#summaryCard').screenshot({ path: `${SHOTS}/summary-390-local.png` });
  }

  // insights
  await tab(p, 'insights');
  ok(await p.isVisible('#moodChart circle.pt'), 'phone: mood chart has a point for today');
  ok(await p.isVisible('#baChart') && /\+2/.test(await p.textContent('#baChart')) && /\+2/.test(await p.textContent('#baSummary')), 'phone: before vs after shows +2 for the session');
  const words = await p.$$eval('#wordsChart text.label', (ts) => ts.map((t) => t.textContent).filter((x) => !/^\d+$/.test(x)));
  ok(words[0] === 'test' && words.length > 3 && !words.some((w) => ['the', 'and', 'i', 'has', 'been'].includes(w)), 'phone: recurring words listed without stopwords', words.join(','));
  ok(/TEST feeling steady/.test(await p.textContent('#moodList')), 'phone: recent check-ins listed');
  ok(await p.$eval('#moodChart', (e) => e.getBoundingClientRect().width <= 390), 'phone: chart fits the screen');
  await p.check('input[name=range][value="0"]', { force: true });
  ok(await p.isVisible('#moodChart'), 'phone: range switch re-draws the chart');
  await p.evaluate(() => { document.querySelector('#toast').hidden = true; scrollTo(0, 0); });
  await p.screenshot({ path: `${SHOTS}/insights-390.png`, fullPage: true });

  await tab(p, 'home');
  ok(/10-minute check-in/.test(await p.textContent('#homeHw')), 'phone: open homework shows on home');
  ok(!/chores/.test(await p.textContent('#homeStarred')), 'phone: covered topic left the starred list');
  await p.evaluate(() => { document.querySelector('#toast').hidden = true; });
  await p.screenshot({ path: `${SHOTS}/home-390.png`, fullPage: true });
  ok(external.length === 0, 'phone: no third-party requests', external.join(' '));
  ok(errors.length === 0, 'phone: no console errors', errors.join(' | '));
  // lock
  await p.click('#lockBtn');
  await p.waitForSelector('#login:not([hidden])');
  ok(await p.$eval('#app', (e) => e.hidden) && (await p.textContent('#tab-home')) === '', 'phone: Lock hides and clears the app');
  await p.reload(); await p.waitForSelector('#login:not([hidden])');
  ok(true, 'phone: still locked after reload');
  await ctx.close();
}

// ================= computer =================
{
  const { ctx, p, errors, external } = await open(1280, 860);
  await signIn(p, true);
  const cols = await p.$eval('.home-grid', (e) => getComputedStyle(e).gridTemplateColumns.split(' ').length);
  ok(cols === 2, 'desktop: home in two columns', cols);
  ok(await p.$eval('#tabs', (e) => getComputedStyle(e).position) !== 'fixed', 'desktop: tabs in the header');
  ok(/10-minute check-in/.test(await p.textContent('#homeHw')), 'desktop: homework visible (same data)');
  await p.screenshot({ path: `${SHOTS}/home-1280.png` });
  // settings: therapist
  await tab(p, 'settings');
  ok(await p.isChecked('#keepToggle'), 'desktop: keep-signed-in reflected in settings');
  await p.fill('#therapist', 'TEST Dr. Example');
  await p.click('#saveTherapist');
  await p.waitForFunction(() => document.querySelector('#therapist').value === 'TEST Dr. Example');
  // prep sheet
  await tab(p, 'home');
  await p.click('#homePrep');
  await p.waitForSelector('#prep:not([hidden]) h1');
  const prep = await p.textContent('#prep');
  ok(/Sleep schedule/.test(await p.textContent('#prepStarred')), 'desktop: prep sheet lists starred open topic');
  ok(/10-minute check-in/.test(await p.textContent('#prepHw')), 'desktop: prep sheet lists open homework');
  ok(!/Private thing|private takeaway/.test(prep) && /private item/.test(prep), 'desktop: prep sheet hides private items');
  ok(!/chores/.test(prep), 'desktop: covered topic not on prep sheet');
  ok(/TEST Dr\. Example/.test(prep), 'desktop: prep sheet shows therapist name');
  await p.screenshot({ path: `${SHOTS}/prep-1280.png` });
  await p.emulateMedia({ media: 'print' });
  ok(!(await p.isVisible('#prep .bar')) && !(await p.isVisible('#tabs')), 'desktop: print view hides buttons and nav');
  await p.emulateMedia({ media: 'screen' });
  await p.click('#prepClose');
  // check off from the week list + homework done
  await tab(p, 'week');
  await p.locator('[data-note]', { hasText: 'Sleep schedule' }).locator('[data-act=cover]').click();
  await p.waitForSelector('#wkCovered [data-note]:has-text("Sleep schedule")');
  ok(true, 'desktop: check off a topic from This week');
  await tab(p, 'home');
  while (await p.locator('#homeHw [data-act=done]').count()) {
    const n = await p.locator('#homeHw [data-act=done]').count();
    await p.locator('#homeHw [data-act=done]').first().check();
    await p.waitForFunction((k) => document.querySelectorAll('#homeHw [data-act=done]').length < k, n);
  }
  ok(true, 'desktop: checking homework done removes it from home');
  // dark mode
  await tab(p, 'settings');
  await p.check('input[name=theme][value=dark]', { force: true });
  const bg = await p.evaluate(() => getComputedStyle(document.body).backgroundColor);
  ok(bg !== 'rgb(255, 255, 255)' && /rgb\((\d+)/.exec(bg)[1] < 60, 'desktop: dark mode applies', bg);
  await tab(p, 'home');
  await p.screenshot({ path: `${SHOTS}/home-1280-dark.png` });
  await tab(p, 'settings');
  await p.check('input[name=theme][value=auto]', { force: true });
  // insights at desktop width
  await tab(p, 'insights');
  const icols = await p.$eval('.insights-grid', (e) => getComputedStyle(e).gridTemplateColumns.split(' ').length);
  ok(icols === 2 && await p.isVisible('#moodChart') && await p.isVisible('#baChart'), 'desktop: insights in two columns with charts', icols);
  await p.evaluate(() => { document.querySelector('#toast').hidden = true; scrollTo(0, 0); });
  await p.screenshot({ path: `${SHOTS}/insights-1280.png`, fullPage: true });
  // session-prep nudge for a session tomorrow
  await p.evaluate(async () => {
    const st = await (await fetch('/api/state')).json();
    const t = new Date(Date.parse(st.today + 'T12:00:00Z') + 864e5).toISOString().slice(0, 10);
    await fetch('/api/sessions', { method: 'POST', headers: { 'x-notes': '1', 'content-type': 'application/json' }, body: JSON.stringify({ date: t }) });
  });
  await p.reload(); await p.waitForSelector('#app:not([hidden])');
  ok(/tomorrow/.test(await p.textContent('#nudgePrep')), 'desktop: "Get ready" nudge for a session tomorrow');
  ok(!(await p.isVisible('#nudgeCheckin')), 'desktop: no check-in nudge (already checked in today)');
  await p.screenshot({ path: `${SHOTS}/home-1280-nudge.png` });
  await p.click('#nudgePrepBtn');
  await p.waitForSelector('#tab-sessions:not([hidden]) #beforeCard');
  ok(/Tomorrow/.test(await p.textContent('#tab-sessions h2')), 'desktop: Get ready opens the session with the before questions');
  await p.click('#beforeCard [data-before="3"]');
  await p.waitForSelector('#beforeCard [data-before="3"].on');
  await tab(p, 'home');
  ok(!(await p.isVisible('#nudgePrep')), 'desktop: nudge gone after a before-session check-in');
  await tab(p, 'settings');
  ok(external.length === 0, 'desktop: no third-party requests', external.join(' '));
  ok(errors.length === 0, 'desktop: no console errors', errors.join(' | '));

  // clean up all TEST data through the API in this signed-in browser, then lock
  const left = await p.evaluate(async () => {
    const H = { 'x-notes': '1', 'content-type': 'application/json' };
    const st = await (await fetch('/api/state')).json();
    for (const s of st.sessions) await fetch('/api/sessions/' + s.id, { method: 'DELETE', headers: H, body: '{}' });
    for (const n of st.notes) await fetch('/api/notes/' + n.id, { method: 'DELETE', headers: H, body: '{}' });
    for (const m of st.moods) await fetch('/api/moods/' + m.id, { method: 'DELETE', headers: H, body: '{}' });
    await fetch('/api/settings', { method: 'PUT', headers: H, body: JSON.stringify({ therapist: '' }) });
    const a = await (await fetch('/api/state')).json();
    return a.notes.length + a.sessions.length + a.items.length + a.moods.length + (a.settings.therapist ? 1 : 0);
  });
  ok(left === 0, 'desktop: TEST data deleted', left);
  await p.click('#lock2');
  await p.waitForSelector('#login:not([hidden])');
  ok(true, 'desktop: Lock now from settings');
  await ctx.close();
}
await browser.close();
if (draftText) console.log('--- UI draft ---\n' + draftText + '\n---');
console.log(out.join('\n'));
console.log(`\nUI: ${pass} passed, ${fail} failed (${t0.toISOString()} -> ${new Date().toISOString()})`);
process.exit(fail ? 1 : 0);
