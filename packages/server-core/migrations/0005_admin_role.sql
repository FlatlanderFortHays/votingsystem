-- Phase 3: election admins sign in at federal (DESIGN 6, 14). The common auth tables accept every
-- role and purpose; each tier type narrows them in its own migrations (county 0101, federal 0302).
-- The CHECKs being replaced are the unnamed column CHECKs of 0004 (PostgreSQL names them
-- <table>_<column>_check).
ALTER TABLE principals DROP CONSTRAINT principals_role_check;
ALTER TABLE principals ADD CONSTRAINT principals_role_check
  CHECK (role IN ('voter', 'registrar', 'admin'));
ALTER TABLE sessions DROP CONSTRAINT sessions_role_check;
ALTER TABLE sessions ADD CONSTRAINT sessions_role_check
  CHECK (role IN ('voter', 'registrar', 'admin'));
ALTER TABLE enrollment_codes DROP CONSTRAINT enrollment_codes_purpose_check;
ALTER TABLE enrollment_codes ADD CONSTRAINT enrollment_codes_purpose_check
  CHECK (purpose IN ('initial', 'recovery', 'registrar_bootstrap', 'admin_bootstrap'));
