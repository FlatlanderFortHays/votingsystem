-- The create request's choice of optional ballot options (DESIGN 7 step 1): which optional
-- options of the config's ballot template run in this election; finalize builds the manifest from
-- it. Public, no PII, append-only. An election created before 0303 has no row: none included.
CREATE TABLE election_ballot_options (
  election_id text PRIMARY KEY REFERENCES election_state (election_id),
  include_optional jsonb NOT NULL CHECK (jsonb_typeof(include_optional) = 'array'),
  created_at timestamptz NOT NULL
);
CREATE TRIGGER election_ballot_options_append_only
  BEFORE UPDATE OR DELETE ON election_ballot_options
  FOR EACH ROW EXECUTE FUNCTION vs_reject_modification();
CREATE TRIGGER election_ballot_options_no_truncate
  BEFORE TRUNCATE ON election_ballot_options
  FOR EACH STATEMENT EXECUTE FUNCTION vs_reject_modification();
GRANT SELECT, INSERT ON election_ballot_options TO vote_app;
