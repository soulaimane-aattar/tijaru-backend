-- Deploy 016-invoice-style: fine-grained PDF style (spacing, borders, alignment, footer size) + 5 named presets.
-- Additive: new column defaults to '{}' (= legacy rendering); preset CHECK widened.
BEGIN;
ALTER TABLE app.invoice_templates ADD COLUMN style jsonb NOT NULL DEFAULT '{}';
ALTER TABLE app.invoice_templates DROP CONSTRAINT invoice_templates_preset_check;
ALTER TABLE app.invoice_templates ADD CONSTRAINT invoice_templates_preset_check CHECK (preset IN (
    'classic', 'modern', 'minimal',
    'corporate_classic', 'modern_minimalist', 'elegant_professional', 'business_formal', 'eco_friendly'));
COMMIT;
