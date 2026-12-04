-- Phase 5a (DESIGN 5, 7): federal's signed "Start next year" records, at every tier. The demo's
-- year is the larger of the calendar year (America/Chicago) and the newest record a tier verified.
ALTER TABLE board_entries DROP CONSTRAINT board_entries_entry_type_check;
ALTER TABLE board_entries ADD CONSTRAINT board_entries_entry_type_check CHECK (entry_type IN (
  'manifest', 'state_change', 'roster_entry', 'credential_enroll', 'credential_revoke',
  'ballot_cast', 'ballot_spoiled', 'alert', 'decryption_share', 'result', 'alias_links_deleted',
  'demo_year'));

CREATE TABLE demo_year_records (
  year integer PRIMARY KEY CHECK (year BETWEEN 2000 AND 2100),
  record jsonb NOT NULL, -- the DemoYearRecord exactly as federal signed it
  record_hash bytea NOT NULL UNIQUE CHECK (octet_length(record_hash) = 32),
  signature bytea NOT NULL CHECK (octet_length(signature) = 64),
  board_seq bigint NOT NULL UNIQUE REFERENCES board_entries (seq),
  applied_at timestamptz NOT NULL,
  CHECK (record->>'format' = 'vs-demo-year/v1' AND record->>'year' = year::text)
);

-- Forward only: a new record must be for a later year than every stored one.
CREATE FUNCTION vs_demo_year_forward_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM demo_year_records WHERE year >= NEW.year) THEN
    RAISE EXCEPTION 'vs: demo year % is not after the newest stored year', NEW.year
      USING ERRCODE = 'VS006';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER demo_year_records_forward_only BEFORE INSERT ON demo_year_records
  FOR EACH ROW EXECUTE FUNCTION vs_demo_year_forward_only();
CREATE TRIGGER demo_year_records_append_only BEFORE UPDATE OR DELETE ON demo_year_records
  FOR EACH ROW EXECUTE FUNCTION vs_reject_modification();
CREATE TRIGGER demo_year_records_no_truncate BEFORE TRUNCATE ON demo_year_records
  FOR EACH STATEMENT EXECUTE FUNCTION vs_reject_modification();
GRANT SELECT, INSERT ON demo_year_records TO vote_app;
