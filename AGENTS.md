# Notes

David's private, single-user journal: dated entries, read back by day and month, with prep for and write-ups of
weekly sessions and an optional AI-drafted summary to share. One Cloudflare Worker (plain JavaScript, inlined static
assets) with D1, Workers AI, R2 and Email Routing, behind Cloudflare Access, plus an MCP server at `/mcp`.
`README.md` is the full reference; read the section you touch.

## Commands

- `.agents/check.sh`: every script parses, `npm run build` bundles and runs the unit tests (`npm test`: logic,
  Access, MCP). Under 5 seconds, no network.
- One test file: `node --test test/logic.test.mjs`.
- **API and UI tests, on a local server only** (about a minute; no Cloudflare login):
  ```sh
  npm run build && node scripts/mk-deploy.mjs devvars && npx wrangler d1 execute weekly-notes --local --file schema.sql
  npx wrangler dev --config wrangler.local.toml --port 8787 &
  BASE=http://localhost:8787 node test/api.mjs main        # also: features, mcp, journal
  BASE=http://localhost:8787 SHOTS=$(mktemp -d) CHROME=/opt/pw-browsers/chromium node test/ui.mjs
  ```
  Stop the server and delete `.dev.vars` afterwards. **Use the UI test for any UI change.**

## Layout

- `src/worker.js`: routes, data, AI drafts, backups, cron. `src/logic.js`: pure logic (Chicago time, journal, prep
  sheet, the exact text sent to the AI). `src/mcp.js`: the AI connection. `src/access.js`: the Access check.
- `public/`: the app (`index.html`, `app.js`, `theme.js`, `app.css`, `sw.js`). `kit.css` is the shared design kit,
  copied from larsdav/home (`public/_home/kit/`, README "Using the kit"): never edit it here; `app.css` adds only what it
  lacks. `scripts/build.mjs` inlines it into
  `src/assets.gen.js` and bundles `dist/worker.js` (both generated, git-ignored).
- `schema.sql`: every table, additive only (`IF NOT EXISTS`). `test/`: unit tests (`*.test.mjs`), and the API, UI
  and live smoke tests.

## Rules

- **Every push to `main` deploys to production** through Workers Builds (build and unit tests, then deploy). Work on
  a branch and open a pull request. Never deploy, run anything `--remote`, use `scripts/mk-deploy.mjs
  deploy|schema|sql`, or change secrets. The Cloudflare MCP `execute` tool reaches production and the guard cannot
  see it: don't use it.
- **`test/api.mjs` and `test/ui.mjs` delete every note and session.** Only ever point `BASE` at the local server.
  The live app is David's real journal: never test against it.
- **Schema changes are not part of a deploy.** Add to `schema.sql` (`CREATE ... IF NOT EXISTS`, never a drop or a
  rewrite) and say in the pull request that David must run it before merging.
- **Private stays private.** Anything marked private never reaches the AI, the prep sheet, the summary or the MCP
  server (`src/logic.js`, tested in `test/logic.test.mjs` and `test/mcp.test.mjs`). Emails never contain anything
  written in the app. Never put journal text in logs, issues or pull requests; test data starts with "TEST".
- Every request stays behind the Access check; writes need the same-origin check. No third-party scripts, fonts or
  requests; search engines stay told not to index.
- Logic goes in pure functions in `src/logic.js` with a test. A behaviour change comes with a test that would have
  failed before it. Dates are America/Chicago; tests pass dates in.
- **Update `README.md` in the same change** when behaviour, a route or a setting changes.
- No new dependencies without asking.
- Style: match the file. Plain modern JavaScript (ES modules), a comment at the top of each file saying what it is
  for. Commit subjects say what changes for the writer, e.g. "Turn the app into a journal: write on Today, read back
  in Journal".

<!-- factory:start (managed by the factory: install.sh rewrites this block; edit the rest of the file freely) -->
## How agents work here

This applies to any coding agent, whatever the model or tool.

- **Done means checked:** run `.agents/check.sh` before saying work is done. It must pass. Never weaken, skip or delete
  a check to get a pass. A pull request's acceptance criteria each carry their evidence, and only an independent
  review's word that one is met counts (`.github/pull_request_template.md`).
- **Never** push to a branch in `.agents/protected-branches` (open a pull request), run a command
  `.agents/blocked-commands` lists, or change a file `.agents/frozen-paths` freezes. Unsure about a command? Run
  `.agents/bin/guard.sh cmd "<command>"`: exit 2 means no. These are deliberate; don't work around them.
- **New clone:** run `git config core.hooksPath .agents/git-hooks` once, so commits and pushes are checked too.
- **Commit messages never name an AI model** (no "Claude Opus", "GPT-5", no `Co-Authored-By` trailer naming one); the
  commit-msg hook refuses them. "Claude Code" or a session link is fine.
- **Lessons** every app learnt about the platforms they share are in `.agents/lessons.md`: read it before planning.
- **Procedures**, in `.agents/workflows/`: `spec.md` turns an idea into an issue; `work-issue.md` takes an issue to a
  reviewed pull request; `review.md` is how to review a change you did not write; `retro.md` turns a mistake into a
  rule, a check or a test. Follow them when asked to do those things, in any words.
<!-- factory:end -->
