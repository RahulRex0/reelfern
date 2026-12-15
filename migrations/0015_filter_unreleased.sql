-- Expire recent cached movies lacking TMDB release_dates verification, scratch unverified
-- recent/unreleased picks (such as premiere-only or theatrical-only titles) from active
-- shelves and rotation history, and queue affected profiles for refresh.
UPDATE movies
SET expires = 0
WHERE data IS NOT NULL
  AND json_extract(data, '$.release') > date('now', '-45 days')
  AND json_type(data, '$.homeRelease') IS NULL;

UPDATE profiles
SET next_due = 0
WHERE active IS NOT NULL
  AND EXISTS (
    SELECT 1
    FROM shelves s, json_each(s.picks) j
    WHERE s.profile = profiles.id
      AND s.version = profiles.active
      AND substr(s.row, 1, 1) <> '_'
      AND json_extract(j.value, '$.release') > date('now', '-45 days')
  );

DELETE FROM recommendation_history
WHERE id IN (
  SELECT id FROM movies
  WHERE data IS NOT NULL
    AND json_extract(data, '$.release') > date('now', '-45 days')
    AND (
      json_extract(data, '$.homeRelease') IS NULL
      OR json_extract(data, '$.homeRelease') = ''
      OR json_extract(data, '$.homeRelease') > date('now')
    )
);

UPDATE shelves
SET picks = coalesce(
  (
    SELECT json_group_array(json(j.value))
    FROM json_each(shelves.picks) j
    WHERE json_extract(j.value, '$.release') <= date('now', '-45 days')
  ),
  '[]'
)
WHERE substr(row, 1, 1) <> '_'
  AND EXISTS (
    SELECT 1
    FROM json_each(shelves.picks) j
    WHERE json_extract(j.value, '$.release') > date('now', '-45 days')
  );
