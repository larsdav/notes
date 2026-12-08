# Notes

A private, single-user journal: you write dated entries, read them back by day and month, and (in one section) prepare
for and write up weekly sessions, with an optional AI-drafted summary to share. Live at https://weekly-notes.therealdavidlarsen.workers.dev. It is installable
as an Android Chrome app ("Install app"), and it works on a computer too.

Sign-in is [Cloudflare Access](https://developers.cloudflare.com/cloudflare-one/policies/access/): you enter your
email and type in the one-time code Cloudflare sends you. There is no password.

The name on the device and in the browser tab is just "Notes", with a plain notepad icon. Search engines are
told not to index it (meta tag, `X-Robots-Tag`, `robots.txt`).

## What it does

- **Tabs** stay in the address (`#journal`, `#sessions`, `#insights`, `#settings`), so a refresh or reopening the app
  stays on the tab you were on; an unknown address opens Today. Switching tabs replaces the address, so Back leaves
  the app instead of stepping through tabs.
- **Today** (the page it opens on): the date and one large writing box. It autosaves as you type (Gboard's mic works in
  it), and **Save entry** finishes the entry and clears the box. You can write as many entries a day as you like, up to
  20,000 characters each.
  - Under the box: **★ Bring to session** and **Keep private**.
  - **Mood, tags and date** is folded away and all optional: a mood from 1 (rough) to 5 (great), tags (sleep, work,
    family, relationship, health, money, friends, exercise, plus your own from Settings), and a date other than today
    for writing about an earlier day (never a future one).
  - Below: one quiet line about the next session (date, topics flagged, homework open; it says **Get ready** when the
    session is today or tomorrow and you haven't logged your mood going in), **Earlier today**, and **On this day**
    (what you wrote a month ago, six months ago and in earlier years).
  - There is no check-in card, streak or "check in today" nudge. Nothing is pushed or sent.
- **Forms say what is required and what is wrong.** A required field has a label ending in `*` (and `aria-required`) and
  its group says "* Required": the entry, the new session's date, each Before and After answer, a takeaway, homework or
  a new tag. Optional fields (the entry's date, the therapist's name) carry no mark. Pressing **Save entry**, **Create**,
  **Add as topic / takeaway / homework**, **Add** or **Save** checks that group first: if something is wrong nothing is
  sent, each problem field gets a plain-words message right under it (an alert, with `aria-invalid` and
  `aria-describedby`) and an outline in the error colour, and focus goes to the first one (the folded "Mood, tags and
  date" opens if the date is the problem). The message goes on the next edit. If the server refuses (or there is no
  network) its own reason shows in an alert line next to the button, not a toast, and what you typed stays. Only
  buttons are covered: autosaved boxes, a session's date, entry Edit and Restore keep their toasts and status for now.
  The rules and messages are `checkField` in `src/logic.js`, which the Worker uses; `public/app.js` holds a marked copy
  (`FORM RULES START` to `END`) and a unit test keeps the two identical.
- **Journal:** a month calendar with a dot on every day you wrote, and that month's entries grouped by day. Arrows move
  between months; tapping a day shows just that day, with **Write for this day** to add a back-dated entry. Each entry
  shows its time, mood and tags, and has **☆ Session** (bring to session), **Private**, **Edit** (text, mood, tags and
  date, autosaved) and **Delete**. Check-ins made before mood became part of an entry stay, and show on their day.
  - **A passage for the session:** select part of an entry, then tap **☆ Session**: only that passage is flagged. It
    is underlined in the entry, and it is what the topic lists, the prep sheet and the summary draft use.
  - **Read or export** lays the month out for reading, with **Print or save as PDF** and **Download as text**
    (Markdown, private entries included: it is your own copy).
  - The app is sent the last two months of entries (plus anything flagged for a session). An older month is fetched
    when you open it; the calendar dots are there for every month from the start.
- **Sessions:** topics to bring (the entries you flagged), open homework, the prep sheet, and the sessions themselves,
  one per date. **Create** needs a date (any day, past or future): `POST /api/sessions` with a missing or impossible
  `date` answers 400 "Pick a date for the session." instead of quietly using today. Each session has:
  - **Before the session:** mood going in (1 to 5) and guided questions ("What's weighing on me this week?",
    "What do I want from this session?", "Anything I've been putting off bringing up?"). **Add as topic** turns an
    answer into a journal entry flagged for the session with one tap.
  - **Topics covered**: check off the flagged entries you talked about. They stay in the journal, marked as
    discussed; the rest stay flagged for next time. An entry you never flag is never a "topic".
  - **What we discussed** (autosaves, and can be kept private)
  - **After the session:** mood coming out and guided questions ("What stuck with me?", "What will I try before
    next time?", "Anything else I want to remember?"). **Add as takeaway** or **Add as homework** files the answer
    below with one tap. A new before or after mood replaces the earlier one for that session.
  - **Key takeaways**
  - **Homework and goals**, which stay on the Sessions page until checked
  - **Summary for Shelbi**
- **Insights:** plain counting and inline SVG charts, worked out from your own data (no AI, nothing sent): entries,
  days written in the last 30 and words in all; words per week for the last 12 weeks; the words that come up most
  (counted once per entry, common words left out); and mood only where you logged it: mood over time (30 days, 90
  days or all), mood by tag (compared with your usual once a tag has 3), and mood before vs after each session.
- **Search** (magnifier in the header): finds entries, "what we discussed", summaries, takeaways, homework and old
  check-in notes. Every word must match. Entries of any age are searched on your own server (the words go there in the
  body of a request, never in a URL, and nowhere else); the rest is searched in what the app has loaded.
  Tapping a result opens its session, or the journal on that entry's day.
- **Undo:** deleting an entry, takeaway, homework or check-in shows **Undo** for 6 seconds instead of an "are you
  sure?" box. Signing out or leaving the app sends the delete right away.
- **Recently deleted** (Settings): a deleted entry is kept for 30 days with everything about it (mood, tags, passage,
  flags), and **Put back** returns it. After 30 days the daily job removes it for good; you can also delete one, or
  all, for good yourself. A draft the writing box throws away doesn't go there.
- **Signed out mid-typing:** if the Access sign-in runs out while you type, the text stays in memory (never on the
  device). **Sign in** opens the Access sign-in in a new tab; when you come back, the text is saved, on the same screen.
- **Prep sheet:** the entries flagged for the session, open homework, and your mood since the last session (average,
  low and high, where you logged one). It's printable, and it leaves out private items.
- **Summary for Shelbi:**
  - Shows a note on what gets sent and a link to [Cloudflare's data-usage policy](https://developers.cloudflare.com/workers-ai/platform/data-usage/).
  - Has a per-item include list, with private items locked out, and a tone choice (warm, short or detailed).
  - **Draft summary** puts a draft in an editable box, with **Copy**, **Share** (the phone's share sheet, where
    available) and **Save**.
  - **Earlier versions:** when a draft (or "Use this") replaces the summary, the old one is kept, the last 10 per session.
  - The app never sends anything to anyone.
- **Settings:**
  - therapist name (optional, never sent to the AI)
  - **Sessions repeat** (off, weekly, every 2 weeks): when there is no upcoming session, the next one is added,
    counting from the latest session's date. Deleting an added session skips that week; it isn't added back.
  - **Sign-in:** shows the email you're signed in with, and **Sign out** (ends the Access sign-in in this browser)
  - light/dark/auto theme
  - **Tags:** add and remove tags of your own (a person, a place, a project). Removing one from the list doesn't
    take it off entries that have it.
  - **This device:** "Keep what I'm writing on this device until it is saved", off unless you turn it on, per phone or
    computer. Without it nothing you write is stored on the device. With it, the entry in the writing box is also kept
    in the browser's storage, so it survives the app closing or the connection dropping, and is put back and saved
    the next time you open the app; it is removed once the entry is saved or you sign out.
  - **AI connection** (see below): everything off by default. One switch lets a connected assistant read, another
    lets it add entries, a choice sets how much it reads ("Only what I mark" or "Everything not private"), and
    **What it did** lists its recent actions
  - **Download my data** (JSON, including each entry's mood and tags, old check-ins and summary versions) and **Restore from a backup**.
    Restore only adds rows that are missing (same ids); it never changes or removes anything, and rows that don't
    pass the same checks as the app are skipped and counted.

## How it's built

- One Cloudflare Worker (`src/worker.js`) serves the static files from `public/`. `scripts/build.mjs` inlines
  them into the bundle, and esbuild produces `dist/worker.js`. The Worker also serves the JSON API.
- D1 database `weekly-notes` (`schema.sql`): notes (the journal entries), entry_mood, entry_tags, entry_passage,
  ai_shared, trash, ai_log, therapy_sessions, items, mood_checkins, mood_tags, summary_versions, settings, ai_usage. An entry's day is the Chicago day of its
  `created_at`; a back-dated entry gets a `created_at` on that day. The Worker creates the six entry and AI tables
  (`entry_*`, `ai_shared`, `trash`, `ai_log`) itself if they are missing, so they need no schema step before a deploy.
- Workers AI binding `AI`, model `@cf/openai/gpt-oss-120b`. A draft costs about 20 to 28 neurons; the free
  allowance is 10,000 per day, which resets at midnight UTC (7 PM Central in summer, 6 PM in winter). The app allows 20 drafts per
  Chicago day, counted in `ai_usage` by one statement that adds a draft only while the day is under 20, so drafts
  asked for at the same moment can never pass the limit (a draft whose AI call fails is given back). When the count
  can't be read or written the draft is refused ("Couldn't check today's drafting limit just now"), never let through.
- Pure logic lives in `src/logic.js`: session topics, back-dating (`atDay`), `onThisDay`, the prep sheet, the AI prompt
  builder, and the counting for Insights (`writingStats`, `moodPoints`, `moodByDay`, `beforeAfter`, `topWords`,
  `tagInsights`, `insights`, `moodSince`), repeating sessions (`nextRepeatDate`) and backup checking (`cleanBackup`). `src/access.js` checks the
  Cloudflare Access token with WebCrypto and no libraries. `src/mcp.js` is the AI connection (below). Unit tests are
  in `test/logic.test.mjs`, `test/access.test.mjs` and `test/mcp.test.mjs`.
- No frameworks, no third-party requests, no analytics. The service worker caches static files only, never `/api/`.

## Security

- **Sign-in is Cloudflare Access.** Access sits in front of the whole app, page included, and only lets in the
  emails allowed by its policy, after a one-time code sent to that email. How long you stay signed in is the Access
  application's session duration. The app has no password and stores nothing about sign-ins.
- **The Worker checks Access's token as well.** Every request must carry a valid `Cf-Access-Jwt-Assertion` token:
  signed by the team's current keys (fetched from `https://<team>.cloudflareaccess.com/cdn-cgi/access/certs` and
  cached), issued by `ACCESS_TEAM_DOMAIN`, for one of the `ACCESS_AUD` applications, not expired, and for an email in
  `ACCESS_EMAILS`. Anything else gets 401, and missing settings get 503, so a mistake in the Access policy, or a route
  that skips Access, fails closed. A service token (no email) is accepted only if its client id is in
  `ACCESS_SERVICE_TOKENS` (for the live smoke test).
- **Local test keys** (`ACCESS_DEV_CERTS`, written by `devvars`) are refused on any hostname but localhost.
- **Writes** need the `X-Notes: 1` header and an exact `Origin` match.
- **Headers:**
  - a strict CSP (`default-src 'none'`, self only)
  - `X-Frame-Options: DENY`
  - `no-store` on all API responses
  - `Referrer-Policy: no-referrer`
  - HSTS
- **Logs:** Workers Logs keep errors and one line per failed request (method, path, status) only (Workers & Pages →
  weekly-notes → Logs). No headers, query text or note content: the Worker only prints "ai error", error names and
  those lines. Per-request logs (`invocation_logs`) are off on purpose, since they would keep every request's headers,
  including the Access sign-in cookie.
- **AI privacy:** private notes and items, private "what we discussed" text and anything unchecked are removed
  on the server before the prompt is built. The prompt tells the model to use only facts from the notes, never
  diagnose, and only ask for support if the notes do. Mood check-ins are never part of the prompt.
- **AI connection:** separate sign-in audience, off by default, reads only what is marked unless you widen it, private
  items always removed, adding is its own switch, add-only, every call logged by name. See "AI connection (MCP)".
- **On the device:** nothing you write, unless you turn on "Keep what I'm writing on this device" (Settings), which
  keeps the one unsaved entry in that browser until it is saved.

## AI connection (MCP)

The Worker is also a [Model Context Protocol](https://modelcontextprotocol.io) server at `/mcp`, so an AI assistant
(Claude, for example) can read the journal and help you reflect on it. `src/mcp.js`, no libraries; Streamable HTTP,
stateless (one JSON answer per POST, no sessions or streams).

**Tools**

| Tool | What it gives |
| --- | --- |
| `get_overview` | the five latest entries, next and last session, entries flagged for the session, open homework, recent mood, frequent words |
| `list_entries` | journal entries in full, newest first, with mood, tags and any passage picked for the session; optional `from` / `to` days, `tag`, `limit` |
| `search` | word search across entries, sessions, summaries, takeaways, homework and old check-in notes |
| `list_sessions` | sessions in full: discussed, takeaways, homework, summary, mood before and after, entries covered |
| `get_mood` | every mood logged (on entries and old check-ins) with tags, average per day and per tag |
| `add_entry` | saves a new, non-private entry (optionally with a mood, or flagged for the next session); only if adding is allowed |

**What the AI can and can't do**

- It never gets anything marked **Keep private**: private entries (and their mood and tags), takeaways, homework and
  check-ins, and "what we discussed" text that is kept private. They are removed in one place (`aiVisible`) before any tool runs. It never gets
  the therapist's name either.
- **It reads only what you mark, unless you say otherwise.** With "Only what I mark" (the default) it gets the entries
  you tapped **AI** on and the sessions you ticked, and nothing else: an unmarked session is absent with its
  takeaways, homework and moods, and old check-ins are absent. "Everything not private" opens all of it except what
  is private. An entry the assistant added itself is marked, so it can read it back.
- **Reading and adding are separate switches**, both off until you turn them on (Settings → AI connection). While
  reading is off every tool answers "turned off" and reads nothing; while adding is off `add_entry` is refused. It can
  never edit, flag, check off or delete anything, and it has no access to settings, backups, Recently deleted or export.
- **What it did** (Settings) lists its last 30 tool calls: which tool, when, and whether it was refused. Never what it
  asked or what it read. The last 200 are kept.
- A backup can't turn any of this on or widen it.
- What it reads goes to the assistant's company (Anthropic for Claude), under their terms, not Cloudflare's.

**Sign-in.** `/mcp` has its own Cloudflare Access application with its own audience (`ACCESS_MCP_AUD`). Access does the
OAuth sign-in for the assistant ([Managed OAuth](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/managed-oauth/));
the Worker then checks the Access token exactly as it does for the app, but for that audience, and only for a person
in `ACCESS_EMAILS` (never a service token). The two sides are separate: the app's sign-in can't call `/mcp`, and the
assistant's token can't open the page, `/api/` or the export. A request with another site's `Origin` is refused, so a
web page can't use your sign-in. Without `ACCESS_MCP_AUD`, `/mcp` answers 404.

**How it is set up**

- Zero Trust → Access controls → Applications → **Notes: AI connection**, a self-hosted application on
  `weekly-notes.therealdavidlarsen.workers.dev` covering `/mcp`, `/.well-known/oauth-authorization-server`,
  `/.well-known/oauth-protected-resource` and `/.well-known/oauth-protected-resource/*`. Policy **Only David** (one
  email, one-time PIN), the same as the Notes application.
- **Managed OAuth** is on for it: access tokens last 15 minutes, the grant 30 days, and the only allowed redirect URI
  is `https://claude.ai/api/mcp/auth_callback`. To connect another assistant, add its callback URL there.
- Its AUD tag is `ACCESS_MCP_AUD` in `wrangler.toml` `[vars]`.

**Connecting Claude**

1. In Claude: Customize → Connectors → Add custom connector, URL `https://weekly-notes.therealdavidlarsen.workers.dev/mcp`.
   Connect, and sign in with the emailed code.
2. In Notes: Settings → AI connection → turn it on, then tap **AI** on the entries (and tick the sessions) it may read.

To cut it off: turn the switch off (instant), disconnect the connector in Claude, or revoke the application's tokens
in Zero Trust.

## Automatic backup and the session reminder

- **Daily backup:** every evening the daily job writes the same file as *Download my data* to the private R2 bucket
  `weekly-notes-backups` as `notes-backup-YYYY-MM-DD.json` and keeps the newest 30. Settings → Backup → *Saved copies*
  lists them with a download each, and *Save a copy now*. The files are only reachable through the app, behind Access.
  To bring one back, download it and use *Restore from a backup* (it only adds what's missing).
- **Session reminder:** the evening before a session (the daily job runs at 00:00 UTC: 6 pm Central in winter, 7 pm in
  summer) an email says there is a session tomorrow and how many topics and homework items are waiting. It never
  contains anything you wrote, and not the therapist's name: email isn't private the way the app is. One per session;
  on by default, with a switch and *Send a test email* under Settings. It goes through Cloudflare Email Routing to the
  first `ACCESS_EMAILS` address (which must be a verified destination there), from `MAIL_FROM`.


## Inside Home

Notes also opens inside Home (`larsdav/home`), at `https://home.therealdavidlarsen.workers.dev/notes/`. Home forwards
`/notes/…` to this Worker over a service binding with `/notes` taken off, the origin kept and
`X-Forwarded-Prefix: /notes` set, so the API and its checks don't change. The page and service worker use addresses
relative to where the app is served, so they work at either address; the service worker clears only caches named
`notes-`, because Home's apps share one origin. The install manifest's `id` stays `/` at the app's own address (an
installed app keeps its identity); inside Home the Worker serves it with `id` `/notes/`, since `/` there is Home's.
A sign-in through Home carries Home's Access audience, so Home's tag must be added to `ACCESS_AUD` (after the Access
application exists) before Notes works there. The AI connection (`/mcp`), reminder emails and backups stay on the
app's own address.

## Develop and test

```sh
npm run build                     # inline assets + bundle
npm test                          # unit tests
node scripts/mk-deploy.mjs devvars && npx wrangler d1 execute weekly-notes --local --file schema.sql
npx wrangler dev --config wrangler.local.toml --port 8787   # local (no AI locally; drafting shows as unavailable)
BASE=http://localhost:8787 node test/api.mjs main
BASE=http://localhost:8787 node test/api.mjs features   # local only
BASE=http://localhost:8787 node test/api.mjs mcp        # local only: the AI connection
BASE=http://localhost:8787 node test/api.mjs journal    # local only: recently deleted, passages, tags, months, search, export
BASE=http://localhost:8787 SHOTS=/tmp/shots CHROME=/path/to/chrome node test/ui.mjs
```

`devvars` writes `.dev.vars` with test Access settings and a throwaway signing key; the tests sign their own Access
tokens with it (`test/access-dev.mjs`). A plain browser can't open the local app, because it has no Access token;
the UI tests add one to every request.

Against the live app, the tests sign in with an Access **service token**: create one in Zero Trust (Access,
Service credentials), add a **Service Auth** rule for it to the Access application's policy, add its client id to
`ACCESS_SERVICE_TOKENS`, and pass `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET`. Live-only phase of
`test/api.mjs`: `draft` (real AI drafts from fake notes).

**If the live database already holds real notes, run only the smoke test.** `api.mjs` and `ui.mjs` delete all
notes and sessions and overwrite settings. `test/smoke.mjs` reads the app, adds one TEST check-in or private TEST entry at a time and
deletes it by id, never prints content and takes no screenshots:

```sh
BASE=https://<worker-url> CF_ACCESS_CLIENT_ID=... CF_ACCESS_CLIENT_SECRET=... node test/smoke.mjs   # phone + desktop
```

All test data starts with "TEST". On an empty database only, delete everything with SQL afterwards (notes, therapy_sessions, items,
mood_checkins, settings, ai_usage).

## Cloudflare Access setup

- The Zero Trust Access application **Notes** covers `weekly-notes.therealdavidlarsen.workers.dev` (and the Worker
  itself). Its policy **Only David** allows one email, the login method is a one-time PIN by email, and a sign-in
  lasts 30 days. It is the same setup as the Daily Word app.
- The Worker's settings are in `wrangler.toml` `[vars]`: `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD` (the Notes app's AUD tag,
  and Home's, comma separated: see "Inside Home") and `ACCESS_EMAILS`. `scripts/mk-deploy.mjs deploy` sends them with every deploy. To let someone else in, add their
  email both to the Access policy and to `ACCESS_EMAILS`.
- `ACCESS_SERVICE_TOKENS` (optional, for the live smoke test): see Develop and test.

To sign out every device, revoke the sessions in Zero Trust (Access, Applications, the app, Revoke existing tokens).

## Deploy

**Every push to `main` deploys.** The Worker is connected to this repo through Cloudflare Workers Builds, which runs
`npm run build` (the build, then the unit tests: a failing test stops the deploy) and then `npx wrangler deploy` with
`wrangler.toml` (D1, Workers AI, the `ACCESS_*` variables, logs on). `.github/workflows/test.yml` runs the same on
every push and pull request. Secrets on the Worker are kept. So `wrangler.toml` must always be the complete production config, and
anything pushed to `main` goes live within a few minutes.

Schema changes are not part of a deploy: run `npx wrangler d1 execute weekly-notes --remote --file schema.sql`
(additive, safe on live data), or the `schema` script below, before pushing code that needs them.

## Deploy (no wrangler login; through the Cloudflare API)

Schema changes are additive (`CREATE TABLE/INDEX IF NOT EXISTS`), so `schema` is safe to run on the live database
before a deploy; it never drops or rewrites data.

`node scripts/mk-deploy.mjs schema|deploy|sql "..."` writes a script to `/tmp/wn-deploy/`. Run each script with the
Cloudflare MCP `execute` tool on account `5d52800e9af3efd357985ee6297e1025`. The deploy sends Smart Placement from
`wrangler.toml` `[placement]`, as Workers Builds does, so either way of deploying keeps it.

`deploy` sends the `ACCESS_*` variables from `wrangler.toml` `[vars]` (an environment variable of the same name
overrides one) and keeps existing secrets.
