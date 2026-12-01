-- Federal's key ceremony and admin audit trail (DESIGN 7, 8.2). Trustee public keys are public
-- data; nothing here is secret or PII. Both tables are append-only.
CREATE TABLE election_trustee_keys (
  election_id text NOT NULL REFERENCES election_state (election_id),
  trustee_id text NOT NULL CHECK (trustee_id ~ '^[a-z][a-z0-9-]{0,31}$'),
  public_key text NOT NULL CHECK (public_key ~ '^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$'),
  trustee_key jsonb NOT NULL -- TrusteePublicKey { trusteeId, publicKey, pok } as uploaded
    CHECK (trustee_key->>'trusteeId' = trustee_id AND trustee_key->>'publicKey' = public_key),
  uploaded_at timestamptz NOT NULL,
  PRIMARY KEY (election_id, trustee_id),
  UNIQUE (election_id, public_key)
);
CREATE TRIGGER election_trustee_keys_append_only
  BEFORE UPDATE OR DELETE ON election_trustee_keys
  FOR EACH ROW EXECUTE FUNCTION vs_reject_modification();
CREATE TRIGGER election_trustee_keys_no_truncate
  BEFORE TRUNCATE ON election_trustee_keys
  FOR EACH STATEMENT EXECUTE FUNCTION vs_reject_modification();
GRANT SELECT, INSERT ON election_trustee_keys TO vote_app;

-- Every successful admin action with the acting admin's principal id (like application_events for
-- registrars, THREAT_MODEL R-1): an attributable trail of who created, opened or closed what.
CREATE TABLE election_admin_actions (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  election_id text NOT NULL REFERENCES election_state (election_id),
  action text NOT NULL CHECK (action IN (
    'create', 'start_ceremony', 'trustee_key', 'finalize', 'open', 'close')),
  principal_id uuid NOT NULL REFERENCES principals (id),
  detail jsonb NOT NULL,
  created_at timestamptz NOT NULL
);
CREATE INDEX election_admin_actions_by_election ON election_admin_actions (election_id, id);
CREATE TRIGGER election_admin_actions_append_only
  BEFORE UPDATE OR DELETE ON election_admin_actions
  FOR EACH ROW EXECUTE FUNCTION vs_reject_modification();
CREATE TRIGGER election_admin_actions_no_truncate
  BEFORE TRUNCATE ON election_admin_actions
  FOR EACH STATEMENT EXECUTE FUNCTION vs_reject_modification();
GRANT SELECT, INSERT ON election_admin_actions TO vote_app;
