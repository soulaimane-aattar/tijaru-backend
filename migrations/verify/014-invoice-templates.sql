-- Verify 014-invoice-templates
SELECT business_id, preset, colors, font, language, footer_text, bank_name, rib, show, signature_path FROM app.invoice_templates WHERE FALSE;
