-- Test: migration 017 — expense approval columns, constraints, append-only tenant-isolated history

\unset ECHO
\set QUIET 1
SET client_min_messages TO warning;
CREATE EXTENSION IF NOT EXISTS pgtap;
RESET client_min_messages;

BEGIN;

SELECT plan(15);

-- Fixtures (as superuser, before impersonation)
SELECT set_config('test.biz_a', tests.create_business('Biz A', 'a@t.com'), false);
SELECT set_config('test.biz_b', tests.create_business('Biz B', 'b@t.com'), false);
SELECT set_config('test.emp_a', tests.create_user(current_setting('test.biz_a'), 'emp-a@t.com', 'Emp A', 'cashier'), false);
SELECT set_config('test.own_a', tests.create_user(current_setting('test.biz_a'), 'own-a@t.com', 'Own A', 'owner'), false);
SELECT set_config('test.emp_b', tests.create_user(current_setting('test.biz_b'), 'emp-b@t.com', 'Emp B', 'cashier'), false);
SELECT set_config('test.exp_a', tests.gen_id(), false);
SELECT set_config('test.exp_b', tests.gen_id(), false);

INSERT INTO app.expenses (id, business_id, date, amount, created_by_id, updated_at)
VALUES (current_setting('test.exp_a'), current_setting('test.biz_a'), now(), 10, current_setting('test.emp_a'), now()),
       (current_setting('test.exp_b'), current_setting('test.biz_b'), now(), 20, current_setting('test.emp_b'), now());

SELECT has_column('app', 'expenses', 'status', 'expenses.status exists');
SELECT has_table('app', 'expense_events', 'expense_events exists');
SELECT is((SELECT status FROM app.expenses WHERE id = current_setting('test.exp_a')), 'draft', 'a new expense defaults to draft');

SELECT lives_ok($$UPDATE app.expenses SET status = 'approved', decided_by_id = current_setting('test.own_a'), decided_at = now() WHERE id = current_setting('test.exp_a')$$, 'approved with decider is accepted');
SELECT throws_ok($$UPDATE app.expenses SET status = 'paid' WHERE id = current_setting('test.exp_a')$$, '23514', NULL, 'unknown status rejected');
SELECT throws_ok($$UPDATE app.expenses SET refuse_reason = '' WHERE id = current_setting('test.exp_a')$$, '23514', NULL, 'empty refusal reason rejected');
SELECT throws_ok($$UPDATE app.expenses SET refuse_reason = repeat('x', 501) WHERE id = current_setting('test.exp_a')$$, '23514', NULL, 'refusal reason over 500 chars rejected');

INSERT INTO app.expense_events (id, business_id, expense_id, actor_id, action, detail)
VALUES (tests.gen_id(), current_setting('test.biz_a'), current_setting('test.exp_a'), current_setting('test.emp_a'), 'created', '{}');

SELECT throws_ok($$UPDATE app.expenses SET decided_by_id = 'ghost-user' WHERE id = current_setting('test.exp_a')$$, '23503', NULL, 'a decision must point at a real user');
SELECT throws_ok($$INSERT INTO app.expense_events (id, business_id, expense_id, action) VALUES (tests.gen_id(), current_setting('test.biz_a'), current_setting('test.exp_a'), 'hacked')$$, '23514', NULL, 'unknown event action rejected');

-- tenant A: sees and appends its own history, cannot rewrite it (append-only)
SELECT tests.impersonate(current_setting('test.biz_a'));
SELECT is((SELECT count(*)::int FROM app.expense_events), 1, 'tenant A sees its event');
SELECT lives_ok($$INSERT INTO app.expense_events (id, business_id, expense_id, actor_id, action) VALUES (tests.gen_id(), current_setting('test.biz_a'), current_setting('test.exp_a'), current_setting('test.own_a'), 'approved')$$, 'tenant A can append an event');
SELECT throws_ok($$UPDATE app.expense_events SET action = 'refused'$$, '42501', NULL, 'events cannot be updated (append-only)');
SELECT throws_ok($$DELETE FROM app.expense_events$$, '42501', NULL, 'events cannot be deleted by the app role');

-- tenant B: isolated
RESET ROLE;
SELECT tests.impersonate(current_setting('test.biz_b'));
SELECT is((SELECT count(*)::int FROM app.expense_events), 0, 'tenant B cannot see tenant A history');
SELECT throws_ok($$INSERT INTO app.expense_events (id, business_id, expense_id, action) VALUES (tests.gen_id(), current_setting('test.biz_a'), current_setting('test.exp_a'), 'approved')$$, '42501', NULL, 'tenant B cannot write history for tenant A');

SELECT * FROM finish();
ROLLBACK;
