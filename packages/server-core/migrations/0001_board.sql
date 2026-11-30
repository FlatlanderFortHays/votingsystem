-- Board hash chain (DESIGN 13.2) and append-only guards (DESIGN 13.1).
GRANT USAGE ON SCHEMA public TO vote_app;

CREATE FUNCTION vs_reject_modification() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'vs: % on % is not allowed (append-only table)', TG_OP, TG_TABLE_NAME
    USING ERRCODE = 'VS001';
END;
$$;

CREATE TABLE board_head (
  id smallint PRIMARY KEY CHECK (id = 1),
  seq bigint NOT NULL CHECK (seq >= 0),
  entry_hash bytea NOT NULL CHECK (octet_length(entry_hash) = 32)
);
INSERT INTO board_head (id, seq, entry_hash) VALUES (1, 0, decode(repeat('00', 32), 'hex'));

CREATE TABLE board_entries (
  seq bigint PRIMARY KEY CHECK (seq >= 1),
  prev_hash bytea NOT NULL CHECK (octet_length(prev_hash) = 32),
  entry_type text NOT NULL CHECK (entry_type IN (
    'manifest', 'state_change', 'roster_entry', 'credential_enroll', 'credential_revoke',
    'ballot_cast', 'ballot_spoiled', 'alert', 'decryption_share', 'result')),
  body jsonb NOT NULL,
  entry_hash bytea NOT NULL UNIQUE CHECK (octet_length(entry_hash) = 32),
  sig bytea NOT NULL CHECK (octet_length(sig) = 64),
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Defence in depth: the database itself refuses an entry that does not extend the chain
-- (gaps, forks, wrong prev_hash), even if the application's row lock were bypassed.
CREATE FUNCTION vs_board_check_link() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  expected bytea;
BEGIN
  IF NEW.seq = 1 THEN
    expected := decode(repeat('00', 32), 'hex');
  ELSE
    SELECT entry_hash INTO expected FROM board_entries WHERE seq = NEW.seq - 1;
  END IF;
  IF expected IS NULL OR NEW.prev_hash <> expected THEN
    RAISE EXCEPTION 'vs: board entry % does not extend the chain', NEW.seq
      USING ERRCODE = 'VS002';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER board_entries_link
  BEFORE INSERT ON board_entries
  FOR EACH ROW EXECUTE FUNCTION vs_board_check_link();
CREATE TRIGGER board_entries_append_only
  BEFORE UPDATE OR DELETE ON board_entries
  FOR EACH ROW EXECUTE FUNCTION vs_reject_modification();
CREATE TRIGGER board_entries_no_truncate
  BEFORE TRUNCATE ON board_entries
  FOR EACH STATEMENT EXECUTE FUNCTION vs_reject_modification();

GRANT SELECT, UPDATE ON board_head TO vote_app;
GRANT SELECT, INSERT ON board_entries TO vote_app;
