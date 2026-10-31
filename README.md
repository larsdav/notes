# Notes

A private, single-user notes app for preparing for and writing up weekly sessions, plus an optional
AI-drafted summary to share. Live at https://weekly-notes.therealdavidlarsen.workers.dev. It is installable
as an Android Chrome app ("Install app"), and it works on a computer too.

Sign-in is [Cloudflare Access](https://developers.cloudflare.com/cloudflare-one/policies/access/): you enter your
email and type in the one-time code Cloudflare sends you. There is no password.

The name on the device and in the browser tab is just "Notes", with a plain notepad icon. Search engines are
told not to index it (meta tag, `X-Robots-Tag`, `robots.txt`).

## What it does

- **Home:** open homework, starred "bring to session" topics, a **Next session prep** button and a big **Add a note** button.
  - **Check-in:** tap a mood from 1 (rough) to 5 (great), optionally tag it (sleep, work, family, relationship,
    health, money, friends, exercise), add an optional one-line note, and optionally keep it private.
    You can check in as many times a day as you like.
  - **Streak:** the number of consecutive days (America/Chicago) with a check-in or a note. It stays alive until the
    end of today if you logged something yesterday.
  - **In-app reminders only:** a "Check in today" nudge when you haven't checked in today, and a "Get ready" nudge
    when a session is today or tomorrow and you haven't logged your mood going in. Nothing is pushed or sent; you
    only see them when you open the app.
- **This week:** notes autosave as you type (Gboard's mic works in the text box). Each note has:
  - a star for **Bring to session**
  - **Keep private**
  - a check-off for when it's covered
  - edit and delete

  Times are shown in America/Chicago. Open notes from before the last session show under **Carried over**
  until you check them off.
- **Sessions:** one per date. Each session has:
  - **Before the session:** mood going in (1 to 5) and guided questions ("What's weighing on me this week?",
    "What do I want from this session?", "Anything I've been putting off bringing up?"). **Add as topic** turns an
    answer into a starred note in This week with one tap.
  - **Topics covered**, which checks off notes
  - **What we discussed** (autosaves, and can be kept private)
  - **After the session:** mood coming out and guided questions ("What stuck with me?", "What will I try before
    next time?", "Anything else I want to remember?"). **Add as takeaway** or **Add as homework** files the answer
    below with one tap. A new before or after mood replaces the earlier one for that session.
  - **Key takeaways**
  - **Homework and goals**, which stay on Home until checked
  - **Summary for Shelbi**
- **Insights:** plain counting and inline SVG charts, worked out from your own data (no AI, nothing sent):
  current and longest streak, 7-day average mood, mood over time (30 days, 90 days or all), mood before vs after
  each session with the average change, mood by tag (compared with your usual once a tag has 3 check-ins), the
  words that come up most in your notes (counted once per note, common words left out), and recent check-ins.
- **Search** (magnifier in the header): finds notes, "what we discussed", summaries, takeaways, homework and
  check-in notes. Every word must match. It searches what the app has already loaded, so nothing new is sent.
  Tapping a result opens its session, or the note in This week.
- **Undo:** deleting a note, takeaway, homework or check-in shows **Undo** for 6 seconds instead of an "are you
  sure?" box. Signing out or leaving the app sends the delete right away.
- **Signed out mid-typing:** if the Access sign-in runs out while you type, the text stays in memory (never on the
  device). **Sign in** opens the Access sign-in in a new tab; when you come back, the text is saved, on the same screen.
- **Prep sheet:** starred and open topics, open homework, and your mood since the last session (average, low,
  high and any check-in notes). It's printable, and it leaves out private items, including private check-ins.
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
  - **Download my data** (JSON, including check-ins with tags and summary versions) and **Restore from a backup**.
    Restore only adds rows that are missing (same ids); it never changes or removes anything, and rows that don't
    pass the same checks as the app are skipped and counted.

## How it's built

- One Cloudflare Worker (`src/worker.js`) serves the static files from `public/`. `scripts/build.mjs` inlines
  them into the bundle, and esbuild produces `dist/worker.js`. The Worker also serves the JSON API.
- D1 database `weekly-notes` (`schema.sql`): notes, therapy_sessions, items, mood_checkins, mood_tags,
  summary_versions, settings, ai_usage.
- Workers AI binding `AI`, model `@cf/openai/gpt-oss-120b`. A draft costs about 20 to 28 neurons; the free
  allowance is 10,000 per day, which resets at midnight UTC (7 PM Central in summer, 6 PM in winter). The app allows 20 drafts per day.
- Pure logic lives in `src/logic.js`: carry-over, the prep sheet, the AI prompt builder, and the
  streak and insight counting (`streakInfo`, `moodByDay`, `beforeAfter`, `topWords`, `tagInsights`, `insights`,
  `moodSince`), repeating sessions (`nextRepeatDate`) and backup checking (`cleanBackup`). `src/access.js` checks the
  Cloudflare Access token with WebCrypto and no libraries. Unit tests are in `test/logic.test.mjs` and
  `test/access.test.mjs`.
- No frameworks, no third-party requests, no analytics. The service worker caches static files only, never `/api/`.

## Security

- **Sign-in is Cloudflare Access.** Access sits in front of the whole app, page included, and only lets in the
  emails allowed by its policy, after a one-time code sent to that email. How long you stay signed in is the Access
  application's session duration. The app has no password and stores nothing about sign-ins.
- **The Worker checks Access's token as well.** Every request must carry a valid `Cf-Access-Jwt-Assertion` token:
  signed by the team's current keys (fetched from `https://<team>.cloudflareaccess.com/cdn-cgi/access/certs` and
  cached), issued by `ACCESS_TEAM_DOMAIN`, for the `ACCESS_AUD` application, not expired, and for an email in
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
- **AI privacy:** private notes and items, private "what we discussed" text and anything unchecked are removed
  on the server before the prompt is built. The prompt tells the model to use only facts from the notes, never
  diagnose, and only ask for support if the notes do. Mood check-ins are never part of the prompt.

## Develop and test

```sh
npm run build                     # inline assets + bundle
npm test                          # unit tests
node scripts/mk-deploy.mjs devvars && npx wrangler d1 execute weekly-notes --local --file schema.sql
npx wrangler dev --port 8787      # local (no AI binding locally; drafting shows as unavailable)
BASE=http://localhost:8787 node test/api.mjs main
BASE=http://localhost:8787 node test/api.mjs features   # local only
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
notes and sessions and overwrite settings. `test/smoke.mjs` reads the app, adds one TEST check-in at a time and
deletes it by id, never prints content and takes no screenshots:

```sh
BASE=https://<worker-url> CF_ACCESS_CLIENT_ID=... CF_ACCESS_CLIENT_SECRET=... node test/smoke.mjs   # phone + desktop
```

All test data starts with "TEST". On an empty database only, delete everything with SQL afterwards (notes, therapy_sessions, items,
mood_checkins, settings, ai_usage).

## Set up Cloudflare Access

1. In the Cloudflare dashboard, open the Worker, then **Settings**, **Domains & Routes**, and turn on **Cloudflare
   Access** for the `workers.dev` URL. (Or, in Zero Trust, **Access**, **Applications**, add a self-hosted application
   for the Worker's hostname.) This also sets up your Zero Trust team if you don't have one.
2. In the Access application: the policy allows your email (action Allow, include: Emails). **One-time PIN** is the
   login method. Set the session duration (for example 1 week or 1 month).
3. Copy the application's **Application Audience (AUD) tag** and your team domain (`<team>.cloudflareaccess.com`,
   in Zero Trust, Settings).
4. Give the Worker these variables (plain text, not secrets), either in the dashboard (Worker, Settings, Variables)
   or in the environment when running `node scripts/mk-deploy.mjs deploy`:
   - `ACCESS_TEAM_DOMAIN`: `<team>.cloudflareaccess.com`
   - `ACCESS_AUD`: the AUD tag
   - `ACCESS_EMAILS`: your email (several can be separated with commas)
   - `ACCESS_SERVICE_TOKENS` (optional): service token client ids for the live smoke test
5. Deploy. Until the variables are set the app answers "Sign-in is not configured yet."
6. Clean up what the password sign-in left behind: delete the Worker secret `PASSWORD_HASH`, and optionally drop the
   unused tables:
   `node scripts/mk-deploy.mjs sql "DROP TABLE IF EXISTS auth_sessions" "DROP TABLE IF EXISTS login_attempts" "DROP TABLE IF EXISTS passkeys" "DROP TABLE IF EXISTS webauthn_challenges"`.

To sign out every device, revoke the sessions in Zero Trust (Access, Applications, the app, Revoke existing tokens).

## Deploy with wrangler

`wrangler.toml` is for local dev and has no AI binding, so don't `wrangler deploy` with it. Use a config that
matches the metadata in `scripts/mk-deploy.mjs` (D1 `DB`, AI `AI`, the `ACCESS_*` variables, observability off) and
upload the built bundle:

```sh
npm run build
npx wrangler d1 execute weekly-notes --remote --file schema.sql   # additive, safe on live data
npx wrangler deploy --config <deploy.toml> --no-bundle
```

## Deploy (no wrangler login; through the Cloudflare API)

Schema changes are additive (`CREATE TABLE/INDEX IF NOT EXISTS`), so `schema` is safe to run on the live database
before a deploy; it never drops or rewrites data.

`node scripts/mk-deploy.mjs schema|deploy|sql "..."` writes a script to `/tmp/wn-deploy/`. Run each script with the
Cloudflare MCP `execute` tool on account `5d52800e9af3efd357985ee6297e1025`.

`deploy` writes the `ACCESS_*` variables to the Worker if `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD` and `ACCESS_EMAILS`
(and optionally `ACCESS_SERVICE_TOKENS`) are set in the environment. Without them it keeps the variables already on
the Worker (`keep_bindings`), for example ones set in the dashboard.
