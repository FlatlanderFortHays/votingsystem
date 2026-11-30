-- Passkey principals, credentials, enrollment codes, sessions and WebAuthn challenges (DESIGN 6).
-- Phase 2 uses them at county tiers (voters and registrars); they exist at every tier so Phase 3
-- election admins can reuse them. Codes and session tokens are stored only as tagged hashes.
CREATE TABLE principals (
  id uuid PRIMARY KEY,
  role text NOT NULL CHECK (role IN ('voter', 'registrar')),
  county_id text NOT NULL CHECK (county_id ~ '^[a-z][a-z0-9-]{0,31}$'),
  user_handle bytea NOT NULL UNIQUE CHECK (octet_length(user_handle) = 32),
  label text NOT NULL CHECK (label ~ '^[a-z0-9-]{1,64}$'),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  created_at timestamptz NOT NULL DEFAULT now()
);
GRANT SELECT, INSERT ON principals TO vote_app;
GRANT UPDATE (status) ON principals TO vote_app;

CREATE TABLE passkeys (
  -- base64url, 22..1366 chars (PostgreSQL regex bounds stop at 255, so the length is separate).
  credential_id text PRIMARY KEY
    CHECK (credential_id ~ '^[A-Za-z0-9_-]+$' AND length(credential_id) BETWEEN 22 AND 1366),
  principal_id uuid NOT NULL REFERENCES principals (id),
  public_key bytea NOT NULL CHECK (octet_length(public_key) BETWEEN 1 AND 2048), -- COSE key
  algorithm integer NOT NULL, -- COSE alg id
  sign_count bigint NOT NULL DEFAULT 0 CHECK (sign_count >= 0), -- stored, not enforced
  transports text[] NOT NULL DEFAULT '{}',
  device_type text NOT NULL CHECK (device_type IN ('singleDevice', 'multiDevice')),
  backed_up boolean NOT NULL,
  aaguid text NOT NULL,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
  created_at timestamptz NOT NULL,
  last_used_at timestamptz,
  revoked_at timestamptz,
  revoke_reason text CHECK (revoke_reason IN ('recovery', 'admin')),
  enroll_board_seq bigint NOT NULL UNIQUE REFERENCES board_entries (seq),
  revoke_board_seq bigint REFERENCES board_entries (seq),
  CHECK ((status = 'active') = (revoked_at IS NULL)),
  CHECK ((status = 'active') = (revoke_reason IS NULL)),
  CHECK ((status = 'active') = (revoke_board_seq IS NULL))
);
CREATE INDEX passkeys_by_principal ON passkeys (principal_id);
GRANT SELECT, INSERT ON passkeys TO vote_app;
GRANT UPDATE (sign_count, last_used_at, status, revoked_at, revoke_reason, revoke_board_seq)
  ON passkeys TO vote_app;

CREATE TABLE enrollment_codes (
  id uuid PRIMARY KEY,
  principal_id uuid NOT NULL REFERENCES principals (id),
  code_hash bytea NOT NULL UNIQUE CHECK (octet_length(code_hash) = 32),
  purpose text NOT NULL CHECK (purpose IN ('initial', 'recovery', 'registrar_bootstrap')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  superseded_at timestamptz
);
CREATE INDEX enrollment_codes_by_principal ON enrollment_codes (principal_id);
GRANT SELECT, INSERT ON enrollment_codes TO vote_app;
GRANT UPDATE (attempts, used_at, superseded_at) ON enrollment_codes TO vote_app;

CREATE TABLE sessions (
  token_hash bytea PRIMARY KEY CHECK (octet_length(token_hash) = 32),
  id uuid NOT NULL UNIQUE,
  principal_id uuid NOT NULL REFERENCES principals (id),
  role text NOT NULL CHECK (role IN ('voter', 'registrar')),
  county_id text NOT NULL,
  created_at timestamptz NOT NULL,
  last_seen_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz
);
CREATE INDEX sessions_by_principal ON sessions (principal_id);
GRANT SELECT, INSERT ON sessions TO vote_app;
GRANT UPDATE (last_seen_at, revoked_at) ON sessions TO vote_app;

-- Server-side WebAuthn challenges: single use, short-lived, bound to a flow and to what started it.
CREATE TABLE webauthn_challenges (
  id uuid PRIMARY KEY,
  flow text NOT NULL CHECK (flow IN ('register', 'login')),
  challenge bytea NOT NULL UNIQUE CHECK (octet_length(challenge) = 32),
  principal_id uuid REFERENCES principals (id),
  enrollment_code_id uuid REFERENCES enrollment_codes (id),
  session_id uuid REFERENCES sessions (id),
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  CHECK (flow = 'login' OR (principal_id IS NOT NULL
    AND (enrollment_code_id IS NULL) <> (session_id IS NULL))),
  CHECK (flow = 'register' OR (principal_id IS NULL AND enrollment_code_id IS NULL
    AND session_id IS NULL))
);
-- Expired challenges are deleted opportunistically (unauthenticated login options create rows).
GRANT SELECT, INSERT, DELETE ON webauthn_challenges TO vote_app;
GRANT UPDATE (used_at) ON webauthn_challenges TO vote_app;
