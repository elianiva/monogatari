-- Settings the admin saves in Settings, one row per key.
CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- Student profiles. A name signs a student in, so it is unique without regard to case.
CREATE TABLE users (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  reading TEXT NOT NULL DEFAULT '',
  level TEXT NOT NULL DEFAULT 'Low N5',
  goals TEXT NOT NULL DEFAULT ''
);

-- Notes to review: words looked up in Reading and mistakes from Speak.
CREATE TABLE notes (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  target TEXT NOT NULL,
  outcome TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX notes_user ON notes(user_id, id);

-- Failed sign-ins by client address, for the sign-in limit.
CREATE TABLE signin_failures (
  address TEXT NOT NULL,
  at INTEGER NOT NULL
);
CREATE INDEX signin_failures_address ON signin_failures(address, at);
