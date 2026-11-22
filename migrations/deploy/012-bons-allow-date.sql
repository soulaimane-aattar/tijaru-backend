-- Deploy 012-bons-allow-date
-- Per-business switch: when true, users may set/edit the date of a bon
-- (back-dating old bons). Default off = bons are always dated "now".
BEGIN;
ALTER TABLE app.businesses ADD COLUMN IF NOT EXISTS bons_allow_date boolean NOT NULL DEFAULT false;
COMMIT;
