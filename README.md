# Notes

A private, single-user notes app for preparing for and writing up weekly sessions, plus an optional
AI-drafted summary to share. Live at https://weekly-notes.therealdavidlarsen.workers.dev. It is installable
as an Android Chrome app ("Install app"), and it works on a computer too.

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
  sure?" box. Locking or leaving the app sends the delete right away.
- **Signed out mid-typing:** if the session runs out while you type, the text stays in memory (never on the
  device) and is saved as soon as you sign back in, on the same screen.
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
  - **Fingerprint unlock** (passkeys): set up per device after re-entering the password; list and remove devices
  - light/dark/auto theme, keep me signed in, **Lock now**, **Sign out everywhere**
  - **Download my data** (JSON, including check-ins with tags and summary versions) and **Restore from a backup**.
    Restore only adds rows that are missing (same ids); it never changes or removes anything, and rows that don't
    pass the same checks as the app are skipped and counted.

## How it's built

- One Cloudflare Worker (`src/worker.js`) serves the static files from `public/`. `scripts/build.mjs` inlines
  them into the bundle, and esbuild produces `dist/worker.js`. The Worker also serves the JSON API.
- D1 database `weekly-notes` (`schema.sql`): notes, therapy_sessions, items, mood_checkins, mood_tags,
  summary_versions, settings, ai_usage, auth_sessions, login_attempts, passkeys, webauthn_challenges.
- Workers AI binding `AI`, model `@cf/openai/gpt-oss-120b`. A draft costs about 20 to 28 neurons; the free
  allowance is 10,000 per day, which resets at midnight UTC (7 PM Central in summer, 6 PM in winter). The app allows 20 drafts per day.
- Pure logic lives in `src/logic.js`: carry-over, the prep sheet, the AI prompt builder, session expiry, and the
  streak and insight counting (`streakInfo`, `moodByDay`, `beforeAfter`, `topWords`, `tagInsights`, `insights`,
  `moodSince`), repeating sessions (`nextRepeatDate`) and backup checking (`cleanBackup`). `src/webauthn.js` checks
  passkeys with WebCrypto and no libraries. Unit tests are in `test/logic.test.mjs` and `test/webauthn.test.mjs`.
- No frameworks, no third-party requests, no analytics. The service worker caches static files only, never `/api/`.

## Security

- **One password.** The Worker secret `PASSWORD_HASH` holds a salted PBKDF2-SHA256 hash
  (`v2:<iterations>:<salt>:<hash>`, 30,000 rounds to stay inside the Workers Free CPU limit). The hash is computed
  locally from the `NOTES_PASSWORD_DAVID` env var, and the plain-text password is never sent or stored. The older
  single-SHA-256 `v1:<salt>:<hash>` is still accepted until the secret is rotated (see Deploy). The comparison runs
  in constant time (`crypto.subtle.timingSafeEqual`).
- **Fingerprint unlock (passkeys).** WebAuthn with user verification required (fingerprint, face or screen lock).
  Adding a device needs a signed-in session and the password again. Only the public key is stored. Every sign-in
  uses a one-time challenge (5 minutes) and a signature check against this site's origin; a signature counter
  that goes backwards is refused. "Sign out everywhere" and a password change don't remove passkeys; remove a
  lost device in Settings.
- **Login limits (D1):**
  - 5 failures per IP (IPv6 grouped by /64) per 15 minutes
  - 10 failures from anywhere per 15 minutes
  - 20 failures per minute globally
  - Each attempt is recorded and counted in one D1 transaction before the password is checked, so parallel
    requests can't get extra guesses.
  - A successful sign-in clears the counters.
- **Sessions:** a random 32-byte token in a `__Host-wn` cookie (HttpOnly, Secure, SameSite=Strict). D1 stores
  only its SHA-256. Sessions sign out after 30 minutes of inactivity, or with "keep me signed in" after 14 days
  idle, with a 30-day cap.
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

Live-only phases of `test/api.mjs`:

- `draft`: real AI drafts from fake notes
- `mkexp` + `expiry`: age two sessions by 31 minutes in D1 between the two steps
- `ratelimit`: locks sign-in for 15 minutes; clear `login_attempts` afterwards
- `global`: insert 20 recent attempts first

**If the live database already holds real notes, run only the smoke test.** `api.mjs` and `ui.mjs` delete all
notes and sessions, overwrite settings and sign out every device. `test/smoke.mjs` reads the app, adds one TEST
check-in at a time and deletes it by id, never prints content, takes no screenshots and signs out only its own
sessions:

```sh
BASE=https://<worker-url> node test/smoke.mjs   # phone + desktop, needs NOTES_PASSWORD_DAVID in env
```

All test data starts with "TEST". On an empty database only, delete everything with SQL afterwards (notes, therapy_sessions, items,
mood_checkins, login_attempts, auth_sessions, settings, ai_usage).

## Deploy with wrangler

`wrangler.toml` is for local dev and has no AI binding, so don't `wrangler deploy` with it. Use a config that
matches the metadata in `scripts/mk-deploy.mjs` (D1 `DB`, AI `AI`, observability off) and upload the built bundle:

```sh
npm run build
npx wrangler d1 execute weekly-notes --remote --file schema.sql   # additive, safe on live data
npx wrangler deploy --config <deploy.toml> --no-bundle            # keeps the PASSWORD_HASH secret
```

To move the password to the v2 (PBKDF2) hash, or change it:

```sh
NOTES_PASSWORD_DAVID='...' node scripts/mk-deploy.mjs hash | npx wrangler secret put PASSWORD_HASH --name weekly-notes
```

## Deploy (no wrangler login; through the Cloudflare API)

Schema changes are additive (`CREATE TABLE/INDEX IF NOT EXISTS`), so `schema` is safe to run on the live database
before a deploy; it never drops or rewrites data.

`node scripts/mk-deploy.mjs schema|deploy|secret|sql "..."` writes a script to `/tmp/wn-deploy/`. Run each
script with the Cloudflare MCP `execute` tool on account `5d52800e9af3efd357985ee6297e1025`. The secret file
holds only the salted hash and is created with mode 0600; `shred -u` it right after use. The deploy keeps
existing secrets (`keep_bindings: ["secret_text"]`).

To change the password, set a new `NOTES_PASSWORD_DAVID`, then run `secret`, execute it, and shred the file.
Signed-in sessions stay signed in until you use **Sign out everywhere**.
