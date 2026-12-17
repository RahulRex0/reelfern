-- Server times in Unix milliseconds. No per-request logs or historical
-- guesses. Keep the first observation of each action across link changes.
ALTER TABLE profiles ADD COLUMN registered_at INTEGER;
ALTER TABLE profiles ADD COLUMN journey_open_at INTEGER;
ALTER TABLE profiles ADD COLUMN journey_copy_at INTEGER;
ALTER TABLE profiles ADD COLUMN journey_stremio_at INTEGER;
ALTER TABLE profiles ADD COLUMN journey_nuvio_at INTEGER;
ALTER TABLE profiles ADD COLUMN journey_manifest_at INTEGER;
ALTER TABLE profiles ADD COLUMN journey_row_at INTEGER;
-- First departure from Install while the TV link was being prepared.
ALTER TABLE profiles ADD COLUMN journey_left_at INTEGER;
-- UTC day like last_row_day. Bit 30 of row_days now retains one extra day
-- so up to 30 completed dates are available even when today has activity.
ALTER TABLE profiles ADD COLUMN reactivated_day INTEGER;
-- Explicit check of the current TV link only. Signed Unix milliseconds:
-- positive means found, negative means absent, null means unverified.
ALTER TABLE profiles ADD COLUMN verified_stremio INTEGER;
ALTER TABLE profiles ADD COLUMN verified_nuvio INTEGER;
