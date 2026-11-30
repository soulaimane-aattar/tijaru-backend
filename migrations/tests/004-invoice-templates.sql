-- Test: migration 014 — invoice templates are tenant-isolated and constrained

\unset ECHO
\set QUIET 1
SET client_min_messages TO warning;
CREATE EXTENSION IF NOT EXISTS pgtap;
RESET client_min_messages;

BEGIN;

SELECT plan(8);

SELECT set_config('test.biz_a', tests.create_business('Biz A', 'a@t.com'), false);
SELECT set_config('test.biz_b', tests.create_business('Biz B', 'b@t.com'), false);

INSERT INTO app.invoice_templates (business_id, preset, colors) VALUES (current_setting('test.biz_a'), 'modern', '{"primary":"#112233"}');

SELECT throws_ok($$INSERT INTO app.invoice_templates (business_id, preset) VALUES (current_setting('test.biz_b'), 'neon')$$, '23514', NULL, 'unknown preset rejected');
SELECT throws_ok($$INSERT INTO app.invoice_templates (business_id, language) VALUES (current_setting('test.biz_b'), 'de')$$, '23514', NULL, 'unknown language rejected');

SELECT is((SELECT invoice_prefix || '/' || credit_prefix FROM app.invoice_templates WHERE business_id = current_setting('test.biz_a')), 'FA/AV', 'prefixes default to FA / AV');
SELECT throws_ok($$INSERT INTO app.invoice_templates (business_id, invoice_prefix) VALUES (current_setting('test.biz_b'), 'fa')$$, '23514', NULL, 'lowercase prefix rejected');
SELECT throws_ok($$INSERT INTO app.invoice_templates (business_id, credit_prefix) VALUES (current_setting('test.biz_b'), 'A-B')$$, '23514', NULL, 'prefix with punctuation rejected');

SELECT tests.impersonate(current_setting('test.biz_b'));
SELECT ok((SELECT count(*) = 0 FROM app.invoice_templates), 'tenant B cannot see tenant A template');
SELECT throws_ok(
    $$INSERT INTO app.invoice_templates (business_id) VALUES (current_setting('test.biz_a'))$$,
    '42501', NULL, 'tenant B cannot write a template for tenant A');
SELECT lives_ok($$INSERT INTO app.invoice_templates (business_id) VALUES (current_setting('test.biz_b'))$$, 'tenant B can create its own');

SELECT * FROM finish();
ROLLBACK;
