-- Verify 013-einvoice
SELECT issued_at, seal_hash, prev_hash, currency, kind, credit_of_id, credit_reason, seller_snapshot, buyer_snapshot
  FROM app.invoices WHERE FALSE;
SELECT if_num, address, email, country FROM app.customers WHERE FALSE;
SELECT business_id, year, kind, last_seq, last_hash FROM app.invoice_counters WHERE FALSE;
SELECT id, business_id, invoice_id, format, storage_path, sha256, status, platform_ref, error FROM app.einvoice_documents WHERE FALSE;
