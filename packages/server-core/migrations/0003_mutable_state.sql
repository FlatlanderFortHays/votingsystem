-- Mutable state: sealed running totals (DESIGN 11.1), counters, alerts, election state, tier binding.
CREATE TABLE totals (
  election_id text NOT NULL,
  county_id text NOT NULL,
  contest_id text NOT NULL,
  option_id text NOT NULL,
  alpha bytea NOT NULL CHECK (octet_length(alpha) = 32),
  beta bytea NOT NULL CHECK (octet_length(beta) = 32),
  ballot_count integer NOT NULL DEFAULT 0 CHECK (ballot_count >= 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (election_id, county_id, contest_id, option_id)
);
GRANT SELECT, INSERT, UPDATE ON totals TO vote_app;

CREATE TABLE counters (
  election_id text NOT NULL,
  county_id text NOT NULL,
  ballot_count integer NOT NULL DEFAULT 0 CHECK (ballot_count >= 0),
  submission_count integer NOT NULL DEFAULT 0 CHECK (submission_count >= 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (election_id, county_id)
);
GRANT SELECT, INSERT, UPDATE ON counters TO vote_app;

CREATE TABLE alerts (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  dedup_key text NOT NULL UNIQUE CHECK (dedup_key ~ '^[0-9a-f]{64}$'),
  kind text NOT NULL,
  election_id text NOT NULL,
  county_id text NOT NULL,
  peer_tier_id text,
  body jsonb NOT NULL,
  board_seq bigint NOT NULL UNIQUE REFERENCES board_entries (seq),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'acknowledged', 'resolved')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX alerts_by_county ON alerts (election_id, county_id);
GRANT SELECT, INSERT ON alerts TO vote_app;
GRANT UPDATE (status, updated_at) ON alerts TO vote_app;

CREATE TABLE election_state (
  election_id text PRIMARY KEY,
  state text NOT NULL CHECK (state IN (
    'DRAFT', 'KEY_CEREMONY', 'OPEN', 'CLOSED', 'TALLYING', 'CERTIFIED')),
  manifest jsonb,
  updated_at timestamptz NOT NULL DEFAULT now()
);
GRANT SELECT, INSERT, UPDATE ON election_state TO vote_app;

CREATE TABLE tier_info (
  id smallint PRIMARY KEY CHECK (id = 1),
  tier_id text NOT NULL,
  tier_kind text NOT NULL CHECK (tier_kind IN ('county', 'state', 'federal')),
  bound_at timestamptz NOT NULL DEFAULT now()
);
GRANT SELECT, INSERT ON tier_info TO vote_app;
