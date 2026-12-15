-- UTC days since the Unix epoch. Earlier registrations have no reliable date.
-- No analytics table, lookup index, tracking ID or per-request rows.
ALTER TABLE profiles ADD COLUMN registered_day INTEGER;
ALTER TABLE profiles ADD COLUMN first_row_day INTEGER;
ALTER TABLE profiles ADD COLUMN last_row_day INTEGER;
-- Bit 0 is last_row_day. Higher bits describe the previous 29 days.
ALTER TABLE profiles ADD COLUMN row_days INTEGER NOT NULL DEFAULT 0;
