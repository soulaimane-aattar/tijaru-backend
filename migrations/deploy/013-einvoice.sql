-- Deploy 013-einvoice: invoice sealing (issue), counters, credit notes, e-invoice documents,
-- customer fiscal fields. Additive only: old code keeps working (new columns nullable/defaulted).
BEGIN;

-- ── invoices: sealing + credit notes ───────────────────────────────────────
ALTER TABLE app.invoices
    ADD COLUMN IF NOT EXISTS issued_at       timestamptz,
    ADD COLUMN IF NOT EXISTS seal_hash       text,
    ADD COLUMN IF NOT EXISTS prev_hash       text,
    ADD COLUMN IF NOT EXISTS currency        char(3) NOT NULL DEFAULT 'MAD',
    ADD COLUMN IF NOT EXISTS kind            text    NOT NULL DEFAULT 'invoice',
    ADD COLUMN IF NOT EXISTS credit_of_id    text,
    ADD COLUMN IF NOT EXISTS credit_reason   text,
    ADD COLUMN IF NOT EXISTS seller_snapshot jsonb,
    ADD COLUMN IF NOT EXISTS buyer_snapshot  jsonb;

ALTER TABLE app.invoices
    ADD CONSTRAINT invoices_kind_check CHECK (kind IN ('invoice', 'credit_note')),
    ADD CONSTRAINT invoices_credit_ref_check CHECK ((kind = 'credit_note') = (credit_of_id IS NOT NULL)),
    -- NO ACTION (not RESTRICT): tenant deletion cascades original + credit note in one statement.
    ADD CONSTRAINT invoices_credit_of_id_fkey FOREIGN KEY (credit_of_id) REFERENCES app.invoices(id);
CREATE INDEX IF NOT EXISTS invoices_credit_of_id_idx ON app.invoices(credit_of_id) WHERE credit_of_id IS NOT NULL;

-- ── customers: fiscal fields needed by e-invoices ─────────────────────────
ALTER TABLE app.customers
    ADD COLUMN IF NOT EXISTS if_num  text,
    ADD COLUMN IF NOT EXISTS address text,
    ADD COLUMN IF NOT EXISTS email   text,
    ADD COLUMN IF NOT EXISTS country char(2) NOT NULL DEFAULT 'MA';

-- ── gapless counters + hash chain head, one row per (business, year, kind) ──
CREATE TABLE app.invoice_counters (
    business_id text    NOT NULL REFERENCES app.businesses(id) ON DELETE CASCADE,
    year        integer NOT NULL,
    kind        text    NOT NULL CHECK (kind IN ('invoice', 'credit_note')),
    last_seq    integer NOT NULL,
    last_hash   text,
    PRIMARY KEY (business_id, year, kind)
);
SELECT app.enable_tenant_rls('app.invoice_counters'::regclass);

-- ── generated e-invoice files (bytes live in storage, row holds path + hash) ─
CREATE TABLE app.einvoice_documents (
    id           text PRIMARY KEY,
    business_id  text NOT NULL REFERENCES app.businesses(id) ON DELETE CASCADE,
    invoice_id   text NOT NULL REFERENCES app.invoices(id) ON DELETE CASCADE,
    format       text NOT NULL CHECK (format IN ('ubl', 'cii', 'facturx')),
    storage_path text NOT NULL,
    sha256       text NOT NULL,
    status       text NOT NULL DEFAULT 'generated'
                 CHECK (status IN ('generated', 'submitted', 'accepted', 'rejected', 'error')),
    platform_ref text,
    error        text,
    "createdAt"  timestamp(3) without time zone NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt"  timestamp(3) without time zone NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (invoice_id, format)
);
CREATE INDEX einvoice_documents_business_id_idx ON app.einvoice_documents(business_id);
SELECT app.enable_tenant_rls('app.einvoice_documents'::regclass);
CREATE TRIGGER set_updated_at BEFORE UPDATE ON app.einvoice_documents
    FOR EACH ROW EXECUTE FUNCTION app.set_updated_at();

GRANT SELECT, INSERT, UPDATE, DELETE ON app.invoice_counters, app.einvoice_documents TO tijaru_app;

-- ── immutability: an issued invoice only accepts status / paid changes ─────
-- pg_trigger_depth() > 1 = fired by an FK cascade (tenant deletion), which must stay possible.
CREATE OR REPLACE FUNCTION app.invoices_guard_issued() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF OLD.issued_at IS NULL THEN
        RETURN CASE TG_OP WHEN 'DELETE' THEN OLD ELSE NEW END;
    END IF;
    IF TG_OP = 'DELETE' THEN
        IF pg_trigger_depth() > 1 THEN RETURN OLD; END IF;
        RAISE EXCEPTION 'issued invoice % cannot be deleted', OLD.number USING ERRCODE = 'check_violation';
    END IF;
    IF (to_jsonb(NEW) - ARRAY['status', 'paid', 'updatedAt'])
       IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['status', 'paid', 'updatedAt']) THEN
        RAISE EXCEPTION 'issued invoice % is immutable', OLD.number USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
END;
$$;
CREATE TRIGGER guard_issued BEFORE UPDATE OR DELETE ON app.invoices
    FOR EACH ROW EXECUTE FUNCTION app.invoices_guard_issued();

CREATE OR REPLACE FUNCTION app.invoice_lines_guard_issued() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    v_invoice_id text := CASE TG_OP WHEN 'DELETE' THEN OLD.invoice_id ELSE NEW.invoice_id END;
    v_issued timestamptz;
BEGIN
    SELECT issued_at INTO v_issued FROM app.invoices WHERE id = v_invoice_id;
    IF v_issued IS NOT NULL AND NOT (TG_OP = 'DELETE' AND pg_trigger_depth() > 1) THEN
        RAISE EXCEPTION 'lines of an issued invoice are immutable' USING ERRCODE = 'check_violation';
    END IF;
    RETURN CASE TG_OP WHEN 'DELETE' THEN OLD ELSE NEW END;
END;
$$;
CREATE TRIGGER guard_issued BEFORE INSERT OR UPDATE OR DELETE ON app.invoice_lines
    FOR EACH ROW EXECUTE FUNCTION app.invoice_lines_guard_issued();

COMMIT;
