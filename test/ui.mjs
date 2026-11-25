// Headless UI tests at 390px (phone) and 1280px (computer) + screenshots. Uses clearly fake "TEST" data and
// deletes it at the end. Signed in with a test Cloudflare Access token (see test/access-dev.mjs). LOCAL ONLY.
//   BASE=... SHOTS=/tmp/wn-shots CHROME=/path/to/chrome node test/ui.mjs
// In-page calls use relative addresses ("api/state"), so the test runs at the app's own address and inside Home
// (BASE=http://localhost:8790/notes, see larsdav/home AGENTS.md).
import { chromium } from 'playwright-core';
import { mkdirSync } from 'node:fs';
import { authHeaders, DEV } from './access-dev.mjs';
const BASE = process.env.BASE.replace(/\/$/, '');
const ORIGIN = new URL(BASE).origin;
const BASE_PATH = new URL(BASE).pathname.replace(/\/$/, ''); // '' at the app's own address, '/notes' inside Home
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
  ok(/David/.test(await p.textContent('#todayHead')) && /^\w+day, \w+ \d+$/.test(await p.textContent('#todayHead h2')), 'phone: Today shows the date and a greeting', await p.textContent('#todayHead'));
  ok(await p.isVisible('#compose') && !(await p.$('#checkinCard')) && !(await p.$('#nudgeCheckin')) && !(await p.$('#streak')), 'phone: opens on the writing box; no check-in card, nudge or streak');
  ok((await p.$eval('#compose', (e) => e.getBoundingClientRect().height)) > 180 && (await p.$$eval('#tabs span', (xs) => xs.map((x) => x.textContent).join())) === 'Today,Journal,Sessions,Insights,Settings', 'phone: a large writing box, and the tabs are Today, Journal, Sessions, Insights, Settings');
  const nav = await p.$eval('#tabs', (e) => getComputedStyle(e).position);
  ok(nav === 'fixed', 'phone: bottom tab bar', nav);

  // an entry with an optional mood and tags
  ok(!(await p.$eval('#composeMore', (e) => e.open)), 'phone: mood, tags and date are tucked away until asked for');
  await p.fill('#compose', 'TEST feeling steady today');
  await p.click('#composeMore summary');
  await p.click('#composeMood [data-cmood="4"]');
  ok(await p.getAttribute('#composeMood [data-cmood="4"]', 'aria-pressed') === 'true', 'phone: tapping 4 selects it');
  await p.check('#composeTags [data-ctag=sleep]');
  await p.click('#composeAdd');
  await p.waitForSelector('#todayList [data-note]');
  const first = await p.textContent('#todayList');
  ok(/4 · Good/.test(first) && /Sleep/.test(first) && (await p.inputValue('#compose')) === '' && !(await p.$eval('#composeMore', (e) => e.open)), 'phone: entry saved with its mood and tag; the box is cleared', first);
  ok(await p.$eval('#compose', (e) => e.tagName === 'TEXTAREA' && !e.readOnly && e.maxLength === 20000), 'phone: the writing box is a normal text box (keyboard dictation works) with room for a long entry');

  // add notes from the composer
  await p.fill('#compose', 'TEST Communication around chores: I go quiet when I feel criticized');
  await p.check('#composeStar');
  await p.click('#composeAdd');
  await p.waitForFunction(() => document.querySelector('#compose').value === '' && !document.querySelector('#composeAdd').disabled); // saved and reset, so the next fill is not wiped by it
  await p.waitForSelector('#todayList [data-note]');
  for (const [txt, priv] of [['TEST Sleep schedule has been off', false], ['TEST Private thing just for me', true]]) {
    await p.fill('#compose', txt);
    if (priv) await p.check('#composePrivate');
    await p.click('#composeAdd');
    await p.waitForFunction(() => document.querySelector('#compose').value === '' && !document.querySelector('#composeAdd').disabled);
    await p.waitForFunction((t) => [...document.querySelectorAll('#todayList .txt')].some((e) => e.textContent === t), txt);
  }
  // autosave: type and wait without pressing Add
  await p.fill('#compose', 'TEST Autosaved thought');
  await p.waitForFunction(() => document.querySelector('#composeStatus').textContent === 'Saved', null, { timeout: 8000 });
  ok(true, 'phone: composer autosaves while typing');
  await p.click('#composeAdd');
  await p.waitForFunction(() => document.querySelectorAll('#todayList [data-note]').length === 5);
  ok(true, 'phone: 5 TEST entries under Earlier today');
  const sleepCard = p.locator('#todayList [data-note]', { hasText: 'TEST Sleep schedule' });
  await sleepCard.locator('[data-act=star]').click();
  await p.waitForFunction(() => [...document.querySelectorAll('#todayList [data-note].starred')].length === 2);
  ok(true, 'phone: flag an entry for the session');
  ok(!(await p.$('[data-act=cover]')), 'phone: entries have no check-off button');
  ok(/private/.test(await p.locator('#todayList [data-note]', { hasText: 'TEST Private thing' }).textContent()), 'phone: private tag shown');
  const stamp = await p.locator('#todayList [data-note] .when').first().textContent();
  ok(/^\d+:\d\d [AP]M$/.test(stamp), 'phone: time shown in Chicago time', stamp);
  // edit
  const auto = p.locator('#todayList [data-note]', { hasText: 'TEST Autosaved thought' });
  await auto.locator('[data-act=edit]').click();
  await p.fill('#todayList [data-note] textarea.edit', 'TEST Autosaved thought (edited)');
  await p.waitForFunction(() => (document.querySelector('#todayList [data-note] [data-status]') || {}).textContent === 'Saved', null, { timeout: 8000 });
  await p.locator('#todayList [data-note]', { has: p.locator('textarea.edit') }).locator('[data-act=edit]').click();
  await p.waitForSelector('#todayList >> text=TEST Autosaved thought (edited)');
  ok(true, 'phone: edit an entry (autosaved)');
  await p.evaluate(() => { document.querySelector('#toast').hidden = true; scrollTo(0, 0); });
  await p.screenshot({ path: `${SHOTS}/today-390.png` });
  // delete the edited one
  await p.locator('#todayList [data-note]', { hasText: 'edited' }).locator('[data-act=delete]').click();
  await p.waitForFunction(() => document.querySelectorAll('#todayList [data-note]').length === 4);
  ok(true, 'phone: delete an entry');

  // the journal: this month's calendar and the entries by day
  await tab(p, 'journal');
  ok(await p.isVisible('#cal .day.today.has') && /4 entries this month/.test(await p.textContent('#calNote')) && (await p.locator('#journalList [data-note]').count()) === 4, 'phone: Journal shows the month, marks today, and lists the entries', await p.textContent('#calNote'));
  ok(/^Today, /.test(await p.textContent('#journalList .day-h h3')) && await p.isDisabled('#calNext'), 'phone: entries are grouped under their day; no month after this one');
  await p.evaluate(() => { document.querySelector('#toast').hidden = true; scrollTo(0, 0); });
  await p.screenshot({ path: `${SHOTS}/journal-390.png` });

  await tab(p, 'sessions');
  const starredHome = await p.textContent('#homeStarred');
  ok(/chores/.test(starredHome) && /Sleep/.test(starredHome) && !/feeling steady/.test(starredHome), 'phone: flagged entries are the topics on Sessions');

  // session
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
  ok(+(await p.textContent('#statEntries')) >= 5 && (await p.textContent('#statDays')) === '1' && await p.isVisible('#writingChart rect.bar'), 'phone: writing counts and the words-per-week chart', await p.textContent('#stats'));
  ok(!(await p.$('#statStreak')) && !/streak/i.test(await p.textContent('#tab-insights')), 'phone: no streak anywhere');
  ok(await p.$eval('#moodChart', (e) => e.getBoundingClientRect().width <= 390), 'phone: chart fits the screen');
  await p.check('input[name=range][value="0"]', { force: true });
  ok(await p.isVisible('#moodChart'), 'phone: range switch re-draws the chart');
  await p.evaluate(() => { document.querySelector('#toast').hidden = true; scrollTo(0, 0); });
  await p.screenshot({ path: `${SHOTS}/insights-390.png`, fullPage: true });

  await tab(p, 'sessions'); await p.click('#backSess');
  ok(/10-minute check-in/.test(await p.textContent('#homeHw')), 'phone: open homework shows on Sessions');
  ok(!/chores/.test(await p.textContent('#homeStarred')), 'phone: covered topic left the topics list');
  await p.evaluate(() => { document.querySelector('#toast').hidden = true; });
  await p.screenshot({ path: `${SHOTS}/sessions-390.png`, fullPage: true });
  await tab(p, 'journal');
  ok(/★ discussed/.test(await p.locator('#journalList [data-note]', { hasText: 'chores' }).textContent()), 'phone: the covered entry stays in the journal, marked as discussed');
  await tab(p, 'today');
  ok(/topics? to bring/.test(await p.textContent('#sessLine')) && /homework open/.test(await p.textContent('#sessLine')), 'phone: Today has one quiet line about therapy', await p.textContent('#sessLine'));
  await p.screenshot({ path: `${SHOTS}/home-390.png`, fullPage: true });
  ok(external.length === 0, 'phone: no third-party requests', external.join(' '));
  ok(errors.length === 0, 'phone: no console errors', errors.join(' | '));
  // the Access sign-in runs out: Access answers API calls with a redirect to its sign-in page
  await p.route('**/api/state', (r) => r.fulfill({ status: 302, headers: { location: `https://${DEV.team}/cdn-cgi/access/login/x` } }));
  await tab(p, 'journal'); await p.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await p.waitForSelector('#login:not([hidden])');
  ok(await p.$eval('#app', (e) => e.hidden) && (await p.textContent('#todayBelow')) + (await p.textContent('#tab-journal')) === '', 'phone: an expired Access sign-in hides and clears the app');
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
  ok(await p.isVisible('#compose') && (await p.$eval('#compose', (e) => e.getBoundingClientRect().width)) > 500, 'desktop: opens on the writing box');
  await p.screenshot({ path: `${SHOTS}/today-1280.png` });
  await tab(p, 'sessions');
  const cols = await p.$eval('.home-grid', (e) => getComputedStyle(e).gridTemplateColumns.split(' ').length);
  ok(cols === 2, 'desktop: topics and homework side by side', cols);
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
  await tab(p, 'sessions');
  await p.click('#sessPrep');
  await p.waitForSelector('#prep:not([hidden]) h1');
  const prep = await p.textContent('#prep');
  ok(/Sleep schedule/.test(await p.textContent('#prepStarred')), 'desktop: prep sheet lists starred open topic');
  ok(/10-minute check-in/.test(await p.textContent('#prepHw')), 'desktop: prep sheet lists open homework');
  ok(!/Private thing|private takeaway/.test(prep), 'desktop: prep sheet hides private items');
  ok(!(await p.$('#prepOpen')) && !/feeling steady/.test(prep), 'desktop: entries that are not flagged are not on the prep sheet');
  ok(!/chores/.test(prep), 'desktop: covered topic not on prep sheet');
  ok(/TEST Dr\. Example/.test(prep), 'desktop: prep sheet shows therapist name');
  await p.screenshot({ path: `${SHOTS}/prep-1280.png` });
  await p.emulateMedia({ media: 'print' });
  ok(!(await p.isVisible('#prep .bar')) && !(await p.isVisible('#tabs')), 'desktop: print view hides buttons and nav');
  await p.emulateMedia({ media: 'screen' });
  await p.click('#prepClose');
  // un-flag from the journal + homework done
  await tab(p, 'journal');
  await p.locator('#journalList [data-note]', { hasText: 'Sleep schedule' }).locator('[data-act=star]').click();
  await p.waitForFunction(() => ![...document.querySelectorAll('#journalList [data-note].starred')].some((e) => /Sleep schedule/.test(e.textContent)));
  await tab(p, 'sessions');
  ok(!/Sleep schedule/.test(await p.textContent('#tab-sessions .home-grid')), 'desktop: un-flagging an entry in the journal takes it off the topics');
  while (await p.locator('#homeHw [data-act=done]').count()) {
    const n = await p.locator('#homeHw [data-act=done]').count();
    await p.locator('#homeHw [data-act=done]').first().check();
    await p.waitForFunction((k) => document.querySelectorAll('#homeHw [data-act=done]').length < k, n);
  }
  ok(true, 'desktop: checking homework done removes it from Sessions');
  // dark mode
  await tab(p, 'settings');
  await p.check('input[name=theme][value=dark]', { force: true });
  const bg = await p.evaluate(() => getComputedStyle(document.body).backgroundColor);
  ok(bg !== 'rgb(255, 255, 255)' && /rgb\((\d+)/.exec(bg)[1] < 60, 'desktop: dark mode applies', bg);
  await tab(p, 'journal');
  await p.screenshot({ path: `${SHOTS}/journal-1280-dark.png` });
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
    const st = await (await fetch('api/state')).json();
    const t = new Date(Date.parse(st.today + 'T12:00:00Z') + 864e5).toISOString().slice(0, 10);
    await fetch('api/sessions', { method: 'POST', headers: { 'x-notes': '1', 'content-type': 'application/json' }, body: JSON.stringify({ date: t }) });
  });
  // a refresh keeps the tab named in the address; Back does not step through tabs
  await tab(p, 'journal');
  ok(await p.evaluate(() => location.hash) === '#journal', 'refresh: the tab is in the address');
  const hist = await p.evaluate(() => history.length);
  await tab(p, 'insights'); await tab(p, 'sessions');
  ok(await p.evaluate(() => history.length) === hist, 'refresh: tapping tabs adds no history entries');
  await p.reload(); await p.waitForSelector('#app:not([hidden])');
  await p.waitForSelector('#tab-sessions:not([hidden])');
  ok(true, 'refresh: still on Sessions after a reload');
  await p.goto(BASE + '/#nonsense'); await p.reload(); await p.waitForSelector('#app:not([hidden])');
  await p.waitForSelector('#tab-today:not([hidden])');
  ok(true, 'refresh: an unknown address opens Today');
  await p.goto(BASE + '/'); await p.waitForSelector('#app:not([hidden])'); // the address without a tab opens Today
  ok(/Session tomorrow/.test(await p.textContent('#sessLine')) && /Get ready/.test(await p.textContent('#sessLine')), 'desktop: the therapy line says "Get ready" for a session tomorrow', await p.textContent('#sessLine'));
  await p.screenshot({ path: `${SHOTS}/home-1280-nudge.png` });
  await p.click('#sessLine');
  await p.waitForSelector('#tab-sessions:not([hidden]) #beforeCard');
  ok(/Tomorrow/.test(await p.textContent('#tab-sessions h2')), 'desktop: Get ready opens the session with the before questions');
  await p.click('#beforeCard [data-before="3"]');
  await p.waitForSelector('#beforeCard [data-before="3"].on');
  await tab(p, 'today');
  ok(!/Get ready/.test(await p.textContent('#sessLine')), 'desktop: "Get ready" gone after the mood going in is logged');
  await tab(p, 'settings');
  ok(external.length === 0, 'desktop: no third-party requests', external.join(' '));
  ok(errors.length === 0, 'desktop: no console errors', errors.join(' | '));

  // clean up all TEST data through the API in this signed-in browser, then lock
  const left = await p.evaluate(async () => {
    const H = { 'x-notes': '1', 'content-type': 'application/json' };
    const st = await (await fetch('api/state')).json();
    for (const s of st.sessions) await fetch('api/sessions/' + s.id, { method: 'DELETE', headers: H, body: '{}' });
    for (const n of st.notes) await fetch('api/notes/' + n.id, { method: 'DELETE', headers: H, body: '{"discard":true}' });
    for (const m of st.moods) await fetch('api/moods/' + m.id, { method: 'DELETE', headers: H, body: '{}' });
    await fetch('api/settings', { method: 'PUT', headers: H, body: JSON.stringify({ therapist: '' }) });
    const a = await (await fetch('api/state')).json();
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
  const state = () => p.evaluate(async () => (await fetch('api/state')).json());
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

  // erasing the composer drops the entry it had autosaved
  await tab(p, 'today');
  await p.fill('#compose', 'TEST will be erased');
  await p.waitForFunction(() => document.querySelector('#composeStatus').textContent === 'Saved', null, { timeout: 8000 });
  await p.fill('#compose', '');
  await p.click('#composeAdd');
  await p.waitForFunction(() => /Write something to save\./.test((document.querySelector('#compose-err') || {}).textContent || ''));
  ok(!(await state()).notes.some((n) => n.text === 'TEST will be erased'), 'features: clearing the composer deletes its autosaved note');

  // delete with undo
  const card = () => p.locator('#todayList [data-note]', { hasText: 'TEST private topic one' });
  await card().locator('[data-act=delete]').click();
  await p.waitForFunction(() => ![...document.querySelectorAll('[data-note] .txt')].some((e) => e.textContent === 'TEST private topic one'));
  ok(/Entry deleted/.test(await p.textContent('#toast')) && await p.isVisible('.toast-btn'), 'features: delete shows Undo');
  await p.click('.toast-btn');
  await card().waitFor();
  await p.waitForTimeout(6500);
  ok(await card().count() === 1 && (await state()).notes.some((n) => n.text === 'TEST private topic one'), 'features: Undo brings the note back and it is never deleted');
  await card().locator('[data-act=delete]').click();
  await p.waitForTimeout(6800);
  ok(!(await state()).notes.some((n) => n.text === 'TEST private topic one'), 'features: without Undo the note is deleted after a few seconds');

  // mood and tags are part of an entry
  await p.fill('#compose', 'TEST tagged entry');
  await p.click('#composeMore summary');
  await p.click('#composeMood [data-cmood="3"]');
  await p.check('#composeTags [data-ctag=sleep]');
  await p.click('#composeAdd');
  await p.waitForFunction(() => /Saved to your journal/.test(document.querySelector('#toast').textContent));
  const tagged = (await state()).notes.find((n) => n.text === 'TEST tagged entry');
  ok(tagged && tagged.mood === 3 && JSON.stringify(tagged.tags) === '["sleep"]', 'features: entry saved with a mood and a tag', JSON.stringify(tagged));
  ok(!(await p.isChecked('#composeTags [data-ctag=sleep]')) && !(await p.$('#composeMood .on')), 'features: mood and tag clear after saving');
  await tab(p, 'insights');
  ok(/Sleep/.test(await p.textContent('#tagList')), 'features: Insights shows mood by tag');

  // back-dating: pick a day in the calendar and write for it
  const dayOfMs = (ms) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));
  await tab(p, 'journal');
  await p.click('#calPrev');
  await p.click('#cal [data-cal$="-15"]');
  const past = await p.getAttribute('#cal .day.sel', 'data-cal');
  ok(/Nothing written on this day/.test(await p.textContent('#journalList')), 'features: an empty day says so');
  await p.click('#journalList [data-write]');
  ok(await p.isVisible('#compose') && (await p.inputValue('#composeDay')) === past, 'features: "Write for this day" opens the writing box with that date');
  await p.fill('#compose', 'TEST back-dated ibis entry');
  await p.click('#composeAdd');
  await p.waitForFunction(() => /Saved to /.test(document.querySelector('#toast').textContent));
  const backNote = (await state()).notes.find((n) => n.text === 'TEST back-dated ibis entry');
  ok(backNote && dayOfMs(backNote.created_at) === past && (await p.inputValue('#composeDay')) === '', 'features: the entry is saved on that day, and the date box resets', backNote && dayOfMs(backNote.created_at));
  await tab(p, 'journal');
  ok(/ibis/.test(await p.textContent('#journalList')) && await p.isVisible(`#cal [data-cal="${past}"].has`), 'features: it shows in the journal on that day');
  // change its mood and its date while editing
  await p.click('#journalList [data-act=edit]');
  await p.click('#journalList [data-emood="5"]');
  await p.waitForSelector('#journalList [data-emood="5"].on');
  const moved = past.slice(0, 8) + '14';
  await p.fill('#journalList [data-eday]', moved);
  await p.waitForFunction(() => /Moved to/.test(document.querySelector('#toast').textContent));
  const after = (await state()).notes.find((n) => n.id === backNote.id);
  ok(after.mood === 5 && dayOfMs(after.created_at) === moved && (await p.getAttribute('#cal .day.sel', 'data-cal')) === moved && /ibis/.test(await p.textContent('#journalList')), 'features: editing can set the mood and move the entry to another day', JSON.stringify([after.mood, dayOfMs(after.created_at)]));
  await p.click('#journalList [data-act=edit]');
  await p.waitForFunction(() => !document.querySelector('#journalList textarea'));

  // an old check-in (from before mood was part of an entry) shows in the journal on its day; on this day
  const monthAgo = await p.evaluate(async () => {
    const H = { 'x-notes': '1', 'content-type': 'application/json' };
    await fetch('api/moods', { method: 'POST', headers: H, body: JSON.stringify({ score: 2, note: 'TEST old check-in osprey', tags: ['work'] }) });
    const today = (await (await fetch('api/state')).json()).today, d = +today.slice(8, 10);
    const t = new Date(Date.UTC(+today.slice(0, 4), +today.slice(5, 7) - 2, d));
    if (t.getUTCDate() !== d) return null;
    const day = t.toISOString().slice(0, 10);
    await fetch('api/notes', { method: 'POST', headers: H, body: JSON.stringify({ text: 'TEST a month ago kestrel', day }) });
    return day;
  });
  await p.goto(BASE + '/'); await p.waitForSelector('#app:not([hidden])'); // the address without a tab opens Today
  if (monthAgo) {
    ok(/A month ago/.test(await p.textContent('#onThisDay')) && /kestrel/.test(await p.textContent('#onThisDay')), 'features: Today shows what was written on this day a month ago');
    await p.click('#onThisDay [data-day]');
    ok(await p.isVisible('#tab-journal') && (await p.getAttribute('#cal .day.sel', 'data-cal')) === monthAgo && /kestrel/.test(await p.textContent('#journalList')), 'features: tapping it opens the journal on that day');
  } else out.push('SKIP on this day (no such day last month)');
  await tab(p, 'journal'); await tab(p, 'journal'); // a second tap goes back to this month
  const oldCheckin = p.locator('#journalList .checkin', { hasText: 'osprey' });
  ok(/2 · Low/.test(await oldCheckin.textContent()) && /Work/.test(await oldCheckin.textContent()), 'features: an old check-in shows in the journal on its day');
  ok((await state()).insights.total === 3, 'features: moods from entries and old check-ins are counted together', (await state()).insights.total);
  await hideToast();
  await p.screenshot({ path: `${SHOTS}/journal-checkin-390.png`, fullPage: true });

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
  await p.click('#searchBtn');
  await p.fill('#q', 'ibis');
  await p.waitForSelector('.result');
  ok(/^Entry/.test(await p.textContent('.result .meta')), 'features: search finds a journal entry');
  await p.click('.result');
  ok(await p.isVisible('#tab-journal') && await p.isVisible('#journalList [data-note].flash') && /ibis/.test(await p.textContent('#journalList [data-note].flash')), 'features: the result opens the journal on that day with the entry marked');
  await p.click('#searchBtn'); await p.fill('#q', 'walrus restored'); await p.click('.result');
  await p.waitForSelector('#tab-sessions:not([hidden]) #summaryText');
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
  await tab(p, 'today');
  await p.fill('#compose', 'TEST composer heron');
  await p.waitForFunction(() => document.querySelector('#composeStatus').textContent === 'Saved', null, { timeout: 8000 });
  await signOutAccess();
  await p.check('#composePrivate');
  await p.waitForSelector('#login:not([hidden])', { timeout: 8000 });
  await signInAccess(); await p.click('#signInBtn');
  await p.waitForSelector('#app:not([hidden])');
  await tab(p, 'today');
  await p.click('#composeAdd');
  await p.waitForFunction(() => /Saved to your journal/.test(document.querySelector('#toast').textContent), null, { timeout: 8000 });
  const heron = (await state()).notes.find((n) => n.text === 'TEST composer heron');
  ok(heron && heron.private === 1, 'features: "Keep private" ticked while signed out still makes the note private', heron && heron.private);
  await tab(p, 'sessions');

  // repeating sessions: with only today's written session left, weekly adds one a week out
  await p.evaluate(async () => { const st = await (await fetch('api/state')).json(); for (const s of st.sessions) if (s.id !== 900001) await fetch('api/sessions/' + s.id, { method: 'DELETE', headers: { 'x-notes': '1', 'content-type': 'application/json' }, body: '{}' }); });
  await tab(p, 'settings');
  await p.check('input[name=repeat][value="7"]', { force: true });
  await p.waitForFunction(() => /Sessions repeat/.test(document.querySelector('#toast').textContent));
  const st7 = await state();
  const weekOut = new Date(Date.parse(today + 'T12:00:00Z') + 7 * 864e5).toISOString().slice(0, 10);
  ok(st7.settings.repeat_every === 7 && st7.nextSession && st7.nextSession.date === weekOut, 'features: weekly repeat adds the next session a week out', st7.nextSession && st7.nextSession.date);
  await tab(p, 'today');
  ok(/Next session/.test(await p.textContent('#sessLine')), 'features: Today shows the added session');
  await tab(p, 'settings');
  await p.check('input[name=repeat][value="0"]', { force: true });
  await p.waitForFunction(() => /no longer repeat/.test(document.querySelector('#toast').textContent));

  // ---- tags of your own
  const H = { 'x-notes': '1', 'content-type': 'application/json' };
  const apiCall = (path, method, body) => p.evaluate(async ([path, method, body, H]) => { const r = await fetch(path.replace(/^\//, ''), { method, headers: H, body: JSON.stringify(body || {}) }); return r.json(); }, [path, method, body, H]);
  const getJson = (path) => p.evaluate(async (path) => (await fetch(path.replace(/^\//, ''))).json(), path); // relative to the page: works inside Home too
  await tab(p, 'settings');
  await p.fill('#tagNew', 'Dog Walks'); await p.click('#tagAdd');
  await p.waitForFunction(() => /Dog walks/.test(document.querySelector('#myTags').textContent));
  ok((await state()).settings.tags.join() === 'dog walks', 'more: a tag of your own is saved');
  await tab(p, 'today');
  await p.fill('#compose', 'TEST The morning was slow. The walk with the dog is what I want to talk about. Then work took over.');
  await p.click('#composeMore summary');
  await p.check('#composeTags [data-ctag="dog walks"]');
  await p.click('#composeAdd');
  await p.waitForFunction(() => /Saved to your journal/.test(document.querySelector('#toast').textContent));
  const walk = (await state()).notes.find((n) => /walk with the dog/.test(n.text));
  ok(walk && walk.tags.join() === 'dog walks', 'more: your own tag is offered in the writing box and saved on the entry', JSON.stringify(walk && walk.tags));
  await tab(p, 'settings');
  await p.click('#myTags [data-untag="dog walks"]');
  await p.waitForFunction(() => /None yet/.test(document.querySelector('#myTags').textContent));
  await tab(p, 'today');
  ok(!(await p.$('#composeTags [data-ctag="dog walks"]')) && /Dog walks/.test(await p.locator('#todayList [data-note]', { hasText: 'walk with the dog' }).textContent()), 'more: removing the tag takes it off the list, not off the entry');

  // ---- a passage for the session: select part of an entry, then tap Session
  const walkCard = () => p.locator('#todayList [data-note]', { hasText: 'walk with the dog' });
  await p.evaluate((id) => {
    const node = document.querySelector(`#todayList [data-note="${id}"] .txt`).firstChild, at = node.textContent.indexOf('The walk with the dog');
    const r = document.createRange(); r.setStart(node, at); r.setEnd(node, at + 'The walk with the dog is what I want to talk about.'.length);
    const sel = getSelection(); sel.removeAllRanges(); sel.addRange(r);
  }, walk.id);
  await walkCard().locator('[data-act=star]').click();
  await p.waitForFunction(() => /Flagged that passage/.test(document.querySelector('#toast').textContent));
  const walk2 = (await state()).notes.find((n) => n.id === walk.id);
  ok(walk2.passage === 'The walk with the dog is what I want to talk about.' && walk2.starred === 1, 'more: selecting part of an entry and tapping Session flags just that passage', JSON.stringify(walk2.passage));
  ok((await walkCard().locator('mark.passage').textContent()) === walk2.passage, 'more: the passage is marked in the entry');
  await tab(p, 'sessions'); await tab(p, 'sessions');
  const topic = await p.locator('#homeStarred li', { hasText: 'walk with the dog' }).textContent();
  ok(!/morning was slow/.test(topic) && !/work took over/.test(topic), 'more: the topic list shows the passage, not the whole entry', topic);
  await hideToast();
  await tab(p, 'today');
  await p.evaluate(() => { document.querySelector('#toast').hidden = true; const c = document.querySelector('#todayList mark.passage'); if (c) c.scrollIntoView({ block: 'center' }); });
  await p.screenshot({ path: `${SHOTS}/passage-390.png` });
  await walkCard().locator('[data-act=star]').click();
  await p.waitForFunction(() => /No longer a session topic/.test(document.querySelector('#toast').textContent));
  ok((await state()).notes.find((n) => n.id === walk.id).passage === null && !(await walkCard().locator('mark.passage').count()), 'more: un-flagging clears the passage');

  // ---- the AI connection: off, read, write, and what it may read
  await tab(p, 'settings');
  ok(!(await p.isChecked('#aiConnect')) && await p.isDisabled('#aiWrite') && await p.isChecked('input[name=aiScope][value=marked]') && /Not used yet|Last used/.test(await p.textContent('#aiLast')), 'more: the AI connection is off, adding is greyed out, and "Only what I mark" is the choice');
  await tab(p, 'today');
  ok(!(await p.$('[data-act=ai]')), 'more: no "AI" button on entries while the connection is off');
  await tab(p, 'settings');
  await p.check('#aiConnect');
  await p.waitForFunction(() => !document.querySelector('#aiWrite').disabled);
  await p.check('#aiWrite');
  await p.waitForFunction(() => /can add entries/.test(document.querySelector('#toast').textContent));
  let ss = (await state()).settings;
  ok(ss.ai_connect && ss.ai_write && ss.ai_scope === 'marked', 'more: reading and adding are two switches', JSON.stringify(ss));
  await tab(p, 'today');
  await walkCard().locator('[data-act=ai]').click();
  await p.waitForFunction(() => /A connected AI can read this entry/.test(document.querySelector('#toast').textContent));
  ok((await state()).notes.find((n) => n.id === walk.id).ai === 1 && /AI can read/.test(await walkCard().textContent()), 'more: an entry is marked for the AI with one tap, and says so');
  await tab(p, 'sessions'); await tab(p, 'sessions');
  await p.click('[data-sess]'); await p.waitForSelector('#sessAi');
  await p.check('#sessAi');
  await p.waitForFunction(() => /A connected AI can read this session/.test(document.querySelector('#toast').textContent));
  ok((await state()).sessions.some((x) => x.ai === 1), 'more: a session is marked for the AI with a tick');
  await tab(p, 'settings');
  await p.check('input[name=aiScope][value=all]', { force: true }); // the "are you sure" box is accepted
  await p.waitForFunction(() => /everything not private/.test(document.querySelector('#toast').textContent));
  await tab(p, 'today');
  ok((await state()).settings.ai_scope === 'all' && !(await p.$('[data-act=ai]')), 'more: with "Everything not private" there is nothing to mark');
  await tab(p, 'settings');
  await p.click('#showAiLog');
  await p.waitForFunction(() => /Nothing yet|never what it asked or read/.test(document.querySelector('#aiLog').textContent));
  ok(!/TEST/.test(await p.textContent('#aiLog')), 'more: "What it did" lists actions and times only');
  await hideToast();
  await p.evaluate(() => document.querySelector('#aiConnect').closest('.card').scrollIntoView({ block: 'start' }));
  await p.screenshot({ path: `${SHOTS}/settings-ai-390.png`, fullPage: true });
  await p.check('input[name=aiScope][value=marked]', { force: true });
  await p.waitForFunction(() => /only what you mark/.test(document.querySelector('#toast').textContent));
  await p.uncheck('#aiConnect');
  await p.waitForFunction(() => /gets nothing/.test(document.querySelector('#toast').textContent));

  // ---- recently deleted
  await apiCall('/api/notes/' + walk.id, 'DELETE');
  await p.goto(BASE + '/'); await p.waitForSelector('#app:not([hidden])'); // the address without a tab opens Today
  ok(!(await state()).notes.some((n) => n.id === walk.id), 'more: a deleted entry leaves the journal');
  await tab(p, 'settings');
  await p.click('#showTrash');
  await p.waitForSelector('#trashList [data-trash]');
  ok(/walk with the dog/.test(await p.textContent('#trashList')) && /30 days left/.test(await p.textContent('#trashList')), 'more: it is under Recently deleted with 30 days left');
  await p.screenshot({ path: `${SHOTS}/trash-390.png` });
  await p.click('#trashList [data-act=untrash]');
  await p.waitForFunction(() => /Put back on/.test(document.querySelector('#toast').textContent));
  const back = (await state()).notes.find((n) => /walk with the dog/.test(n.text));
  ok(back && back.id === walk.id && back.tags.join() === 'dog walks' && back.ai === 1, 'more: "Put back" returns it to the journal as it was', JSON.stringify(back && [back.id, back.tags, back.ai]));
  await p.waitForFunction(() => { const el = document.querySelector('#trashList'); return el && !el.hidden && !/walk with the dog/.test(el.textContent); });
  ok(/private topic one/.test(await p.textContent('#trashList')), 'more: it has left Recently deleted; an entry deleted earlier is still there');

  // ---- an older month: fetched when opened, exported, found by search
  const old = await p.evaluate(async (H) => {
    const today = (await (await fetch('api/state')).json()).today;
    const d = new Date(Date.parse(today + 'T12:00:00Z')); d.setUTCDate(15); d.setUTCMonth(d.getUTCMonth() - 5);
    const day = d.toISOString().slice(0, 10);
    const r = await (await fetch('api/notes', { method: 'POST', headers: H, body: JSON.stringify({ text: 'TEST months ago narwhal entry', day, mood: 4 }) })).json();
    return { day, id: r.id };
  }, H);
  await p.goto(BASE + '/'); await p.waitForSelector('#app:not([hidden])'); // the address without a tab opens Today
  const stOld = await state();
  ok(!stOld.notes.some((n) => n.id === old.id) && stOld.days[old.day] === 1, 'more: an entry from months ago is not loaded with the app, only counted');
  await tab(p, 'journal');
  for (let i = 0; i < 5; i++) await p.click('#calPrev');
  await p.waitForSelector('#journalList >> text=TEST months ago narwhal entry');
  ok(await p.isVisible(`#cal [data-cal="${old.day}"].has`) && /1 entry this month/.test(await p.textContent('#calNote')), 'more: opening that month fetches it; the day has its dot');
  await p.click('#journalList [data-act=edit]');
  await p.click('#journalList [data-emood="2"]');
  await p.waitForSelector('#journalList [data-emood="2"].on');
  await p.click('#journalList [data-act=edit]');
  await p.waitForSelector('#journalList >> text=2 · Low');
  ok((await getJson('/api/notes?month=' + old.day.slice(0, 7))).notes[0].mood === 2, 'more: an entry in an older month can be edited');
  await p.click('#calExport');
  await p.waitForSelector('#prep:not([hidden]) #monthTitle');
  ok(/narwhal/.test(await p.textContent('#prep')) && /2 · Low/.test(await p.textContent('#prep')) && (await p.getAttribute('#monthFile', 'href')) === `api/journal/${old.day.slice(0, 7)}.md`, 'more: "Read or export" lays the month out, with a text download');
  await p.emulateMedia({ media: 'print' });
  ok(await p.isVisible('#monthTitle') && !(await p.isVisible('#prep .bar')) && !(await p.isVisible('#tabs')), 'more: it prints (or saves as PDF) without buttons or tabs');
  await p.emulateMedia({ media: 'screen' });
  await p.screenshot({ path: `${SHOTS}/month-390.png` });
  await p.click('#prepClose');
  await tab(p, 'today');
  await p.click('#searchBtn');
  await p.fill('#q', 'NARWHAL months');
  await p.waitForSelector('.result');
  ok(/1 result/.test(await p.textContent('#resultCount')) && (await p.innerHTML('.result')).includes('<mark>'), 'more: search finds an entry that was never loaded');
  await p.click('.result');
  await p.waitForSelector('#journalList [data-note].flash');
  ok((await p.getAttribute('#cal .day.sel', 'data-cal')) === old.day, 'more: and opens the journal on its day');
  await apiCall('/api/notes/' + old.id, 'DELETE', { discard: true });

  // ---- keeping what you're writing on this device: off unless turned on
  await p.goto(BASE + '/'); await p.waitForSelector('#app:not([hidden])'); // the address without a tab opens Today
  await p.fill('#compose', 'TEST not kept on the device');
  ok((await p.evaluate(() => Object.keys(localStorage).filter((k) => k !== 'notes-theme').length)) === 0, 'more: by default nothing you write is stored on the device');
  await p.fill('#compose', ''); await p.click('#composeAdd');
  await tab(p, 'settings');
  await p.check('#draftOn');
  await tab(p, 'today');
  await p.fill('#compose', 'TEST device draft owl');
  await p.check('#composeStar');
  ok(JSON.parse(await p.evaluate(() => localStorage.getItem('notes-draft'))).text === 'TEST device draft owl', 'more: with it on, the entry in the writing box is kept on the device');
  await p.goto(BASE + '/'); await p.waitForSelector('#app:not([hidden])'); // the app closes before the entry is finished
  await p.waitForFunction(() => document.querySelector('#compose').value === 'TEST device draft owl');
  ok(await p.isChecked('#composeStar'), 'more: after reopening, what you were writing is back in the box, with its details');
  await p.waitForFunction(() => document.querySelector('#composeStatus').textContent === 'Saved', null, { timeout: 8000 });
  await p.click('#composeAdd');
  await p.waitForFunction(() => /Saved to your journal/.test(document.querySelector('#toast').textContent));
  const owls = (await state()).notes.filter((n) => n.text === 'TEST device draft owl');
  ok(owls.length === 1 && owls[0].starred === 1 && (await p.evaluate(() => localStorage.getItem('notes-draft'))) === null, 'more: it is saved once, and removed from the device', JSON.stringify(owls.map((n) => n.starred)));
  await tab(p, 'settings');
  await p.uncheck('#draftOn');
  ok((await p.evaluate(() => Object.keys(localStorage).filter((k) => k !== 'notes-theme').length)) === 0, 'more: turning it off leaves nothing on the device');
  await apiCall('/api/settings', 'PUT', { tags: [], ai_connect: false, ai_write: false, ai_scope: 'marked' });

  ok(external.length === 0, 'features: no third-party requests', external.join(' '));
  ok(errors.length === 0, 'features: no console errors', errors.join(' | '));
  const left = await p.evaluate(async () => {
    const H = { 'x-notes': '1', 'content-type': 'application/json' };
    const st = await (await fetch('api/state')).json();
    for (const s of st.sessions) await fetch('api/sessions/' + s.id, { method: 'DELETE', headers: H, body: '{}' });
    for (const n of st.notes) await fetch('api/notes/' + n.id, { method: 'DELETE', headers: H, body: '{"discard":true}' });
    for (const m of st.moods) await fetch('api/moods/' + m.id, { method: 'DELETE', headers: H, body: '{}' });
    await fetch('api/trash', { method: 'DELETE', headers: H, body: '{}' });
    const a = await (await fetch('api/state')).json();
    return a.notes.length + a.sessions.length + a.items.length + a.moods.length + Object.keys(a.days).length + (await (await fetch('api/trash')).json()).items.length;
  });
  ok(left === 0, 'features: TEST data deleted', left);
  await ctx.close();
}
// ================= forms: required marks, problems under the field, refusals next to the button (phone) =================
{
  const { ctx, p, errors, external } = await open(390, 844);
  await signIn(p);
  const writes = []; // every write the page sends, so "nothing was sent" can be checked
  p.on('request', (r) => { if (r.method() !== 'GET' && /\/api\//.test(r.url())) writes.push(`${r.method()} ${new URL(r.url()).pathname.slice(BASE_PATH.length)}`); });
  const sent = (re) => writes.filter((w) => re.test(w)).length;
  const toastHidden = () => p.evaluate(() => document.querySelector('#toast').hidden);
  const attr = (sel, a) => p.getAttribute(sel, a);
  const focused = () => p.evaluate(() => document.activeElement && document.activeElement.id);
  const msg = (id) => p.evaluate((id) => { const m = document.getElementById(id); return m ? m.textContent : null; }, id);
  const clean = (sel) => p.evaluate((sel) => { const e = document.querySelector(sel); return !e.hasAttribute('aria-invalid') && !e.hasAttribute('aria-describedby') && !e.classList.contains('invalid'); }, sel);
  const outline = (sel) => p.evaluate((sel) => { const c = getComputedStyle(document.querySelector(sel)); return c.outlineStyle + ' ' + c.outlineColor + ' | ' + getComputedStyle(document.documentElement).getPropertyValue('--danger'); }, sel);
  const sameColour = async (sel) => p.evaluate((sel) => { const probe = document.createElement('i'); probe.style.color = getComputedStyle(document.documentElement).getPropertyValue('--danger'); document.body.append(probe); const want = getComputedStyle(probe).color; probe.remove(); return getComputedStyle(document.querySelector(sel)).outlineColor === want; }, sel);
  const tomorrow = await p.evaluate(() => { const d = new Date(Date.now() + 2 * 864e5); return d.toISOString().slice(0, 10); }); // two days ahead is in the future in Chicago whatever the hour
  const hideToast = () => p.evaluate(() => { document.querySelector('#toast').hidden = true; });
  const lowErrors = () => { for (let i = errors.length; i--;) if (/429|ERR_FAILED|ERR_INTERNET_DISCONNECTED|net::/.test(errors[i])) errors.splice(i, 1); }; // failures this block causes on purpose

  // ---- required is visible before anything is pressed
  ok(/^Entry\s*\*$/.test((await p.textContent('label[for=compose]')).trim()) && await p.isVisible('label[for=compose]') && await attr('#compose', 'aria-required') === 'true', 'forms: the composer shows "Entry *", tied to the box, and the box is aria-required');
  ok((await p.locator('.composer >> text="* Required"').count()) === 1, 'forms: "* Required" appears once in the composer');
  ok(!(await p.getAttribute('#composeDay', 'aria-required')) && !/\*/.test(await p.textContent('#composeMore')), 'forms: the optional date has no mark');

  // ---- empty and spaces-only Save entry
  for (const [label, text] of [['empty', ''], ['spaces only', '   \n  ']]) {
    await p.fill('#compose', text);
    await p.click('#composeAdd');
    await p.waitForSelector('#compose-err');
    ok(await msg('compose-err') === 'Write something to save.' && await attr('#compose-err', 'role') === 'alert', `forms: ${label}: the message sits under the box and is an alert`);
    ok(await attr('#compose', 'aria-invalid') === 'true' && await attr('#compose', 'aria-describedby') === 'compose-err' && await focused() === 'compose', `forms: ${label}: aria-invalid, aria-describedby and focus are on the box`);
    ok(await sameColour('#compose') && /solid/.test(await outline('#compose')), `forms: ${label}: the box has an outline in --danger`, await outline('#compose'));
    ok(await toastHidden(), `forms: ${label}: no toast`);
  }
  await p.waitForTimeout(1500);
  ok(sent(/\/api\/notes/) === 0, 'forms: no request to /api/notes after empty and spaces-only saves', writes.join());
  await p.keyboard.type('T');
  ok(await msg('compose-err') === null && await clean('#compose'), 'forms: typing one character clears the message, outline, aria-invalid and aria-describedby');

  // ---- a future date: nothing is sent, the folded section opens, the date field has focus
  await p.fill('#compose', 'TEST future date');
  await p.click('#composeMore summary'); await p.fill('#composeDay', tomorrow); await p.click('#composeMore summary'); // set it, then fold the section again
  ok(!(await p.$eval('#composeMore', (e) => e.open)), 'forms: the date section is folded when Save is pressed');
  await p.click('#composeAdd');
  await p.waitForSelector('#composeDay-err');
  ok(await p.$eval('#composeMore', (e) => e.open) && await msg('composeDay-err') === 'Pick today or an earlier day.' && await focused() === 'composeDay' && await attr('#composeDay', 'aria-invalid') === 'true' && await attr('#composeDay', 'aria-describedby') === 'composeDay-err' && await msg('compose-err') === null, 'forms: a future date opens the folded section, shows its message and takes focus');
  await p.waitForTimeout(1600);
  ok(sent(/\/api\/notes/) === 0 && (await p.inputValue('#compose')) === 'TEST future date', 'forms: nothing was sent for a future date (the autosave waits too) and the typed text is still there', writes.join());
  await p.fill('#composeDay', '');
  ok(await msg('composeDay-err') === null && await clean('#composeDay'), 'forms: fixing the date clears its message');

  // ---- two problems at once: both show, focus goes to the text
  await p.fill('#compose', '');
  await p.fill('#composeDay', tomorrow);
  await p.click('#composeMore summary'); // fold it again
  await p.click('#composeAdd');
  await p.waitForSelector('#composeDay-err');
  ok(await msg('compose-err') === 'Write something to save.' && await msg('composeDay-err') === 'Pick today or an earlier day.' && await focused() === 'compose', 'forms: two problems show both messages and focus the text only');
  ok(await p.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), 'forms: no sideways scroll at 390px with errors showing');
  await p.fill('#composeDay', '');

  // ---- the server refuses: its words next to the button, no toast, text kept, button enabled
  await p.fill('#compose', 'TEST kept after a refusal');
  for (const [label, status, body, want] of [['400', 400, { error: 'TEST the server says no.' }, 'TEST the server says no.'], ['429', 429, { error: 'TEST slow down a little.' }, 'TEST slow down a little.']]) {
    await p.route('**/api/notes', (r) => (r.request().method() === 'POST' ? r.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) }) : r.continue()));
    await p.evaluate(() => { document.querySelector('#toast').hidden = true; });
    await p.click('#composeAdd');
    await p.waitForSelector('.composer .form-err');
    ok(await p.textContent('.composer .form-err') === want && await attr('.composer .form-err', 'role') === 'alert' && await toastHidden(), `forms: a ${label} answer shows its error text in a role=alert line, no toast`);
    ok((await p.inputValue('#compose')) === 'TEST kept after a refusal' && await p.isEnabled('#composeAdd'), `forms: ${label}: the text is still there and the button works again`);
    await p.unroute('**/api/notes');
  }
  await p.route('**/api/notes', (r) => (r.request().method() === 'POST' ? r.abort('internetdisconnected') : r.continue()));
  await p.click('#composeAdd');
  await p.waitForFunction(() => /Couldn't reach the server/.test((document.querySelector('.composer .form-err') || {}).textContent || ''));
  ok(await toastHidden() && await attr('.composer .form-err', 'role') === 'alert' && await p.isEnabled('#composeAdd'), 'forms: no network shows "Couldn\'t reach the server" in the alert line, no toast');
  await p.unroute('**/api/notes');
  await p.keyboard.press('End'); await p.focus('#compose'); await p.keyboard.type('!');
  ok((await p.$('.composer .form-err')) === null, 'forms: editing the group clears the server line');
  await p.route('**/api/notes', (r) => (r.request().method() === 'POST' ? r.fulfill({ status: 400, contentType: 'application/json', body: '{"error":"TEST again"}' }) : r.continue()));
  await p.click('#composeAdd'); await p.waitForSelector('.composer .form-err');
  await p.unroute('**/api/notes');
  await p.click('#composeAdd'); // pressing the button again clears the line (and saves)
  await p.waitForFunction(() => /Saved to your journal/.test(document.querySelector('#toast').textContent), null, { timeout: 8000 });
  ok((await p.$('.composer .form-err')) === null, 'forms: pressing the button again clears the server line');
  lowErrors();

  // ---- contrast of the error text on the card, light and dark
  for (const scheme of ['light', 'dark']) {
    await p.emulateMedia({ colorScheme: scheme });
    const ratio = await p.evaluate(() => {
      const probe = (v) => { const i = document.createElement('i'); i.style.color = v; document.body.append(i); const c = getComputedStyle(i).color.match(/\d+/g).map(Number); i.remove(); return c; };
      const lum = ([r, g, b]) => { const f = (x) => { x /= 255; return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
      const cs = getComputedStyle(document.documentElement), a = lum(probe(cs.getPropertyValue('--danger'))), b = lum(probe(cs.getPropertyValue('--card')));
      return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
    });
    ok(ratio >= 4.5, `forms: error text on the card is at least 4.5:1 in ${scheme} mode`, ratio.toFixed(2));
  }
  await p.emulateMedia({ colorScheme: null });

  // ---- Sessions: new session date
  await tab(p, 'sessions');
  ok(await attr('#newDate', 'aria-required') === 'true' && /\*/.test(await p.textContent('label[for=newDate]')) && (await p.locator('#tab-sessions >> text="* Required"').count()) === 1, 'forms: the session date is marked required, with "* Required" once on the card');
  await p.fill('#newDate', ''); await hideToast();
  const before = sent(/\/api\/sessions$/);
  await p.click('#newSess');
  await p.waitForSelector('#newDate-err');
  ok(await msg('newDate-err') === 'Pick a date for the session.' && await focused() === 'newDate' && await attr('#newDate', 'aria-invalid') === 'true' && await attr('#newDate', 'aria-describedby') === 'newDate-err' && await sameColour('#newDate') && sent(/POST \/api\/sessions$/) === before && await toastHidden(), 'forms: an empty session date shows its message, outline and focus; nothing is sent');
  await p.fill('#newDate', '2027-01-06');
  ok(await msg('newDate-err') === null && await clean('#newDate'), 'forms: choosing a date clears the message');
  await p.route('**/api/sessions', (r) => (r.request().method() === 'POST' ? r.fulfill({ status: 400, contentType: 'application/json', body: '{"error":"TEST no session now."}' }) : r.continue()));
  await hideToast(); await p.click('#newSess');
  await p.waitForSelector('#tab-sessions .form-err');
  ok(await p.textContent('#tab-sessions .form-err') === 'TEST no session now.' && await toastHidden() && await p.inputValue('#newDate') === '2027-01-06', 'forms: a refused new session shows the server text next to the button, no toast');
  await p.unroute('**/api/sessions');
  await p.click('#newSess');
  await p.waitForSelector('#beforeCard');

  // ---- Before and After prompts, takeaway and homework
  for (const id of ['pr-before-weigh', 'pr-before-want', 'pr-before-avoid', 'pr-after-stuck', 'pr-after-try', 'pr-after-remember', 'tkNew', 'hwNew']) {
    ok(await attr('#' + id, 'aria-required') === 'true' && /\*/.test(await p.textContent(`label[for=${id}]`)), `forms: #${id} is marked required before anything is pressed`);
  }
  ok(await p.isVisible('#beforeCard >> text=* Required') && await p.isVisible('#afterCard >> text=* Required'), 'forms: the Before and After cards say what "*" means');
  const tryAdd = async (clickSel, field, want) => {
    const n = sent(/POST \/api\/(notes|sessions\/\d+\/items)$/);
    await p.evaluate(() => { document.querySelector('#toast').hidden = true; });
    await p.click(clickSel);
    await p.waitForSelector(`#${field}-err`);
    ok(await msg(field + '-err') === want && await attr('#' + field + '-err', 'role') === 'alert' && await attr('#' + field, 'aria-invalid') === 'true' && await attr('#' + field, 'aria-describedby') === field + '-err' && await focused() === field && await sameColour('#' + field) && sent(/POST \/api\/(notes|sessions\/\d+\/items)$/) === n && await toastHidden(), `forms: ${field}: "${want}" under the field, outline, focus, nothing sent`);
    return n;
  };
  await tryAdd('#beforeCard [data-prompt=want][data-kind=topic]', 'pr-before-want', 'Write an answer first.');
  ok(await msg('pr-before-weigh-err') === null && await msg('pr-before-avoid-err') === null, 'forms: the per-prompt button checks only its own prompt');
  await p.fill('#pr-before-want', 'TEST');
  ok(await msg('pr-before-want-err') === null && await clean('#pr-before-want'), 'forms: typing clears the prompt message');
  await p.fill('#pr-before-want', '');
  await tryAdd('#afterCard [data-prompt=stuck][data-kind=takeaway]', 'pr-after-stuck', 'Write an answer first.');
  await tryAdd('#afterCard [data-prompt=try][data-kind=homework]', 'pr-after-try', 'Write an answer first.');
  await tryAdd('#tkAdd', 'tkNew', 'Write a takeaway to add.');
  await tryAdd('#hwAdd', 'hwNew', 'Write the homework or goal to add.');
  await p.fill('#tkNew', '   '); await p.press('#tkNew', 'Enter');
  await p.waitForSelector('#tkNew-err');
  ok(await msg('tkNew-err') === 'Write a takeaway to add.' && await focused() === 'tkNew', 'forms: Enter in the takeaway box does the same as Add');
  // a refused item: the server's words in the card, no toast
  await p.route('**/api/sessions/*/items', (r) => (r.request().method() === 'POST' ? r.fulfill({ status: 429, contentType: 'application/json', body: '{"error":"TEST items are busy."}' }) : r.continue()));
  await p.fill('#hwNew', 'TEST keep this');
  await p.evaluate(() => { document.querySelector('#toast').hidden = true; });
  await p.click('#hwAdd');
  await p.waitForSelector('#hwNew ~ .form-err, .card:has(#hwNew) .form-err');
  ok(await p.textContent('.card:has(#hwNew) .form-err') === 'TEST items are busy.' && await toastHidden() && await p.inputValue('#hwNew') === 'TEST keep this', 'forms: a refused homework item shows the server text in the card, text kept, no toast');
  await p.unroute('**/api/sessions/*/items');
  await p.fill('#hwNew', 'TEST homework to keep'); // editing clears the line
  ok((await p.$('.card:has(#hwNew) .form-err')) === null, 'forms: the item error line clears on edit');
  await p.fill('#pr-after-stuck', 'TEST a takeaway answer');
  await p.click('#afterCard [data-prompt=stuck][data-kind=takeaway]');
  await p.waitForFunction(() => document.querySelector('#pr-after-stuck').value === '');
  ok(sent(/POST \/api\/sessions\/\d+\/items$/) >= 1, 'forms: a valid answer still saves');
  ok(await p.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), 'forms: no sideways scroll on the session page at 390px');

  // ---- Settings: therapist and tags
  await tab(p, 'settings');
  ok(!(await p.getAttribute('#therapist', 'aria-required')) && !/\*/.test(await p.textContent('label[for=therapist]')), 'forms: the optional therapist name has no mark');
  ok(await attr('#tagNew', 'aria-required') === 'true' && /\*/.test(await p.textContent('label[for=tagNew]')), 'forms: the new tag box is marked required');
  const tagCase = async (value, want, how = 'click') => {
    await hideToast();
    await p.fill('#tagNew', value);
    if (how === 'click') await p.click('#tagAdd'); else await p.press('#tagNew', 'Enter');
    await p.waitForSelector('#tagNew-err');
    ok(await msg('tagNew-err') === want && await attr('#tagNew', 'aria-invalid') === 'true' && await focused() === 'tagNew' && await toastHidden(), `forms: tag "${value}" (${how}): "${want}"`);
  };
  const tagWrites = sent(/PUT \/api\/settings$/);
  await tagCase('', 'Enter a tag name.');
  await tagCase('a_b', 'Use letters, numbers, spaces or hyphens, up to 24.');
  await tagCase('Sleep', 'You already have that tag.');
  await tagCase('Sleep', 'You already have that tag.', 'enter');
  ok(sent(/PUT \/api\/settings$/) === tagWrites, 'forms: no tag request was sent for those');
  await p.fill('#tagNew', 'TEST forms tag'); await p.click('#tagAdd');
  await p.waitForFunction(() => /Test forms tag/.test(document.querySelector('#myTags').textContent));
  await tagCase('test forms tag', 'You already have that tag.');
  await p.route('**/api/settings', (r) => (r.request().method() === 'PUT' ? r.fulfill({ status: 429, contentType: 'application/json', body: '{"error":"TEST settings busy."}' }) : r.continue()));
  await hideToast(); await p.fill('#tagNew', 'TEST other tag'); await p.click('#tagAdd');
  await p.waitForSelector('.card:has(#tagNew) .form-err');
  ok(await p.textContent('.card:has(#tagNew) .form-err') === 'TEST settings busy.' && await toastHidden() && await p.inputValue('#tagNew') === 'TEST other tag', 'forms: a refused tag shows the server text next to the button');
  await p.unroute('**/api/settings');
  await p.fill('#therapist', 'TEST Dr. Forms'); await p.click('#saveTherapist');
  await p.waitForFunction(() => /Saved\./.test(document.querySelector('#toast').textContent));
  ok(true, 'forms: the therapist name still saves');
  lowErrors();

  ok(external.length === 0, 'forms: no third-party requests', external.join(' '));
  ok(errors.length === 0, 'forms: no console errors', errors.join(' | '));
  const left = await p.evaluate(async () => {
    const H = { 'x-notes': '1', 'content-type': 'application/json' };
    const st = await (await fetch('api/state')).json();
    for (const s of st.sessions) await fetch('api/sessions/' + s.id, { method: 'DELETE', headers: H, body: '{}' });
    for (const n of st.notes) await fetch('api/notes/' + n.id, { method: 'DELETE', headers: H, body: '{"discard":true}' });
    await fetch('api/settings', { method: 'PUT', headers: H, body: JSON.stringify({ therapist: '', tags: [] }) });
    await fetch('api/trash', { method: 'DELETE', headers: H, body: '{}' });
    const a = await (await fetch('api/state')).json();
    return a.notes.length + a.sessions.length + a.items.length + a.settings.tags.length + (a.settings.therapist ? 1 : 0);
  });
  ok(left === 0, 'forms: TEST data deleted', left);
  await ctx.close();
}
await browser.close();
if (draftText) console.log('--- UI draft ---\n' + draftText + '\n---');
console.log(out.join('\n'));
console.log(`\nUI: ${pass} passed, ${fail} failed (${t0.toISOString()} -> ${new Date().toISOString()})`);
process.exit(fail ? 1 : 0);
