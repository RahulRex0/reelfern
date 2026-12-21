-- A ratings-only grant stays ratings-only until the profile opts in.
ALTER TABLE source_accounts ADD COLUMN trakt_history INTEGER NOT NULL DEFAULT 0 CHECK(trakt_history IN (0,1));
ALTER TABLE source_accounts ADD COLUMN pending_history INTEGER NOT NULL DEFAULT 0 CHECK(pending_history IN (0,1));
ALTER TABLE source_accounts ADD COLUMN ratings_synced_at INTEGER;
ALTER TABLE source_accounts ADD COLUMN ratings_total INTEGER;
ALTER TABLE source_accounts ADD COLUMN history_synced_at INTEGER;
ALTER TABLE source_accounts ADD COLUMN history_total INTEGER;
ALTER TABLE source_accounts ADD COLUMN history_error TEXT;
ALTER TABLE source_accounts ADD COLUMN test_after INTEGER NOT NULL DEFAULT 0;

-- Widen the source constraint without changing existing watches or library items.
CREATE TABLE history_watches_new (
  profile TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  source TEXT NOT NULL DEFAULT 'nuvio' CHECK(source IN ('nuvio','stremio','trakt')),
  content_id TEXT NOT NULL,
  id TEXT,
  watched_at INTEGER NOT NULL,
  tmdb INTEGER,
  PRIMARY KEY(profile,source,content_id)
) WITHOUT ROWID;
INSERT INTO history_watches_new(profile,source,content_id,id,watched_at,tmdb)
  SELECT profile,source,content_id,id,watched_at,tmdb FROM history_watches;
DROP TABLE history_watches;
ALTER TABLE history_watches_new RENAME TO history_watches;
CREATE INDEX history_by_movie ON history_watches(profile,id);
CREATE INDEX history_recent ON history_watches(profile,watched_at DESC,id);
CREATE INDEX history_by_tmdb ON history_watches(profile,tmdb) WHERE tmdb IS NOT NULL;

CREATE TRIGGER history_add_item AFTER INSERT ON history_watches WHEN NEW.id IS NOT NULL BEGIN
  INSERT OR IGNORE INTO items(profile,id) VALUES(NEW.profile,NEW.id);
END;
CREATE TRIGGER history_resolved AFTER UPDATE OF id ON history_watches
WHEN OLD.id IS NULL AND NEW.id IS NOT NULL BEGIN
  INSERT OR IGNORE INTO items(profile,id) VALUES(NEW.profile,NEW.id);
END;
CREATE TRIGGER history_remove_item AFTER DELETE ON history_watches WHEN OLD.id IS NOT NULL BEGIN
  DELETE FROM items WHERE profile=OLD.profile AND id=OLD.id
    AND manual IS NULL AND watched=0 AND hidden=0 AND letterboxd=0
    AND NOT EXISTS(SELECT 1 FROM ratings WHERE profile=OLD.profile AND id=OLD.id)
    AND NOT EXISTS(SELECT 1 FROM contributions WHERE profile=OLD.profile AND id=OLD.id)
    AND NOT EXISTS(SELECT 1 FROM history_watches WHERE profile=OLD.profile AND id=OLD.id);
END;
