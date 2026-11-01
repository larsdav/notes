// Headless UI tests at 390px (phone) and 1280px (computer) + screenshots. Uses clearly fake "TEST" data and
// deletes it at the end. Signed in with a test Cloudflare Access token (see test/access-dev.mjs). LOCAL ONLY.
//   BASE=... SHOTS=/tmp/wn-shots CHROME=/path/to/chrome node test/ui.mjs
import { chromium } from 'playwright-core';
import { mkdirSync } from 'node:fs';
import { authHeaders, DEV } from './access-dev.mjs';
const BASE = process.env.BASE.replace(/\/$/, '');
const ORIGIN = new URL(BASE).origin;
const SHOTS = process.env.SHOTS || '/tmp/wn-shots';
mkdirSync(SHOTS, { recursive: true });
let pass = 0, fail = 0; const out = [];
const ok = (c, n, x = '') => { c ? pass++ : fail++; out.push(`${c ? 'PASS' : 'FAIL'} ${n}${!c && x ? ' — ' + x : ''}`); };
const t0 = new Date();
const browser = await chromium.launch({ executablePath: process.env.CHROME || '/usr/bin/google-chrome', args: ['--no-sandbox'] });

// Signed in through "Access": every request from the page carries the test token. Service workers are blocked so
// every request goes through the page (and gets the header).
async function open(width, height) {
  const auth = await authHeaders();
  const ctx = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: width < 500 ? 2 : 1, timezoneId: 'America/Chicago', permissions: ['clipboard-read', 'clipboard-write'], extraHTTPHeaders: auth, serviceWorkers: 'block' });
  const p = await ctx.newPage();
  const errors = []; p.on('pageerror', (e) => errors.push(e.message)); p.on('console', (m) => { if (m.type() === 'error' && !/status of 40[0134]/.test(m.text())) errors.push(m.text()); });
  const external = []; p.on('request', (r) => { if (!r.url().startsWith(ORIGIN)) external.push(r.url()); });
  p.on('dialog', (d) => d.accept());
  await p.goto(BASE + '/');
  return { ctx, p, errors, external, signOutAccess: () => ctx.setExtraHTTPHeaders({}), signInAccess: async () => ctx.setExtraHTTPHeaders(await authHeaders()) };
}
async function signIn(p) {
  await p.waitForSelector('#app:not([hidden])');
}
const tab = (p, t) => p.click(`#tabs button[data-tab=${t}]`);
const settle = (p) => p.waitForLoadState('networkidle').catch(() => {});

let draftText = '';
// ================= phone =================
{
  const { ctx, p, errors, external } = await open(390, 844);
  ok(await p.title() === 'Notes', 'phone: title is Notes');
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
  // the Access sign-in runs out: Access answers API calls with a redirect to its sign-in page
  await p.route('**/api/state', (r) => r.fulfill({ status: 302, headers: { location: `https://${DEV.team}/cdn-cgi/access/login/x` } }));
  await tab(p, 'week'); await p.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await p.waitForSelector('#login:not([hidden])');
  ok(await p.$eval('#app', (e) => e.hidden) && (await p.textContent('#tab-home')) === '', 'phone: an expired Access sign-in hides and clears the app');
  ok(/sign-in ran out/.test(await p.textContent('#loginMsg')) && !/therap|session/i.test(await p.textContent('#login')), 'phone: signed-out screen says so, and is neutral');
  await p.screenshot({ path: `${SHOTS}/login-390.png` });
  await p.unroute('**/api/state');
  await p.click('#signInBtn');
  await p.waitForSelector('#app:not([hidden])');
  ok(true, 'phone: Sign in carries on when Access is signed in again');
  // Sign out goes to the Access sign-out page
  await Promise.all([p.waitForURL('**/cdn-cgi/access/logout'), p.click('#lockBtn')]);
  ok(true, 'phone: Sign out goes to /cdn-cgi/access/logout');
  await ctx.close();
}

// ================= computer =================
{
  const { ctx, p, errors, external } = await open(1280, 860);
  await signIn(p);
  const cols = await p.$eval('.home-grid', (e) => getComputedStyle(e).gridTemplateColumns.split(' ').length);
  ok(cols === 2, 'desktop: home in two columns', cols);
  ok(await p.$eval('#tabs', (e) => getComputedStyle(e).position) !== 'fixed', 'desktop: tabs in the header');
  ok(/10-minute check-in/.test(await p.textContent('#homeHw')), 'desktop: homework visible (same data)');
  await p.screenshot({ path: `${SHOTS}/home-1280.png` });
  // settings: therapist
  await tab(p, 'settings');
  ok((await p.textContent('#tab-settings')).includes('Signed in as ' + DEV.email), 'desktop: settings show who is signed in');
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
  await Promise.all([p.waitForURL('**/cdn-cgi/access/logout'), p.click('#lock2')]);
  ok(true, 'desktop: Sign out from settings');
  await ctx.close();
}
// ================= newer features (phone) =================
{
  const { ctx, p, errors, external, signOutAccess, signInAccess } = await open(390, 844);
  await signIn(p);
  const state = () => p.evaluate(async () => (await fetch('/api/state')).json());
  const hideToast = () => p.evaluate(() => { document.querySelector('#toast').hidden = true; });

  // "Keep added topics private" stays ticked between adds
  await tab(p, 'sessions');
  await p.click('#newSess');
  await p.waitForSelector('#beforeCard');
  await p.check('#beforePrivate');
  await p.fill('#pr-before-weigh', 'TEST private topic one');
  await p.fill('#pr-before-want', 'TEST private topic two');
  await p.locator('#beforeCard .prompt', { has: p.locator('#pr-before-weigh') }).locator('[data-kind=topic]').click();
  await p.waitForFunction(() => document.querySelector('#pr-before-weigh').value === '');
  ok(await p.isChecked('#beforePrivate'), 'features: "Keep added topics private" stays ticked after adding one');
  await p.locator('#beforeCard .prompt', { has: p.locator('#pr-before-want') }).locator('[data-kind=topic]').click();
  await p.waitForFunction(() => document.querySelector('#pr-before-want').value === '');
  const priv = (await state()).notes.filter((n) => /TEST private topic/.test(n.text));
  ok(priv.length === 2 && priv.every((n) => n.private), 'features: both answers were added as private', JSON.stringify(priv.map((n) => n.private)));

  // erasing the composer drops the note it had autosaved
  await tab(p, 'week');
  await p.fill('#compose', 'TEST will be erased');
  await p.waitForFunction(() => document.querySelector('#composeStatus').textContent === 'Saved', null, { timeout: 8000 });
  await p.fill('#compose', '');
  await p.click('#composeAdd');
  await p.waitForFunction(() => /Write something first/.test(document.querySelector('#toast').textContent));
  ok(!(await state()).notes.some((n) => n.text === 'TEST will be erased'), 'features: clearing the composer deletes its autosaved note');

  // delete with undo
  const card = () => p.locator('[data-note]', { hasText: 'TEST private topic one' });
  await card().locator('[data-act=delete]').click();
  await p.waitForFunction(() => ![...document.querySelectorAll('[data-note] .txt')].some((e) => e.textContent === 'TEST private topic one'));
  ok(/Note deleted/.test(await p.textContent('#toast')) && await p.isVisible('.toast-btn'), 'features: delete shows Undo');
  await p.click('.toast-btn');
  await card().waitFor();
  await p.waitForTimeout(6500);
  ok(await card().count() === 1 && (await state()).notes.some((n) => n.text === 'TEST private topic one'), 'features: Undo brings the note back and it is never deleted');
  await card().locator('[data-act=delete]').click();
  await p.waitForTimeout(6800);
  ok(!(await state()).notes.some((n) => n.text === 'TEST private topic one'), 'features: without Undo the note is deleted after a few seconds');

  // mood tags
  await tab(p, 'home');
  await p.click('#checkinCard [data-mood="3"]');
  await p.check('[data-tag=sleep]');
  await p.click('#moodSave');
  await p.waitForFunction(() => /Checked in/.test(document.querySelector('#toast').textContent));
  ok(JSON.stringify((await state()).moods.at(-1).tags) === '["sleep"]', 'features: check-in saved with a tag');
  ok(!(await p.isChecked('[data-tag=sleep]')), 'features: tag boxes clear after saving');
  await tab(p, 'insights');
  ok(/Sleep/.test(await p.textContent('#tagList')), 'features: Insights shows mood by tag');

  // restore from a backup file, then use an earlier summary version
  const today = (await state()).today;
  const backup = { app: 'Notes', settings: {}, notes: [], items: [], mood_checkins: [],
    sessions: [{ id: 900001, date: today, discussed: 'TEST restored walrus talk', discussed_private: 0, summary: 'TEST summary now', summary_tone: 'warm', summary_at: 1, created_at: 1, updated_at: 1 }],
    summary_versions: [{ id: 900001, session_id: 900001, text: 'TEST older summary', tone: 'short', created_at: Date.now() - 864e5 }] };
  await tab(p, 'settings');
  await p.setInputFiles('#restoreFile', { name: 'notes-backup-TEST.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(backup)) });
  await p.waitForFunction(() => /Added back 1 session, 1 summary version/.test(document.querySelector('#toast').textContent), null, { timeout: 8000 });
  ok(true, 'features: restore from a backup file');

  // search finds it and opens the session
  await p.click('#searchBtn');
  await p.fill('#q', 'walrus restored');
  await p.waitForSelector('.result');
  ok(/1 result/.test(await p.textContent('#resultCount')) && (await p.innerHTML('.result')).includes('<mark>'), 'features: search matches all words and highlights them');
  await p.screenshot({ path: `${SHOTS}/search-390.png` });
  await p.click('.result');
  await p.waitForSelector('#tab-sessions:not([hidden]) #summaryText');
  ok((await p.inputValue('#discussed')) === 'TEST restored walrus talk' && await p.isHidden('#search'), 'features: a search result opens its session');
  await p.click('#versions > summary');
  await p.waitForSelector('#versionList [data-ver]');
  await p.click('#versionList [data-act=restore]');
  await p.waitForFunction(() => document.querySelector('#summaryText').value === 'TEST older summary');
  await p.waitForFunction(() => document.querySelectorAll('#versionList [data-ver]').length === 2);
  ok(/TEST summary now/.test(await p.textContent('#versionList')), 'features: "Use this" restores a version and keeps the replaced one');

  // "Keep private" on what we discussed that can't be saved (offline) doesn't stay ticked
  await p.route('**/api/sessions/900001', (r) => (r.request().method() === 'PUT' ? r.abort('internetdisconnected') : r.continue()));
  await p.check('#discPrivate');
  await p.waitForFunction(() => /Couldn't reach the server/.test(document.querySelector('#toast').textContent));
  ok(!(await p.isChecked('#discPrivate')) && !(await state()).sessions.find((s) => s.id === 900001).discussed_private, 'features: "Keep private" that was not saved is shown unticked');
  await p.unroute('**/api/sessions/900001');
  for (let i = errors.length; i--;) if (/ERR_INTERNET_DISCONNECTED/.test(errors[i])) errors.splice(i, 1); // the failure caused above

  // signed out mid-typing: the text is saved after signing back in
  await p.fill('#discussed', 'TEST restored walrus talk, and more');
  await p.waitForFunction(() => document.querySelector('#discStatus').textContent === 'Saved', null, { timeout: 8000 });
  await signOutAccess();
  await p.fill('#discussed', 'TEST typed after the session ended');
  await p.waitForSelector('#login:not([hidden])', { timeout: 8000 });
  ok(/what you were typing will be saved/.test(await p.textContent('#loginMsg')), 'features: signed out mid-typing says the text will be saved');
  await signInAccess(); await p.click('#signInBtn');
  await p.waitForSelector('#app:not([hidden]) #discussed');
  ok((await p.inputValue('#discussed')) === 'TEST typed after the session ended' && (await state()).sessions.find((s) => s.id === 900001).discussed === 'TEST typed after the session ended', 'features: after signing back in, the text is saved and the session is still open');

  // signed out just as "Keep private" is ticked in the composer: the note is still added as private
  await tab(p, 'week');
  await p.fill('#compose', 'TEST composer heron');
  await p.waitForFunction(() => document.querySelector('#composeStatus').textContent === 'Saved', null, { timeout: 8000 });
  await signOutAccess();
  await p.check('#composePrivate');
  await p.waitForSelector('#login:not([hidden])', { timeout: 8000 });
  await signInAccess(); await p.click('#signInBtn');
  await p.waitForSelector('#app:not([hidden])');
  await tab(p, 'week');
  await p.click('#composeAdd');
  await p.waitForFunction(() => /Note added/.test(document.querySelector('#toast').textContent), null, { timeout: 8000 });
  const heron = (await state()).notes.find((n) => n.text === 'TEST composer heron');
  ok(heron && heron.private === 1, 'features: "Keep private" ticked while signed out still makes the note private', heron && heron.private);
  await tab(p, 'sessions');

  // repeating sessions: with only today's written session left, weekly adds one a week out
  await p.evaluate(async () => { const st = await (await fetch('/api/state')).json(); for (const s of st.sessions) if (s.id !== 900001) await fetch('/api/sessions/' + s.id, { method: 'DELETE', headers: { 'x-notes': '1', 'content-type': 'application/json' }, body: '{}' }); });
  await tab(p, 'settings');
  await p.check('input[name=repeat][value="7"]', { force: true });
  await p.waitForFunction(() => /Sessions repeat/.test(document.querySelector('#toast').textContent));
  const st7 = await state();
  const weekOut = new Date(Date.parse(today + 'T12:00:00Z') + 7 * 864e5).toISOString().slice(0, 10);
  ok(st7.settings.repeat_every === 7 && st7.week.nextSession && st7.week.nextSession.date === weekOut, 'features: weekly repeat adds the next session a week out', st7.week.nextSession && st7.week.nextSession.date);
  await tab(p, 'home');
  ok(!/No upcoming/.test(await p.textContent('#nextLine')), 'features: Home shows the added session');
  await tab(p, 'settings');
  await p.check('input[name=repeat][value="0"]', { force: true });
  await p.waitForFunction(() => /no longer repeat/.test(document.querySelector('#toast').textContent));

  ok(external.length === 0, 'features: no third-party requests', external.join(' '));
  ok(errors.length === 0, 'features: no console errors', errors.join(' | '));
  const left = await p.evaluate(async () => {
    const H = { 'x-notes': '1', 'content-type': 'application/json' };
    const st = await (await fetch('/api/state')).json();
    for (const s of st.sessions) await fetch('/api/sessions/' + s.id, { method: 'DELETE', headers: H, body: '{}' });
    for (const n of st.notes) await fetch('/api/notes/' + n.id, { method: 'DELETE', headers: H, body: '{}' });
    for (const m of st.moods) await fetch('/api/moods/' + m.id, { method: 'DELETE', headers: H, body: '{}' });
    const a = await (await fetch('/api/state')).json();
    return a.notes.length + a.sessions.length + a.items.length + a.moods.length;
  });
  ok(left === 0, 'features: TEST data deleted', left);
  await ctx.close();
}
await browser.close();
if (draftText) console.log('--- UI draft ---\n' + draftText + '\n---');
console.log(out.join('\n'));
console.log(`\nUI: ${pass} passed, ${fail} failed (${t0.toISOString()} -> ${new Date().toISOString()})`);
process.exit(fail ? 1 : 0);
