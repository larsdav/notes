-- Notes schema (Cloudflare D1 / SQLite). Single user.
-- `notes` holds the journal entries. An entry's day is the America/Chicago day of created_at (a back-dated entry gets a
-- created_at on that day). Its optional mood and tags are in entry_mood and entry_tags below.
CREATE TABLE IF NOT EXISTS notes (
  id INTEGER PRIMARY KEY,
  text TEXT NOT NULL,
  starred INTEGER NOT NULL DEFAULT 0,        -- "bring to session"
  private INTEGER NOT NULL DEFAULT 0,        -- never sent to any AI (summary draft or /mcp), never on the prep sheet
  covered_at INTEGER,                        -- epoch ms it was checked off in a session; NULL = not yet (still a topic while starred)
  covered_session_id INTEGER,                -- therapy_sessions.id it was covered in (optional)
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_notes_open ON notes(covered_at);

CREATE TABLE IF NOT EXISTS therapy_sessions (
  id INTEGER PRIMARY KEY,
  date TEXT NOT NULL,                        -- America/Chicago day "YYYY-MM-DD"
  discussed TEXT NOT NULL DEFAULT '',
  discussed_private INTEGER NOT NULL DEFAULT 0,
  summary TEXT NOT NULL DEFAULT '',          -- the edited summary for Shelbi
  summary_tone TEXT,
  summary_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

-- Takeaways and homework, per session.
CREATE TABLE IF NOT EXISTS items (
  id INTEGER PRIMARY KEY,
  session_id INTEGER NOT NULL,
  kind TEXT NOT NULL,                        -- 'takeaway' | 'homework'
  text TEXT NOT NULL,
  private INTEGER NOT NULL DEFAULT 0,
  done INTEGER NOT NULL DEFAULT 0,           -- homework only
  done_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_items_session ON items(session_id);

CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;

-- AI drafts per Chicago day (cap 20) and the neurons they reported.
CREATE TABLE IF NOT EXISTS ai_usage (day TEXT PRIMARY KEY, drafts INTEGER NOT NULL DEFAULT 0, neurons REAL NOT NULL DEFAULT 0) WITHOUT ROWID;

-- Optional mood (1-5) and tags on a journal entry. The Worker also creates these two itself if they are missing.
CREATE TABLE IF NOT EXISTS entry_mood (note_id INTEGER PRIMARY KEY, score INTEGER NOT NULL) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS entry_tags (note_id INTEGER NOT NULL, tag TEXT NOT NULL, PRIMARY KEY (note_id, tag)) WITHOUT ROWID;

-- Mood check-ins (1-5). The app no longer adds daily ones (mood is part of an entry now); the old ones stay and show
-- in the journal on their day. Daily ones have no session; before/after ones attach to a session (one per phase).
-- Never part of the summary draft; private ones are also left off the prep sheet and out of the AI connection (/mcp).
CREATE TABLE IF NOT EXISTS mood_checkins (
  id INTEGER PRIMARY KEY,
  day TEXT NOT NULL,                         -- America/Chicago day "YYYY-MM-DD"
  score INTEGER NOT NULL,                    -- 1 (rough) .. 5 (great)
  note TEXT NOT NULL DEFAULT '',             -- optional one line
  private INTEGER NOT NULL DEFAULT 0,
  session_id INTEGER,                        -- therapy_sessions.id for before/after check-ins
  phase TEXT,                                -- NULL (daily) | 'before' | 'after'
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_mood_day ON mood_checkins(day);
CREATE INDEX IF NOT EXISTS idx_mood_session ON mood_checkins(session_id);

-- Tags on mood check-ins (the fixed list is MOOD_TAGS in src/logic.js). Never part of the summary draft.
CREATE TABLE IF NOT EXISTS mood_tags (mood_id INTEGER NOT NULL, tag TEXT NOT NULL, PRIMARY KEY (mood_id, tag)) WITHOUT ROWID;

-- Earlier versions of a session's summary (the last 10 per session), kept when a draft or restore replaces it.
CREATE TABLE IF NOT EXISTS summary_versions (
  id INTEGER PRIMARY KEY,
  session_id INTEGER NOT NULL,
  text TEXT NOT NULL,
  tone TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_versions_session ON summary_versions(session_id);

-- Sign-in is Cloudflare Access, so the app keeps no sign-in tables. A database from before the switch may still have
-- auth_sessions, login_attempts, passkeys and webauthn_challenges; nothing uses them, and they can be dropped (README).
