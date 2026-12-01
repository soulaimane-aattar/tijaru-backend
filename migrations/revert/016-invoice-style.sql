-- Revert 016-invoice-style
BEGIN;
UPDATE app.invoice_templates SET preset = 'classic' WHERE preset NOT IN ('classic', 'modern', 'minimal');
ALTER TABLE app.invoice_templates DROP CONSTRAINT invoice_templates_preset_check;
ALTER TABLE app.invoice_templates ADD CONSTRAINT invoice_templates_preset_check CHECK (preset IN ('classic', 'modern', 'minimal'));
ALTER TABLE app.invoice_templates DROP COLUMN IF EXISTS style;
COMMIT;
