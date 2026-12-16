-- Keep only the screen used for the current in-app rating. Older scores stay unattributed.
ALTER TABLE items ADD COLUMN manual_origin TEXT
  CHECK (manual_origin IN ('popular', 'rows', 'manual', 'library'));
