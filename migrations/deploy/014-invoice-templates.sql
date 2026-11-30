-- Deploy 014-invoice-templates: per-business invoice PDF template (preset, colours, footer, signature).
-- No row = defaults. Additive.
BEGIN;
CREATE TABLE app.invoice_templates (
    business_id    text PRIMARY KEY REFERENCES app.businesses(id) ON DELETE CASCADE,
    preset         text NOT NULL DEFAULT 'classic' CHECK (preset IN ('classic', 'modern', 'minimal')),
    colors         jsonb NOT NULL DEFAULT '{}',
    font           text NOT NULL DEFAULT 'helvetica' CHECK (font IN ('helvetica', 'times')),
    language       text NOT NULL DEFAULT 'fr' CHECK (language IN ('fr', 'en', 'ar')),
    footer_text    text,
    bank_name      text,
    rib            text,
    show           jsonb NOT NULL DEFAULT '{}',
    signature_path text,
    "updatedAt"    timestamp(3) without time zone NOT NULL DEFAULT CURRENT_TIMESTAMP
);
SELECT app.enable_tenant_rls('app.invoice_templates'::regclass);
CREATE TRIGGER set_updated_at BEFORE UPDATE ON app.invoice_templates
    FOR EACH ROW EXECUTE FUNCTION app.set_updated_at();
GRANT SELECT, INSERT, UPDATE, DELETE ON app.invoice_templates TO tijaru_app;
COMMIT;
