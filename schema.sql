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

-- Mood check-ins (1-5). Daily ones have no session; before/after ones attach to a session (one per phase).
-- Never sent to the AI; private ones are also left off the prep sheet.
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

-- Tags on mood check-ins (the fixed list is MOOD_TAGS in src/logic.js). Never sent to the AI.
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

-- Passkeys (fingerprint / screen-lock sign-in). Only public keys are stored.
CREATE TABLE IF NOT EXISTS passkeys (
  id TEXT PRIMARY KEY,                       -- credential id, base64url
  public_key TEXT NOT NULL,                  -- SPKI, base64url
  alg INTEGER NOT NULL,                      -- -7 (ES256) | -257 (RS256)
  name TEXT NOT NULL DEFAULT '',
  sign_count INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  last_used INTEGER
) WITHOUT ROWID;
-- One-time WebAuthn challenges, valid for 5 minutes.
CREATE TABLE IF NOT EXISTS webauthn_challenges (challenge TEXT PRIMARY KEY, kind TEXT NOT NULL, created_at INTEGER NOT NULL) WITHOUT ROWID;
