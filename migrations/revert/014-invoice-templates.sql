-- Revert 014-invoice-templates
BEGIN;
DROP TABLE IF EXISTS app.invoice_templates;
COMMIT;
