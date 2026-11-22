-- Revert 012-bons-allow-date
BEGIN;
ALTER TABLE app.businesses DROP COLUMN IF EXISTS bons_allow_date;
COMMIT;
