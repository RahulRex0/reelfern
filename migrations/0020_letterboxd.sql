-- Keep the export independent of manual marks and connected services. For a
-- watched.csv record the date of viewing is unknown unless diary.csv supplies it.
ALTER TABLE items ADD COLUMN letterboxd INTEGER NOT NULL DEFAULT 0 CHECK(letterboxd IN (0,1));
ALTER TABLE items ADD COLUMN letterboxd_score INTEGER CHECK(letterboxd_score BETWEEN 1 AND 10);
ALTER TABLE items ADD COLUMN letterboxd_date TEXT;
ALTER TABLE items ADD COLUMN letterboxd_at INTEGER;
CREATE INDEX letterboxd_recent ON items(profile,letterboxd_at DESC,id) WHERE letterboxd_at IS NOT NULL;

DROP VIEW library;
CREATE VIEW library AS
 SELECT i.profile,i.id,(i.watched OR i.letterboxd) watched,i.hidden,
 CASE WHEN i.manual IS NOT NULL THEN 'manual' ELSE coalesce(c.source,m.source,t.source,
      CASE WHEN i.letterboxd_score IS NOT NULL THEN 'letterboxd' END) END source,
 coalesce(i.manual,c.score,m.score,t.score,i.letterboxd_score) score,
 CASE WHEN i.manual IS NOT NULL THEN i.manual_date ELSE coalesce(c.date,m.date,t.date,i.letterboxd_date) END date,
 CASE WHEN i.manual IS NOT NULL THEN 'movie' ELSE coalesce(c.kind,m.kind,t.kind,'movie') END kind,
 i.letterboxd
 FROM items i
 LEFT JOIN ratings c ON i.profile=c.profile AND i.id=c.id AND c.source='csv'
 LEFT JOIN ratings m ON i.profile=m.profile AND i.id=m.id AND m.source='imdb'
 LEFT JOIN ratings t ON i.profile=t.profile AND i.id=t.id AND t.source='trakt';

DROP TRIGGER history_remove_item;
CREATE TRIGGER history_remove_item AFTER DELETE ON history_watches WHEN OLD.id IS NOT NULL BEGIN
  DELETE FROM items WHERE profile=OLD.profile AND id=OLD.id
    AND manual IS NULL AND watched=0 AND hidden=0 AND letterboxd=0
    AND NOT EXISTS(SELECT 1 FROM ratings WHERE profile=OLD.profile AND id=OLD.id)
    AND NOT EXISTS(SELECT 1 FROM contributions WHERE profile=OLD.profile AND id=OLD.id)
    AND NOT EXISTS(SELECT 1 FROM history_watches WHERE profile=OLD.profile AND id=OLD.id);
END;
