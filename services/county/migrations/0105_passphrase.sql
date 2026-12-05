-- The enrollment passphrase (DESIGN 5, 6). The application's passphrase key: set at INSERT only (no
-- UPDATE grant), one per application. Codes issued for it point to the same row
-- (enrollment_codes.passphrase_key_id, common 0010).
ALTER TABLE applications ADD COLUMN passphrase_key_id uuid UNIQUE REFERENCES passphrase_keys (id);

-- A code cancelled after 5 wrong passphrases is recorded on the application that owns the key, by
-- the county itself (no registrar involved, no secret in the row).
ALTER TABLE application_events DROP CONSTRAINT application_events_action_check;
ALTER TABLE application_events ADD CONSTRAINT application_events_action_check CHECK (action IN (
  'status_change', 'enrollment_code_issued', 'passkey_recovery', 'enrollment_code_cancelled'));
ALTER TABLE application_events DROP CONSTRAINT application_events_actor_check;
ALTER TABLE application_events ADD CONSTRAINT application_events_actor_check
  CHECK (actor IN ('applicant', 'registrar', 'state', 'county'));
ALTER TABLE application_events DROP CONSTRAINT application_events_check1;
ALTER TABLE application_events ADD CONSTRAINT application_events_action_actor CHECK (
  action = 'status_change'
  OR (action IN ('enrollment_code_issued', 'passkey_recovery')
      AND actor = 'registrar' AND reason IS NULL)
  -- IS NOT DISTINCT FROM: a NULL reason must fail the CHECK, not make it NULL (which passes).
  OR (action = 'enrollment_code_cancelled' AND actor = 'county' AND registrar_id IS NULL
      AND reason IS NOT DISTINCT FROM 'passphrase_failures'));
