-- Nuvio and Stremio are independent, opt-in sources. Only authenticated settings can link it.
-- page > 0 means a snapshot is in progress. Keep the cursor captured BEFORE page 1.
CREATE TABLE history_accounts (
  profile TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  source TEXT NOT NULL CHECK(source IN ('nuvio','stremio')),
  name TEXT NOT NULL,
  sealed TEXT NOT NULL,
  cursor INTEGER,
  page INTEGER NOT NULL DEFAULT 1,
  previous_page TEXT,
  meta_index TEXT CHECK(meta_index IS NULL OR json_valid(meta_index)),
  last_sync INTEGER,
  next_sync INTEGER NOT NULL DEFAULT 0,
  retry_at INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  claim TEXT,
  lease_until INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(profile,source)
) WITHOUT ROWID;

-- Keep the source identity so an unwatch removes only the corresponding record.
-- A TMDB-only entry may acquire a verified IMDb ID later.
CREATE TABLE history_watches (
  profile TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  source TEXT NOT NULL DEFAULT 'nuvio' CHECK(source IN ('nuvio','stremio')),
  content_id TEXT NOT NULL,
  id TEXT,
  watched_at INTEGER NOT NULL,
  tmdb INTEGER,
  PRIMARY KEY(profile,source,content_id)
) WITHOUT ROWID;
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
    AND manual IS NULL AND watched=0 AND hidden=0
    AND NOT EXISTS(SELECT 1 FROM ratings WHERE profile=OLD.profile AND id=OLD.id)
    AND NOT EXISTS(SELECT 1 FROM contributions WHERE profile=OLD.profile AND id=OLD.id)
    AND NOT EXISTS(SELECT 1 FROM history_watches WHERE profile=OLD.profile AND id=OLD.id);
END;

-- Only retain IDs awaiting the next bounded Stremio library read.
CREATE TABLE stremio_pages (
  profile TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'stremio' CHECK(source='stremio'),
  idx INTEGER NOT NULL,
  ids TEXT NOT NULL CHECK(json_valid(ids)),
  PRIMARY KEY(profile,idx),
  FOREIGN KEY(profile,source) REFERENCES history_accounts(profile,source) ON DELETE CASCADE
) WITHOUT ROWID;
