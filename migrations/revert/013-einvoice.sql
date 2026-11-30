-- Revert 013-einvoice
BEGIN;
DROP TRIGGER IF EXISTS guard_issued ON app.invoice_lines;
DROP TRIGGER IF EXISTS guard_issued ON app.invoices;
DROP FUNCTION IF EXISTS app.invoice_lines_guard_issued();
DROP FUNCTION IF EXISTS app.invoices_guard_issued();
DROP TABLE IF EXISTS app.einvoice_documents;
DROP TABLE IF EXISTS app.invoice_counters;
ALTER TABLE app.customers DROP COLUMN IF EXISTS if_num, DROP COLUMN IF EXISTS address,
    DROP COLUMN IF EXISTS email, DROP COLUMN IF EXISTS country;
ALTER TABLE app.invoices DROP CONSTRAINT IF EXISTS invoices_credit_of_id_fkey,
    DROP CONSTRAINT IF EXISTS invoices_credit_ref_check, DROP CONSTRAINT IF EXISTS invoices_kind_check;
ALTER TABLE app.invoices DROP COLUMN IF EXISTS issued_at, DROP COLUMN IF EXISTS seal_hash,
    DROP COLUMN IF EXISTS prev_hash, DROP COLUMN IF EXISTS currency, DROP COLUMN IF EXISTS kind,
    DROP COLUMN IF EXISTS credit_of_id, DROP COLUMN IF EXISTS credit_reason,
    DROP COLUMN IF EXISTS seller_snapshot, DROP COLUMN IF EXISTS buyer_snapshot;
COMMIT;
