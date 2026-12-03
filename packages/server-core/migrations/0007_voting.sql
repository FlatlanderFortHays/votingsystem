-- Phase 4b voting (DESIGN 10, 13.1): the roster, spoiled tracking codes, the voting-key ceremony.
ALTER TABLE board_entries DROP CONSTRAINT board_entries_entry_type_check;
ALTER TABLE board_entries ADD CONSTRAINT board_entries_entry_type_check CHECK (entry_type IN (
  'manifest', 'state_change', 'roster_entry', 'credential_enroll', 'credential_revoke',
  'ballot_cast', 'ballot_spoiled', 'alert', 'decryption_share', 'result', 'alias_links_deleted'));

-- Voting-key public keys under their alias (DESIGN 10.1). Public data: no name, no voter id.
CREATE TABLE roster_keys (
  credential_id text PRIMARY KEY
    CHECK (credential_id ~ '^[A-Za-z0-9_-]+$' AND length(credential_id) BETWEEN 22 AND 1366),
  election_id text NOT NULL REFERENCES election_state (election_id),
  county_id text NOT NULL CHECK (county_id ~ '^[a-z][a-z0-9-]{0,31}$'),
  alias text NOT NULL CHECK (alias ~ '^[A-Za-z0-9_-]{21}[AQgw]$'),
  public_key bytea NOT NULL CHECK (octet_length(public_key) BETWEEN 1 AND 2048), -- COSE key
  algorithm integer NOT NULL CHECK (algorithm IN (-8, -7, -257)),
  county_board_seq bigint NOT NULL CHECK (county_board_seq >= 1), -- the county's roster_entry
  board_seq bigint NOT NULL REFERENCES board_entries (seq),        -- this tier's roster_entry
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
  added_at timestamptz NOT NULL,
  revoked_at timestamptz,
  revoked_county_board_seq bigint CHECK (revoked_county_board_seq >= 1),
  revoke_board_seq bigint REFERENCES board_entries (seq),
  CHECK ((status = 'active') = (revoked_at IS NULL)),
  CHECK ((status = 'active') = (revoked_county_board_seq IS NULL)),
  CHECK ((status = 'active') = (revoke_board_seq IS NULL))
);
CREATE INDEX roster_keys_by_alias ON roster_keys (election_id, county_id, alias);
CREATE UNIQUE INDEX roster_keys_one_active ON roster_keys (election_id, alias) WHERE status = 'active';

CREATE FUNCTION vs_roster_keys_revoke_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status <> 'active' OR NEW.status <> 'revoked'
     OR NEW.credential_id IS DISTINCT FROM OLD.credential_id
     OR NEW.election_id IS DISTINCT FROM OLD.election_id
     OR NEW.county_id IS DISTINCT FROM OLD.county_id
     OR NEW.alias IS DISTINCT FROM OLD.alias
     OR NEW.public_key IS DISTINCT FROM OLD.public_key
     OR NEW.algorithm IS DISTINCT FROM OLD.algorithm
     OR NEW.county_board_seq IS DISTINCT FROM OLD.county_board_seq
     OR NEW.board_seq IS DISTINCT FROM OLD.board_seq
     OR NEW.added_at IS DISTINCT FROM OLD.added_at THEN
    RAISE EXCEPTION 'vs: a roster key can only be revoked, once' USING ERRCODE = 'VS001';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER roster_keys_revoke_only BEFORE UPDATE ON roster_keys
  FOR EACH ROW EXECUTE FUNCTION vs_roster_keys_revoke_only();
CREATE TRIGGER roster_keys_no_delete BEFORE DELETE ON roster_keys
  FOR EACH ROW EXECUTE FUNCTION vs_reject_modification();
CREATE TRIGGER roster_keys_no_truncate BEFORE TRUNCATE ON roster_keys
  FOR EACH STATEMENT EXECUTE FUNCTION vs_reject_modification();
GRANT SELECT, INSERT ON roster_keys TO vote_app;
GRANT UPDATE (status, revoked_at, revoked_county_board_seq, revoke_board_seq) ON roster_keys TO vote_app;

-- Audited (spoiled) tracking codes: a spoiled tc can never be cast (DESIGN 8.5).
CREATE TABLE spoiled_ballots (
  tc bytea PRIMARY KEY CHECK (octet_length(tc) = 32),
  election_id text NOT NULL REFERENCES election_state (election_id),
  county_id text NOT NULL CHECK (county_id ~ '^[a-z][a-z0-9-]{0,31}$'),
  board_seq bigint NOT NULL UNIQUE REFERENCES board_entries (seq),
  spoiled_at timestamptz NOT NULL
);
CREATE TRIGGER spoiled_ballots_append_only BEFORE UPDATE OR DELETE ON spoiled_ballots
  FOR EACH ROW EXECUTE FUNCTION vs_reject_modification();
CREATE TRIGGER spoiled_ballots_no_truncate BEFORE TRUNCATE ON spoiled_ballots
  FOR EACH STATEMENT EXECUTE FUNCTION vs_reject_modification();
GRANT SELECT, INSERT ON spoiled_ballots TO vote_app;

-- The voting-key ceremony (county only in practice): bound to a session and an election, never
-- to an alias (no table but alias_links may hold a voter id and an alias together).
ALTER TABLE webauthn_challenges ADD COLUMN election_id text
  CHECK (election_id ~ '^[a-z0-9][a-z0-9-]{0,63}$');
ALTER TABLE webauthn_challenges DROP CONSTRAINT webauthn_challenges_flow_check;
ALTER TABLE webauthn_challenges ADD CONSTRAINT webauthn_challenges_flow_check
  CHECK (flow IN ('register', 'login', 'voting_key'));
ALTER TABLE webauthn_challenges DROP CONSTRAINT webauthn_challenges_check1;
ALTER TABLE webauthn_challenges ADD CONSTRAINT webauthn_challenges_check1
  CHECK (flow <> 'login' OR (principal_id IS NULL AND enrollment_code_id IS NULL AND session_id IS NULL));
ALTER TABLE webauthn_challenges ADD CONSTRAINT webauthn_challenges_voting_key_check
  CHECK ((flow = 'voting_key') = (election_id IS NOT NULL)
    AND (flow <> 'voting_key' OR (session_id IS NOT NULL AND enrollment_code_id IS NULL)));
