-- Election lifecycle (DESIGN 7) at every tier. Federal writes the lifecycle records it signs and
-- the manifest it finalizes; states and counties write the federal records and manifest they
-- verified and applied (the election follow loop). Both tables are append-only: a lifecycle step
-- or a published manifest is never rewritten. election_state stays the mutable "current state".
CREATE TABLE election_records (
  election_id text NOT NULL REFERENCES election_state (election_id)
    CHECK (election_id ~ '^[a-z0-9][a-z0-9-]{0,63}$'),
  seq integer NOT NULL,
  from_state text,
  to_state text NOT NULL,
  record jsonb NOT NULL, -- the ElectionRecord exactly as federal signed it
  record_hash bytea NOT NULL UNIQUE CHECK (octet_length(record_hash) = 32),
  signature bytea NOT NULL CHECK (octet_length(signature) = 64),
  board_seq bigint NOT NULL UNIQUE REFERENCES board_entries (seq),
  applied_at timestamptz NOT NULL,
  PRIMARY KEY (election_id, seq),
  -- The lifecycle is linear: record n moves the election into the n-th state.
  CHECK (
    (seq = 1 AND from_state IS NULL AND to_state = 'DRAFT')
    OR (seq = 2 AND from_state = 'DRAFT' AND to_state = 'KEY_CEREMONY')
    OR (seq = 3 AND from_state = 'KEY_CEREMONY' AND to_state = 'OPEN')
    OR (seq = 4 AND from_state = 'OPEN' AND to_state = 'CLOSED')
    OR (seq = 5 AND from_state = 'CLOSED' AND to_state = 'TALLYING')
    OR (seq = 6 AND from_state = 'TALLYING' AND to_state = 'CERTIFIED')
  ),
  CHECK (
    record->>'electionId' = election_id
    AND record->>'seq' = seq::text
    AND record->>'to' = to_state
    AND (record->>'from') IS NOT DISTINCT FROM from_state
  )
);

-- Defence in depth, like the board link trigger: record n needs record n - 1.
CREATE FUNCTION vs_election_record_check_link() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.seq > 1 AND NOT EXISTS (
    SELECT 1 FROM election_records WHERE election_id = NEW.election_id AND seq = NEW.seq - 1
  ) THEN
    RAISE EXCEPTION 'vs: election record %/% does not extend the lifecycle', NEW.election_id, NEW.seq
      USING ERRCODE = 'VS003';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER election_records_link
  BEFORE INSERT ON election_records
  FOR EACH ROW EXECUTE FUNCTION vs_election_record_check_link();
CREATE TRIGGER election_records_append_only
  BEFORE UPDATE OR DELETE ON election_records
  FOR EACH ROW EXECUTE FUNCTION vs_reject_modification();
CREATE TRIGGER election_records_no_truncate
  BEFORE TRUNCATE ON election_records
  FOR EACH STATEMENT EXECUTE FUNCTION vs_reject_modification();
GRANT SELECT, INSERT ON election_records TO vote_app;

-- At most one manifest per election, ever (a different one later is an equivocation to refuse).
CREATE TABLE election_manifests (
  election_id text PRIMARY KEY REFERENCES election_state (election_id)
    CHECK (election_id ~ '^[a-z0-9][a-z0-9-]{0,63}$'),
  signed_manifest jsonb NOT NULL -- SignedManifest { manifest, signature }
    CHECK (signed_manifest->'manifest'->>'electionId' = election_id),
  manifest_hash bytea NOT NULL UNIQUE CHECK (octet_length(manifest_hash) = 32),
  board_seq bigint NOT NULL UNIQUE REFERENCES board_entries (seq),
  stored_at timestamptz NOT NULL
);
CREATE TRIGGER election_manifests_append_only
  BEFORE UPDATE OR DELETE ON election_manifests
  FOR EACH ROW EXECUTE FUNCTION vs_reject_modification();
CREATE TRIGGER election_manifests_no_truncate
  BEFORE TRUNCATE ON election_manifests
  FOR EACH STATEMENT EXECUTE FUNCTION vs_reject_modification();
GRANT SELECT, INSERT ON election_manifests TO vote_app;
