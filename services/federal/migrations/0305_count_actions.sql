-- Phase 5b (DESIGN 7, 12): the count's admin actions in federal's audit trail. 'shares_refused'
-- records a refused share upload (a false decryption share, THREAT_MODEL S16): nothing else of it
-- is stored.
ALTER TABLE election_admin_actions DROP CONSTRAINT election_admin_actions_action_check;
ALTER TABLE election_admin_actions ADD CONSTRAINT election_admin_actions_action_check CHECK (action IN (
  'create', 'start_ceremony', 'trustee_key', 'finalize', 'open', 'close',
  'start_count', 'shares', 'shares_refused', 'certify'));
