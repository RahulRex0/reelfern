-- First recorded opening-page outcome and a set of distinct outcomes per profile.
-- Preserve an unknown state for older gaps. Never infer attempts from a manifest.
ALTER TABLE profiles ADD COLUMN catalog_tracked INTEGER NOT NULL DEFAULT 0;
ALTER TABLE profiles ADD COLUMN catalog_first TEXT;
-- 1 preparing, 2 empty, 4 failed, 8 served. Pagination does not add flags.
ALTER TABLE profiles ADD COLUMN catalog_flags INTEGER NOT NULL DEFAULT 0;

-- Only the current TV link and verification round. Times are Unix milliseconds.
-- No request log, link value, device identifiers or movie data.
ALTER TABLE profiles ADD COLUMN install_started_at INTEGER;
ALTER TABLE profiles ADD COLUMN install_manifest_at INTEGER;
ALTER TABLE profiles ADD COLUMN install_attempt_at INTEGER;
ALTER TABLE profiles ADD COLUMN install_outcome TEXT;
ALTER TABLE profiles ADD COLUMN install_row_at INTEGER;
