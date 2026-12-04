-- Phase 5a. (1) Fingerprints are per year (DESIGN 5 step 5): the year is in the HMAC input and in
-- the matching key, so one person's registrations of different years never match. Existing rows are
-- 2026's. (2) Each election's name and team names (DESIGN 7), chosen at create. (3) Who started
-- each demo year (like election_admin_actions).
ALTER TABLE fingerprints ADD COLUMN registration_year integer NOT NULL DEFAULT 2026
  CHECK (registration_year BETWEEN 2000 AND 2100);
ALTER TABLE fingerprints ALTER COLUMN registration_year DROP DEFAULT;
DROP INDEX fingerprints_by_fp;
CREATE INDEX fingerprints_by_year_fp ON fingerprints (registration_year, fp);

CREATE TABLE election_ballot_labels (
  election_id text PRIMARY KEY REFERENCES election_state (election_id),
  title text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 80 AND title = btrim(title)),
  option_labels jsonb NOT NULL CHECK (jsonb_typeof(option_labels) = 'array'),
  created_at timestamptz NOT NULL
);
CREATE TRIGGER election_ballot_labels_append_only
  BEFORE UPDATE OR DELETE ON election_ballot_labels
  FOR EACH ROW EXECUTE FUNCTION vs_reject_modification();
CREATE TRIGGER election_ballot_labels_no_truncate
  BEFORE TRUNCATE ON election_ballot_labels
  FOR EACH STATEMENT EXECUTE FUNCTION vs_reject_modification();
GRANT SELECT, INSERT ON election_ballot_labels TO vote_app;

CREATE TABLE demo_year_actions (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  year integer NOT NULL UNIQUE REFERENCES demo_year_records (year),
  principal_id uuid NOT NULL REFERENCES principals (id),
  created_at timestamptz NOT NULL
);
CREATE TRIGGER demo_year_actions_append_only BEFORE UPDATE OR DELETE ON demo_year_actions
  FOR EACH ROW EXECUTE FUNCTION vs_reject_modification();
CREATE TRIGGER demo_year_actions_no_truncate BEFORE TRUNCATE ON demo_year_actions
  FOR EACH STATEMENT EXECUTE FUNCTION vs_reject_modification();
GRANT SELECT, INSERT ON demo_year_actions TO vote_app;
