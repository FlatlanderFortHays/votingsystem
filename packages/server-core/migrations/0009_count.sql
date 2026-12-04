-- Phase 5b (DESIGN 8.6, 12): the count at every tier. count_basis holds federal's signed count
-- basis as federal signed it (federal) or as this tier verified it (states, counties);
-- decryption_shares the trustees' shares this tier verified; results this tier's per-county results.
-- All three are append-only; each row's statement is also on this tier's board.
ALTER TABLE board_entries DROP CONSTRAINT board_entries_entry_type_check;
ALTER TABLE board_entries ADD CONSTRAINT board_entries_entry_type_check CHECK (entry_type IN (
  'manifest', 'state_change', 'roster_entry', 'credential_enroll', 'credential_revoke',
  'ballot_cast', 'ballot_spoiled', 'alert', 'decryption_share', 'result', 'alias_links_deleted',
  'demo_year', 'count_basis'));

CREATE TABLE count_basis (
  election_id text PRIMARY KEY REFERENCES election_state (election_id),
  basis jsonb NOT NULL, -- the CountBasis exactly as federal signed it
  basis_hash bytea NOT NULL UNIQUE CHECK (octet_length(basis_hash) = 32),
  signature bytea NOT NULL CHECK (octet_length(signature) = 64),
  checks jsonb NOT NULL CHECK (jsonb_typeof(checks) = 'array'), -- this tier's re-check (federal: [])
  board_seq bigint NOT NULL UNIQUE REFERENCES board_entries (seq),
  stored_at timestamptz NOT NULL,
  CHECK (basis->>'format' = 'vs-count-basis/v1' AND basis->>'electionId' = election_id)
);
CREATE TRIGGER count_basis_append_only BEFORE UPDATE OR DELETE ON count_basis
  FOR EACH ROW EXECUTE FUNCTION vs_reject_modification();
CREATE TRIGGER count_basis_no_truncate BEFORE TRUNCATE ON count_basis
  FOR EACH STATEMENT EXECUTE FUNCTION vs_reject_modification();
GRANT SELECT, INSERT ON count_basis TO vote_app;

CREATE TABLE decryption_shares (
  election_id text NOT NULL REFERENCES count_basis (election_id),
  trustee_id text NOT NULL CHECK (trustee_id ~ '^[a-z][a-z0-9-]{0,31}$'),
  county_id text NOT NULL CHECK (county_id ~ '^[a-z][a-z0-9-]{0,31}$'),
  contest_id text NOT NULL CHECK (contest_id ~ '^[a-z0-9][a-z0-9-]{0,47}$'),
  option_id text NOT NULL CHECK (option_id ~ '^[a-z0-9][a-z0-9-]{0,47}$'),
  share bytea NOT NULL CHECK (octet_length(share) = 32), -- D_i = s_i·A
  proof jsonb NOT NULL CHECK (jsonb_typeof(proof) = 'object'), -- { a, b, z }
  board_seq bigint NOT NULL REFERENCES board_entries (seq), -- this tier's entry for the trustee
  stored_at timestamptz NOT NULL,
  PRIMARY KEY (election_id, trustee_id, county_id, contest_id, option_id)
);
CREATE TRIGGER decryption_shares_append_only BEFORE UPDATE OR DELETE ON decryption_shares
  FOR EACH ROW EXECUTE FUNCTION vs_reject_modification();
CREATE TRIGGER decryption_shares_no_truncate BEFORE TRUNCATE ON decryption_shares
  FOR EACH STATEMENT EXECUTE FUNCTION vs_reject_modification();
GRANT SELECT, INSERT ON decryption_shares TO vote_app;

CREATE TABLE results (
  election_id text NOT NULL REFERENCES count_basis (election_id),
  county_id text NOT NULL CHECK (county_id ~ '^[a-z][a-z0-9-]{0,31}$'),
  status text NOT NULL CHECK (status IN ('counted', 'disputed', 'withheld')),
  body jsonb NOT NULL, -- the result board entry's body
  board_seq bigint NOT NULL UNIQUE REFERENCES board_entries (seq),
  stored_at timestamptz NOT NULL,
  PRIMARY KEY (election_id, county_id),
  CHECK (body->>'electionId' = election_id AND body->>'countyId' = county_id
    AND body->>'status' = status AND body->>'format' = 'vs-result/v1')
);
CREATE TRIGGER results_append_only BEFORE UPDATE OR DELETE ON results
  FOR EACH ROW EXECUTE FUNCTION vs_reject_modification();
CREATE TRIGGER results_no_truncate BEFORE TRUNCATE ON results
  FOR EACH STATEMENT EXECUTE FUNCTION vs_reject_modification();
GRANT SELECT, INSERT ON results TO vote_app;
