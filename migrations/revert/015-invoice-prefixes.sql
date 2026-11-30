-- Revert 015-invoice-prefixes
BEGIN;
ALTER TABLE app.invoice_templates DROP COLUMN IF EXISTS invoice_prefix, DROP COLUMN IF EXISTS credit_prefix;
COMMIT;
