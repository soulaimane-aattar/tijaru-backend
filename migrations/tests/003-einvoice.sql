-- Test: migration 013 — invoice immutability once issued, credit-note constraints, tenant isolation of new tables

\unset ECHO
\set QUIET 1
SET client_min_messages TO warning;
CREATE EXTENSION IF NOT EXISTS pgtap;
RESET client_min_messages;

BEGIN;

SELECT plan(16);

SELECT set_config('test.biz_a', tests.create_business('Biz A', 'a@t.com'), false);
SELECT set_config('test.biz_b', tests.create_business('Biz B', 'b@t.com'), false);
SELECT set_config('test.user_a', tests.create_user(current_setting('test.biz_a'), 'ua@t.com', 'UA'), false);
SELECT set_config('test.cust_a', tests.create_customer(current_setting('test.biz_a'), 'Client A'), false);
SELECT set_config('test.prod_a', tests.create_product(current_setting('test.biz_a'), 'Prod A', 10.00), false);

INSERT INTO app.invoices (id, business_id, number, due_date, customer_id, issued_by_id, status, ht, tva, total, "updatedAt")
VALUES ('inv_draft', current_setting('test.biz_a'), 'BR-1', now(), current_setting('test.cust_a'), current_setting('test.user_a'), 'draft', 100, 20, 120, now()),
       ('inv_issued', current_setting('test.biz_a'), 'FA-2026-0001', now(), current_setting('test.cust_a'), current_setting('test.user_a'), 'draft', 100, 20, 120, now());
INSERT INTO app.invoice_lines (id, invoice_id, business_id, product_id, label, qty, price_ht, vat)
VALUES ('l_draft', 'inv_draft', current_setting('test.biz_a'), current_setting('test.prod_a'), 'Line', 1, 100, 20),
       ('l_issued', 'inv_issued', current_setting('test.biz_a'), current_setting('test.prod_a'), 'Line', 1, 100, 20);

-- draft stays editable
SELECT lives_ok($$UPDATE app.invoices SET total = 130 WHERE id = 'inv_draft'$$, 'draft invoice is editable');
SELECT lives_ok($$UPDATE app.invoice_lines SET qty = 2 WHERE id = 'l_draft'$$, 'draft lines are editable');

-- seal
UPDATE app.invoices SET issued_at = now(), seal_hash = 'h', status = 'sent' WHERE id = 'inv_issued';

SELECT throws_ok($$UPDATE app.invoices SET total = 999 WHERE id = 'inv_issued'$$, '23514', NULL, 'issued invoice total is immutable');
SELECT throws_ok($$UPDATE app.invoices SET issued_at = NULL WHERE id = 'inv_issued'$$, '23514', NULL, 'issued invoice cannot be un-issued');
SELECT throws_ok($$DELETE FROM app.invoices WHERE id = 'inv_issued'$$, '23514', NULL, 'issued invoice cannot be deleted');
SELECT lives_ok($$UPDATE app.invoices SET paid = 50, status = 'partial' WHERE id = 'inv_issued'$$, 'payment and status stay writable');
SELECT throws_ok($$UPDATE app.invoice_lines SET qty = 5 WHERE id = 'l_issued'$$, '23514', NULL, 'issued invoice line update blocked');
SELECT throws_ok($$DELETE FROM app.invoice_lines WHERE id = 'l_issued'$$, '23514', NULL, 'issued invoice line delete blocked');
SELECT throws_ok(
    $$INSERT INTO app.invoice_lines (id, invoice_id, business_id, product_id, label, qty, price_ht, vat)
      VALUES ('l_new', 'inv_issued', current_setting('test.biz_a'), current_setting('test.prod_a'), 'X', 1, 1, 20)$$,
    '23514', NULL, 'line insert on issued invoice blocked');

-- credit note constraints
SELECT throws_ok(
    $$INSERT INTO app.invoices (id, business_id, number, due_date, customer_id, issued_by_id, ht, tva, total, "updatedAt", kind)
      VALUES ('cn1', current_setting('test.biz_a'), 'AV-1', now(), current_setting('test.cust_a'), current_setting('test.user_a'), 1, 0, 1, now(), 'credit_note')$$,
    '23514', NULL, 'credit note requires credit_of_id');
SELECT throws_ok(
    $$INSERT INTO app.invoices (id, business_id, number, due_date, customer_id, issued_by_id, ht, tva, total, "updatedAt", kind)
      VALUES ('x1', current_setting('test.biz_a'), 'X-1', now(), current_setting('test.cust_a'), current_setting('test.user_a'), 1, 0, 1, now(), 'foo')$$,
    '23514', NULL, 'unknown kind rejected');

-- tenant isolation of new tables
INSERT INTO app.invoice_counters (business_id, year, kind, last_seq) VALUES (current_setting('test.biz_a'), 2026, 'invoice', 1);
INSERT INTO app.einvoice_documents (id, business_id, invoice_id, format, storage_path, sha256)
VALUES ('d1', current_setting('test.biz_a'), 'inv_issued', 'ubl', 'p', 'h');

SELECT tests.impersonate(current_setting('test.biz_b'));
SELECT ok((SELECT count(*) = 0 FROM app.invoice_counters), 'tenant B cannot see tenant A counters');
SELECT ok((SELECT count(*) = 0 FROM app.einvoice_documents), 'tenant B cannot see tenant A e-invoice documents');

-- Numbering day/year come from `issued_at AT TIME ZONE 'Africa/Casablanca'` (timestamptz → local wall clock, ONE conversion).
-- Summer (UTC+1): 23:30 UTC is already 00:30 the NEXT Casablanca day; 22:30 UTC is still the same day.
-- (Winter offsets depend on the tzdata release, so the boundary is asserted in summer, where it is stable.)
SELECT is(to_char(timestamptz '2026-06-15 23:30:00+00' AT TIME ZONE 'Africa/Casablanca', 'YYYY-MM-DD'), '2026-06-16', 'late-evening UTC instant is the next Casablanca day (summer)');
SELECT is(to_char(timestamptz '2026-06-15 22:30:00+00' AT TIME ZONE 'Africa/Casablanca', 'YYYY-MM-DD'), '2026-06-15', 'summer evening stays on the same Casablanca day');

SELECT tests.reset_impersonation();
SELECT lives_ok(
    $$DELETE FROM app.businesses WHERE id = current_setting('test.biz_a')$$,
    'tenant deletion still cascades through issued invoices');

SELECT * FROM finish();
ROLLBACK;
