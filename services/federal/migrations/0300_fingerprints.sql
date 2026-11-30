-- Cross-state duplicate detection (DESIGN 5 step 5). Federal holds no PII: fp is an HMAC under
-- K_states, a key only the states hold, so federal cannot brute-force identities from it.
CREATE TABLE fingerprints (
  state_id text NOT NULL CHECK (state_id ~ '^[a-z][a-z0-9-]{0,31}$'),
  statewide_id text NOT NULL
    CHECK (statewide_id ~ '^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){3}$'),
  fp bytea NOT NULL CHECK (octet_length(fp) = 32),
  status text NOT NULL DEFAULT 'clear' CHECK (status IN ('clear', 'duplicate')),
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (state_id, statewide_id)
);
CREATE INDEX fingerprints_by_fp ON fingerprints (fp);
GRANT SELECT, INSERT ON fingerprints TO vote_app;
GRANT UPDATE (status, updated_at) ON fingerprints TO vote_app;

-- One flag per registration found to share its fp; states pull theirs by cursor. Inserted only
-- while holding pg_advisory_xact_lock(7316802023), so ids become visible in id order.
CREATE TABLE fingerprint_flags (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  state_id text NOT NULL,
  statewide_id text NOT NULL,
  matched_state_id text NOT NULL,
  created_at timestamptz NOT NULL,
  UNIQUE (state_id, statewide_id),
  FOREIGN KEY (state_id, statewide_id) REFERENCES fingerprints (state_id, statewide_id)
);
CREATE INDEX fingerprint_flags_by_state ON fingerprint_flags (state_id, id);
CREATE TRIGGER fingerprint_flags_append_only
  BEFORE UPDATE OR DELETE ON fingerprint_flags
  FOR EACH ROW EXECUTE FUNCTION vs_reject_modification();
CREATE TRIGGER fingerprint_flags_no_truncate
  BEFORE TRUNCATE ON fingerprint_flags
  FOR EACH STATEMENT EXECUTE FUNCTION vs_reject_modification();
GRANT SELECT, INSERT ON fingerprint_flags TO vote_app;

-- The states' K_states key-check value, HMAC-SHA256(K_states, lp("vs/fp-keycheck/v1")), pinned by
-- the first fingerprint any state sends. A PRF output on a fixed public input: it reveals nothing
-- about K_states or any fp. A state whose value differs uses another K_states, so its fps could
-- never match the others' and cross-state duplicates (THREAT_MODEL S10) would silently go
-- undetected; federal refuses its fingerprints instead (409 states_key_mismatch).
CREATE TABLE states_key_check (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  key_check bytea NOT NULL CHECK (octet_length(key_check) = 32),
  pinned_by_state_id text NOT NULL,
  created_at timestamptz NOT NULL
);
GRANT SELECT, INSERT ON states_key_check TO vote_app;
