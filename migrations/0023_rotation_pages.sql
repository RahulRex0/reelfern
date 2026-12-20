-- Film history records every exposure during a UTC day. These snapshots
-- keep just the IDs on each day's final first page, including shorter rows.
ALTER TABLE recommendation_rows ADD COLUMN latest_page TEXT;
ALTER TABLE recommendation_rows ADD COLUMN prev_page TEXT;
