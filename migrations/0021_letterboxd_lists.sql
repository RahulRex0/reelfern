-- Only lists explicitly selected for private TV rows are stored. Remember
-- the order of matched movie IDs, never the ZIP, notes or review text.
CREATE TABLE letterboxd_lists (
  profile TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  watchlist INTEGER NOT NULL CHECK (watchlist IN (0, 1)),
  ids TEXT NOT NULL CHECK (json_valid(ids) AND json_array_length(ids) BETWEEN 1 AND 4000),
  created INTEGER NOT NULL,
  PRIMARY KEY (profile, id)
) WITHOUT ROWID;
