-- Phase 4b review (THREAT_MODEL S24, R-24): when the county applies CLOSED, the same transaction
-- that deletes the alias links also sets the exact voter-side activity times (session creation,
-- last-seen, expiry and revocation, the sign-in passkey's last use) to the close time, so they
-- cannot be matched against the roster's and the ballots' times to re-link voters to aliases.
-- Every voter session ends at close. The app role may therefore set a session's created_at and
-- expires_at (expires_at = created_at + the session lifetime would give the creation time away).
GRANT UPDATE (created_at, expires_at) ON sessions TO vote_app;
