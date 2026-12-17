-- No historic success can be inferred from the presence of a linked session.
ALTER TABLE history_accounts ADD COLUMN nuvio_save_state TEXT
  CHECK (nuvio_save_state IN ('pending','saved','failed','rejected'));
ALTER TABLE history_accounts ADD COLUMN nuvio_saved_at INTEGER;
ALTER TABLE history_accounts ADD COLUMN nuvio_rotation TEXT;
ALTER TABLE history_accounts ADD COLUMN nuvio_pending_sealed TEXT;
CREATE UNIQUE INDEX nuvio_rotation_id ON history_accounts(nuvio_rotation) WHERE nuvio_rotation IS NOT NULL;

-- These two existing pauses explicitly establish that the provider refused renewal.
UPDATE history_accounts SET nuvio_save_state='rejected'
WHERE source='nuvio' AND (error LIKE '%[nuvio:refresh:refresh_token_not_found]'
                      OR error LIKE '%[nuvio:refresh:refresh_token_already_used]');
