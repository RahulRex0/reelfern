-- Public metadata only. A single current vector per IMDb ID across profiles.
CREATE TABLE movie_embeddings (
  id TEXT PRIMARY KEY,
  model TEXT NOT NULL,
  signature TEXT NOT NULL,
  vector TEXT NOT NULL
) WITHOUT ROWID;
CREATE TABLE explanations (
  profile TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  evidence TEXT NOT NULL,
  reason TEXT NOT NULL,
  created INTEGER NOT NULL,
  PRIMARY KEY(profile,id,evidence)
) WITHOUT ROWID;
ALTER TABLE jobs ADD COLUMN taste TEXT;
ALTER TABLE profiles ADD COLUMN semantic INTEGER NOT NULL DEFAULT 0;
-- Consent to display a favorite title does not cover a recent watch.
UPDATE profiles SET preferences=json_set(preferences,'$.exposeFavorite',json('false'))
WHERE json_extract(preferences,'$.exposeFavorite')=1;
