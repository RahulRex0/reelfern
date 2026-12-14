-- OAuth secrets in this table are sealed to the owning profile by AES-GCM.
CREATE TABLE source_accounts (
  profile TEXT PRIMARY KEY REFERENCES profiles(id) ON DELETE CASCADE,
  imdb TEXT,
  state_hash TEXT,
  verifier TEXT,
  state_until INTEGER,
  exchanging INTEGER NOT NULL DEFAULT 0,
  callback TEXT,
  tokens TEXT,
  refreshing_until INTEGER NOT NULL DEFAULT 0,
  resume_at INTEGER NOT NULL DEFAULT 0,
  error TEXT
);

-- One snapshot per source, with one compact JSON record per validated page.
-- A new job replaces the previous run and cascades the obsolete pages.
CREATE TABLE source_runs (
  profile TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  source TEXT NOT NULL CHECK(source IN ('imdb', 'trakt')),
  job TEXT NOT NULL,
  cursor TEXT NOT NULL DEFAULT '',
  total INTEGER,
  received INTEGER NOT NULL DEFAULT 0,
  finished INTEGER NOT NULL DEFAULT 0,
  claim TEXT,
  lease_until INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (profile, source)
);
CREATE TABLE source_pages (
  profile TEXT NOT NULL,
  source TEXT NOT NULL,
  cursor TEXT NOT NULL,
  items TEXT NOT NULL CHECK(json_valid(items)),
  PRIMARY KEY (profile, source, cursor),
  FOREIGN KEY (profile, source) REFERENCES source_runs(profile, source) ON DELETE CASCADE
);
CREATE TABLE source_removals (
  profile TEXT NOT NULL,
  source TEXT NOT NULL,
  id TEXT NOT NULL,
  date TEXT NOT NULL,
  score INTEGER NOT NULL,
  PRIMARY KEY (profile, source, id),
  FOREIGN KEY (profile, source) REFERENCES source_runs(profile, source) ON DELETE CASCADE
);
