-- Remember first-page recommendations per profile and row over the last 30 UTC days
-- to slowly rotate shelves (7-day grace, 14-day Top-5 protection, max 1 movie/row every 3 days).
-- Cascades on profile deletion; stale entries older than 30 days are pruned during scheduled cleanup.
CREATE TABLE recommendation_history (
  profile TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  row TEXT NOT NULL,
  id TEXT NOT NULL,
  first_day INTEGER NOT NULL,
  last_day INTEGER NOT NULL,
  days_shown REAL NOT NULL DEFAULT 1,
  best_rank INTEGER NOT NULL DEFAULT 20,
  prev_days_shown REAL NOT NULL DEFAULT 0,
  prev_last_day INTEGER,
  prev_best_rank INTEGER NOT NULL DEFAULT 20,
  PRIMARY KEY(profile, row, id)
) WITHOUT ROWID;
CREATE INDEX recommendation_history_day ON recommendation_history(last_day);

CREATE TABLE recommendation_rows (
  profile TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  row TEXT NOT NULL,
  started_day INTEGER NOT NULL,
  last_rotated_day INTEGER,
  last_publish_day INTEGER NOT NULL,
  prev_last_rotated_day INTEGER,
  prev_last_publish_day INTEGER,
  PRIMARY KEY(profile, row)
) WITHOUT ROWID;
CREATE INDEX recommendation_rows_day ON recommendation_rows(last_publish_day);
