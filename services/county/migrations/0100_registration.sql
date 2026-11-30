-- Voter applications (DESIGN 5). PII stays at the county and its state; it never reaches the board
-- or federal. Status changes and the registrar's credential actions are recorded in the append-only
-- application_events audit trail.
CREATE TABLE applications (
  id uuid PRIMARY KEY,
  county_id text NOT NULL CHECK (county_id ~ '^[a-z][a-z0-9-]{0,31}$'),
  status text NOT NULL DEFAULT 'submitted' CHECK (status IN (
    'submitted', 'rejected', 'approved', 'pending_federal', 'registered', 'pending_review')),
  reason text,
  given_name text NOT NULL,
  family_name text NOT NULL,
  date_of_birth date NOT NULL,
  address_line1 text NOT NULL,
  city text NOT NULL,
  postal_code text NOT NULL CHECK (postal_code ~ '^[0-9]{5}$'),
  licence_number text NOT NULL CHECK (licence_number ~ '^[A-Z]{2}[0-9]{8}$'),
  ssn4 text NOT NULL CHECK (ssn4 ~ '^[0-9]{4}$'),
  status_token_hash bytea NOT NULL UNIQUE CHECK (octet_length(status_token_hash) = 32),
  submitted_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  decided_at timestamptz,
  decided_by uuid REFERENCES principals (id),
  statewide_id text CHECK (statewide_id ~ '^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){3}$'),
  principal_id uuid UNIQUE REFERENCES principals (id),
  -- `reason IS NOT NULL` is explicit: `NULL IN (...)` is NULL, which a CHECK would accept.
  CHECK (
    (status IN ('submitted', 'approved', 'pending_federal', 'registered') AND reason IS NULL)
    OR (status = 'rejected' AND reason IS NOT NULL AND reason IN ('identity_not_verified',
        'not_eligible', 'duplicate_application', 'other', 'dmv_no_match', 'already_registered'))
    OR (status = 'pending_review' AND reason IS NOT NULL
        AND reason IN ('same_name_and_dob', 'cross_state_match'))
  ),
  CHECK (statewide_id IS NOT NULL OR status IN ('submitted', 'rejected', 'approved')),
  CHECK (principal_id IS NULL OR status IN ('registered', 'pending_review')),
  CHECK ((decided_at IS NULL) = (status = 'submitted'))
);
CREATE INDEX applications_by_status ON applications (status, submitted_at);
GRANT SELECT, INSERT ON applications TO vote_app;
GRANT UPDATE (status, reason, updated_at, decided_at, decided_by, statewide_id, principal_id)
  ON applications TO vote_app;

-- action: 'status_change' (status is the new status), or a registrar action on the voter's
-- credentials (status is the application's unchanged status then), so every registrar power,
-- including passkey recovery, leaves an attributable row (THREAT_MODEL R-1).
CREATE TABLE application_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  application_id uuid NOT NULL REFERENCES applications (id),
  action text NOT NULL DEFAULT 'status_change' CHECK (action IN (
    'status_change', 'enrollment_code_issued', 'passkey_recovery')),
  status text NOT NULL CHECK (status IN (
    'submitted', 'rejected', 'approved', 'pending_federal', 'registered', 'pending_review')),
  reason text,
  actor text NOT NULL CHECK (actor IN ('applicant', 'registrar', 'state')),
  registrar_id uuid REFERENCES principals (id),
  created_at timestamptz NOT NULL,
  CHECK ((actor = 'registrar') = (registrar_id IS NOT NULL)),
  CHECK (action = 'status_change' OR (actor = 'registrar' AND reason IS NULL))
);
CREATE INDEX application_events_by_application ON application_events (application_id, id);
CREATE TRIGGER application_events_append_only
  BEFORE UPDATE OR DELETE ON application_events
  FOR EACH ROW EXECUTE FUNCTION vs_reject_modification();
CREATE TRIGGER application_events_no_truncate
  BEFORE TRUNCATE ON application_events
  FOR EACH STATEMENT EXECUTE FUNCTION vs_reject_modification();
GRANT SELECT, INSERT ON application_events TO vote_app;

-- Cursor into this county's state's registry_events.
CREATE TABLE sync_cursors (
  peer_tier_id text PRIMARY KEY,
  cursor bigint NOT NULL DEFAULT 0 CHECK (cursor >= 0),
  updated_at timestamptz NOT NULL DEFAULT now()
);
GRANT SELECT, INSERT, UPDATE ON sync_cursors TO vote_app;
