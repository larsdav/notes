-- Notes schema (Cloudflare D1 / SQLite). Single user.
CREATE TABLE IF NOT EXISTS notes (
  id INTEGER PRIMARY KEY,
  text TEXT NOT NULL,
  starred INTEGER NOT NULL DEFAULT 0,        -- "bring to session"
  private INTEGER NOT NULL DEFAULT 0,        -- never sent to the AI, never on the prep sheet
  covered_at INTEGER,                        -- epoch ms; NULL = open (carries over)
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

-- Sign-in sessions: only the SHA-256 of the random cookie token is stored.
CREATE TABLE IF NOT EXISTS auth_sessions (
  token_hash TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  last_seen INTEGER NOT NULL,
  keep INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;

-- Failed sign-ins, for rate limiting.
CREATE TABLE IF NOT EXISTS login_attempts (id INTEGER PRIMARY KEY, ip TEXT NOT NULL, at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS idx_attempts ON login_attempts(ip, at);
CREATE INDEX IF NOT EXISTS idx_attempts_at ON login_attempts(at);
