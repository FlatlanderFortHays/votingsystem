-- Federal holds election admins only (DESIGN 6): voters and registrars can never exist here, and the
-- only enrollment codes are admin bootstrap codes.
ALTER TABLE principals ADD CONSTRAINT principals_federal_admin_only CHECK (role = 'admin');
ALTER TABLE sessions ADD CONSTRAINT sessions_federal_admin_only CHECK (role = 'admin');
ALTER TABLE enrollment_codes ADD CONSTRAINT enrollment_codes_federal_admin_only
  CHECK (purpose = 'admin_bootstrap');
