-- Phase 5a: registration is per year (DESIGN 5). Every application that already exists is a 2026
-- application (ADD COLUMN with a constant default fills existing rows; the default is then
-- dropped, so the app must always say which year).
ALTER TABLE applications ADD COLUMN registration_year integer NOT NULL DEFAULT 2026
  CHECK (registration_year BETWEEN 2000 AND 2100);
ALTER TABLE applications ALTER COLUMN registration_year DROP DEFAULT;
-- One voter account across years (renewal keeps the same principal and passkeys): at most one
-- application per account and year.
ALTER TABLE applications DROP CONSTRAINT applications_principal_id_key;
ALTER TABLE applications ADD CONSTRAINT applications_principal_year_key
  UNIQUE (principal_id, registration_year);
CREATE INDEX applications_by_licence ON applications (licence_number, registration_year);
-- A new rejection reason: the year passed before the application was decided.
ALTER TABLE applications DROP CONSTRAINT applications_check;
ALTER TABLE applications ADD CONSTRAINT applications_check CHECK (
  (status IN ('submitted', 'approved', 'pending_federal', 'registered') AND reason IS NULL)
  OR (status = 'rejected' AND reason IS NOT NULL AND reason IN ('identity_not_verified',
      'not_eligible', 'duplicate_application', 'other', 'dmv_no_match', 'already_registered',
      'registration_year_passed'))
  OR (status = 'pending_review' AND reason IS NOT NULL
      AND reason IN ('same_name_and_dob', 'cross_state_match'))
);
