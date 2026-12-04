-- Phase 5a: the state registry is per year (DESIGN 5). Existing registrations are 2026's. A licence
-- number is unique per year, not forever; a renewal gets a new statewide id every year.
ALTER TABLE registrations ADD COLUMN registration_year integer NOT NULL DEFAULT 2026
  CHECK (registration_year BETWEEN 2000 AND 2100);
ALTER TABLE registrations ALTER COLUMN registration_year DROP DEFAULT;
ALTER TABLE registrations DROP CONSTRAINT registrations_licence_number_key;
ALTER TABLE registrations ADD CONSTRAINT registrations_licence_year_key
  UNIQUE (licence_number, registration_year);
DROP INDEX registrations_by_name_dob;
CREATE INDEX registrations_by_name_dob ON registrations (registration_year, name_key, date_of_birth);
