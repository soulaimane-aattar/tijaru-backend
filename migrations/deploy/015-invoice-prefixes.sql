-- Deploy 015-invoice-prefixes: per-business number prefixes for invoices and credit notes (template settings).
BEGIN;
ALTER TABLE app.invoice_templates
    ADD COLUMN invoice_prefix text NOT NULL DEFAULT 'FA' CHECK (invoice_prefix ~ '^[A-Z0-9]{1,8}$'),
    ADD COLUMN credit_prefix  text NOT NULL DEFAULT 'AV' CHECK (credit_prefix  ~ '^[A-Z0-9]{1,8}$');
COMMIT;
