-- Simulated DMV and the authoritative state registry (DESIGN 4, 5). dmv_records is seeded by the
-- owner role after migrations; the app role may only read it.
CREATE TABLE dmv_records (
  licence_number text PRIMARY KEY CHECK (licence_number ~ '^[A-Z]{2}[0-9]{8}$'),
  county_id text NOT NULL CHECK (county_id ~ '^[a-z][a-z0-9-]{0,31}$'),
  given_name text NOT NULL,
  family_name text NOT NULL,
  date_of_birth date NOT NULL,
  address_line1 text NOT NULL,
  city text NOT NULL,
  postal_code text NOT NULL CHECK (postal_code ~ '^[0-9]{5}$'),
  ssn4 text NOT NULL CHECK (ssn4 ~ '^[0-9]{4}$'),
  seeded_at timestamptz NOT NULL DEFAULT now()
);
GRANT SELECT ON dmv_records TO vote_app;

CREATE TABLE registrations (
  statewide_id text PRIMARY KEY
    CHECK (statewide_id ~ '^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){3}$'),
  county_id text NOT NULL,
  application_id uuid NOT NULL,
  given_name text NOT NULL,
  family_name text NOT NULL,
  date_of_birth date NOT NULL,
  address_line1 text NOT NULL,
  city text NOT NULL,
  postal_code text NOT NULL,
  licence_number text NOT NULL UNIQUE,
  ssn4 text NOT NULL,
  name_key text NOT NULL,
  fp bytea NOT NULL CHECK (octet_length(fp) = 32),
  status text NOT NULL CHECK (status IN ('pending_federal', 'registered', 'pending_review')),
  review_reason text CHECK (review_reason IN ('same_name_and_dob', 'cross_state_match')),
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  UNIQUE (county_id, application_id),
  CHECK ((status = 'pending_review') = (review_reason IS NOT NULL))
);
CREATE INDEX registrations_by_name_dob ON registrations (name_key, date_of_birth);
CREATE INDEX registrations_pending_federal ON registrations (created_at)
  WHERE status = 'pending_federal';
GRANT SELECT, INSERT ON registrations TO vote_app;
GRANT UPDATE (status, review_reason, updated_at) ON registrations TO vote_app;

-- Every status a registration takes, in order; counties pull it by cursor. Inserted only while
-- holding pg_advisory_xact_lock(7316802022), so ids become visible in id order.
CREATE TABLE registry_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  county_id text NOT NULL,
  application_id uuid NOT NULL,
  statewide_id text NOT NULL REFERENCES registrations (statewide_id),
  status text NOT NULL CHECK (status IN ('pending_federal', 'registered', 'pending_review')),
  review_reason text CHECK (review_reason IN ('same_name_and_dob', 'cross_state_match')),
  created_at timestamptz NOT NULL,
  CHECK ((status = 'pending_review') = (review_reason IS NOT NULL))
);
CREATE INDEX registry_events_by_county ON registry_events (county_id, id);
CREATE TRIGGER registry_events_append_only
  BEFORE UPDATE OR DELETE ON registry_events
  FOR EACH ROW EXECUTE FUNCTION vs_reject_modification();
CREATE TRIGGER registry_events_no_truncate
  BEFORE TRUNCATE ON registry_events
  FOR EACH STATEMENT EXECUTE FUNCTION vs_reject_modification();
GRANT SELECT, INSERT ON registry_events TO vote_app;

-- Cursor into federal's fingerprint_flags.
CREATE TABLE sync_cursors (
  peer_tier_id text PRIMARY KEY,
  cursor bigint NOT NULL DEFAULT 0 CHECK (cursor >= 0),
  updated_at timestamptz NOT NULL DEFAULT now()
);
GRANT SELECT, INSERT, UPDATE ON sync_cursors TO vote_app;
