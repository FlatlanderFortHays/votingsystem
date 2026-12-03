-- The alias -> voter link (DESIGN 10.1): the ONLY table that holds a voter id and an alias
-- together, and the only table where the app role may DELETE. Deletable only once CLOSED.
CREATE TABLE alias_links (
  election_id text NOT NULL REFERENCES election_state (election_id),
  alias text NOT NULL CHECK (alias ~ '^[A-Za-z0-9_-]{21}[AQgw]$'),
  principal_id uuid NOT NULL REFERENCES principals (id),
  PRIMARY KEY (election_id, alias),
  UNIQUE (election_id, principal_id)
); -- deliberately no timestamp column

CREATE FUNCTION vs_alias_links_insert_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM election_state
                  WHERE election_id = NEW.election_id AND state = 'OPEN') THEN
    RAISE EXCEPTION 'vs: aliases are issued only while the election is OPEN' USING ERRCODE = 'VS005';
  END IF;
  RETURN NEW;
END;
$$;
CREATE FUNCTION vs_alias_links_delete_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM election_state WHERE election_id = OLD.election_id
                    AND state IN ('CLOSED', 'TALLYING', 'CERTIFIED'))
     OR NOT EXISTS (SELECT 1 FROM election_records WHERE election_id = OLD.election_id
                    AND to_state = 'CLOSED') THEN
    RAISE EXCEPTION 'vs: alias links can be deleted only once the election is CLOSED'
      USING ERRCODE = 'VS004';
  END IF;
  RETURN OLD;
END;
$$;
CREATE TRIGGER alias_links_insert_guard BEFORE INSERT ON alias_links
  FOR EACH ROW EXECUTE FUNCTION vs_alias_links_insert_guard();
CREATE TRIGGER alias_links_delete_guard BEFORE DELETE ON alias_links
  FOR EACH ROW EXECUTE FUNCTION vs_alias_links_delete_guard();
CREATE TRIGGER alias_links_no_update BEFORE UPDATE ON alias_links
  FOR EACH ROW EXECUTE FUNCTION vs_reject_modification();
CREATE TRIGGER alias_links_no_truncate BEFORE TRUNCATE ON alias_links
  FOR EACH STATEMENT EXECUTE FUNCTION vs_reject_modification();
GRANT SELECT, INSERT, DELETE ON alias_links TO vote_app;

-- Which of the county's roster entries its state and federal have acknowledged (the voting-key
-- call and the retry loop). No alias, no voter id: the board entry holds the content.
CREATE TABLE roster_pushes (
  county_board_seq bigint PRIMARY KEY REFERENCES board_entries (seq),
  election_id text NOT NULL REFERENCES election_state (election_id),
  created_at timestamptz NOT NULL,
  state_acked_at timestamptz,
  federal_acked_at timestamptz
);
CREATE INDEX roster_pushes_pending ON roster_pushes (county_board_seq)
  WHERE state_acked_at IS NULL OR federal_acked_at IS NULL;
CREATE FUNCTION vs_roster_pushes_ack_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.county_board_seq IS DISTINCT FROM OLD.county_board_seq
     OR NEW.election_id IS DISTINCT FROM OLD.election_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR (OLD.state_acked_at IS NOT NULL AND NEW.state_acked_at IS DISTINCT FROM OLD.state_acked_at)
     OR (OLD.federal_acked_at IS NOT NULL AND NEW.federal_acked_at IS DISTINCT FROM OLD.federal_acked_at) THEN
    RAISE EXCEPTION 'vs: a roster push is acknowledged once per receiver' USING ERRCODE = 'VS001';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER roster_pushes_ack_only BEFORE UPDATE ON roster_pushes
  FOR EACH ROW EXECUTE FUNCTION vs_roster_pushes_ack_only();
CREATE TRIGGER roster_pushes_no_delete BEFORE DELETE ON roster_pushes
  FOR EACH ROW EXECUTE FUNCTION vs_reject_modification();
CREATE TRIGGER roster_pushes_no_truncate BEFORE TRUNCATE ON roster_pushes
  FOR EACH STATEMENT EXECUTE FUNCTION vs_reject_modification();
GRANT SELECT, INSERT ON roster_pushes TO vote_app;
GRANT UPDATE (state_acked_at, federal_acked_at) ON roster_pushes TO vote_app;
