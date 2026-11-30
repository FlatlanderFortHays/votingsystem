-- Accepted cast requests (DESIGN 10.3 step 7, 11.3). Phase 3 writes them; in Phase 1 only tests do.
-- `request` keeps the accepted cast request as a JSON value (jsonb normalises whitespace and key
-- order; the passkey signature covers tc, which is recomputed from JCS, so this is lossless).
CREATE TABLE ballots (
  election_id text NOT NULL,
  county_id text NOT NULL,
  alias text NOT NULL CHECK (alias ~ '^[A-Za-z0-9_-]{21}[AQgw]$'),
  seq integer NOT NULL CHECK (seq BETWEEN 1 AND 1000000), -- SeqSchema (DESIGN 10.2)
  tc bytea NOT NULL UNIQUE CHECK (octet_length(tc) = 32),
  request jsonb NOT NULL,
  board_seq bigint NOT NULL UNIQUE REFERENCES board_entries (seq),
  received_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (election_id, alias, seq)
);
CREATE INDEX ballots_by_county ON ballots (election_id, county_id);

CREATE TRIGGER ballots_append_only
  BEFORE UPDATE OR DELETE ON ballots
  FOR EACH ROW EXECUTE FUNCTION vs_reject_modification();
CREATE TRIGGER ballots_no_truncate
  BEFORE TRUNCATE ON ballots
  FOR EACH STATEMENT EXECUTE FUNCTION vs_reject_modification();

GRANT SELECT, INSERT ON ballots TO vote_app;
