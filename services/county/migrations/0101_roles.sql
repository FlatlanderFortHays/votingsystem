-- Counties hold voters and registrars only (DESIGN 6); election admins exist only at federal. This
-- keeps the guarantee 0004 gave before 0005 widened the common CHECKs.
ALTER TABLE principals ADD CONSTRAINT principals_county_roles
  CHECK (role IN ('voter', 'registrar'));
ALTER TABLE sessions ADD CONSTRAINT sessions_county_roles
  CHECK (role IN ('voter', 'registrar'));
ALTER TABLE enrollment_codes ADD CONSTRAINT enrollment_codes_county_purposes
  CHECK (purpose IN ('initial', 'recovery', 'registrar_bootstrap'));
