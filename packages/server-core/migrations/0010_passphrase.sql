-- The enrollment passphrase (DESIGN 5, 6): the public half of a key derived in the voter's browser
-- from a passphrase, stored with the application; single-use proof challenges; and the code
-- columns for keyed hashes and wrong-passphrase counting. Runs at every tier; state and federal
-- get the tables unused, as with the other auth tables.
CREATE TABLE passphrase_keys (
  id uuid PRIMARY KEY,
  public_key bytea NOT NULL CHECK (octet_length(public_key) = 32), -- Ed25519
  salt bytea NOT NULL CHECK (octet_length(salt) = 16),
  kdf text NOT NULL CHECK (kdf = 'argon2id'),
  kdf_version integer NOT NULL CHECK (kdf_version = 19),
  memory_kib integer NOT NULL CHECK (memory_kib BETWEEN 19456 AND 65536),
  iterations integer NOT NULL CHECK (iterations BETWEEN 2 AND 8),
  parallelism integer NOT NULL CHECK (parallelism = 1),
  created_at timestamptz NOT NULL
);
CREATE TRIGGER passphrase_keys_append_only BEFORE UPDATE OR DELETE ON passphrase_keys
  FOR EACH ROW EXECUTE FUNCTION vs_reject_modification();
CREATE TRIGGER passphrase_keys_no_truncate BEFORE TRUNCATE ON passphrase_keys
  FOR EACH STATEMENT EXECUTE FUNCTION vs_reject_modification();
GRANT SELECT, INSERT ON passphrase_keys TO vote_app;

-- Version 1: SHA-256 with a tag (every row before this migration). Version 2: HMAC-SHA256 under a
-- key derived from the tier's signing key, which is not in the database. A row that does not say
-- is version 1; the app always writes 2.
ALTER TABLE enrollment_codes
  ADD COLUMN code_hash_version smallint NOT NULL DEFAULT 1 CHECK (code_hash_version IN (1, 2)),
  ADD COLUMN passphrase_key_id uuid REFERENCES passphrase_keys (id),
  ADD COLUMN proof_failures integer NOT NULL DEFAULT 0 CHECK (proof_failures BETWEEN 0 AND 5);
ALTER TABLE enrollment_codes ADD CONSTRAINT enrollment_codes_passphrase_voter_only
  CHECK (passphrase_key_id IS NULL OR purpose IN ('initial', 'recovery'));
ALTER TABLE enrollment_codes ADD CONSTRAINT enrollment_codes_passphrase_keyed
  CHECK (passphrase_key_id IS NULL OR code_hash_version = 2);
GRANT UPDATE (proof_failures) ON enrollment_codes TO vote_app;

-- Counters and stamps only move forward, for the app and the owner role alike: a compromised app
-- cannot reset a code's wrong-passphrase count or revive a used, superseded or cancelled code.
CREATE FUNCTION vs_enrollment_code_forward_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.attempts < OLD.attempts OR NEW.proof_failures < OLD.proof_failures
     OR (OLD.used_at IS NOT NULL AND NEW.used_at IS DISTINCT FROM OLD.used_at)
     OR (OLD.superseded_at IS NOT NULL AND NEW.superseded_at IS DISTINCT FROM OLD.superseded_at) THEN
    RAISE EXCEPTION 'vs: enrollment codes only move forward' USING ERRCODE = 'VS007';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER enrollment_codes_forward_only BEFORE UPDATE ON enrollment_codes
  FOR EACH ROW EXECUTE FUNCTION vs_enrollment_code_forward_only();

-- One-time challenges for the passphrase proof: stored as a tagged hash, bound to one code, 120 s
-- (at most 10 minutes), single use; expired rows are deleted opportunistically.
CREATE TABLE enrollment_proof_challenges (
  id uuid PRIMARY KEY,
  enrollment_code_id uuid NOT NULL REFERENCES enrollment_codes (id),
  challenge_hash bytea NOT NULL UNIQUE CHECK (octet_length(challenge_hash) = 32),
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  CHECK (expires_at > created_at AND expires_at <= created_at + interval '10 minutes')
);
CREATE INDEX enrollment_proof_challenges_by_code ON enrollment_proof_challenges (enrollment_code_id);
GRANT SELECT, INSERT, DELETE ON enrollment_proof_challenges TO vote_app;
GRANT UPDATE (used_at) ON enrollment_proof_challenges TO vote_app;
