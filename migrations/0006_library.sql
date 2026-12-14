-- Keep manual watch dates separate from provider history and score dates.
-- Existing manual marks remain valid, with an unknown date.
ALTER TABLE items ADD COLUMN watched_at INTEGER;
