-- Deploy 017-expense-approval: expense approval workflow (Odoo hr_expense model) + per-expense audit trail.
-- Statuses: draft -> submitted -> approved | refused. Existing rows are backfilled as 'approved'
-- (they were entered by the owner before any approval existed), so historical totals do not change.
BEGIN;
ALTER TABLE app.expenses
    ADD COLUMN status        text NOT NULL DEFAULT 'approved'
        CHECK (status IN ('draft', 'submitted', 'approved', 'refused')),
    ADD COLUMN submitted_at  timestamp(3) without time zone,
    ADD COLUMN decided_by_id text REFERENCES app_auth.users(id) ON UPDATE CASCADE ON DELETE RESTRICT,
    ADD COLUMN decided_at    timestamp(3) without time zone,
    ADD COLUMN refuse_reason text CHECK (refuse_reason IS NULL OR char_length(refuse_reason) BETWEEN 1 AND 500);
ALTER TABLE app.expenses ALTER COLUMN status SET DEFAULT 'draft';
CREATE INDEX expenses_business_status_idx ON app.expenses (business_id, status);

-- Append-only history (Odoo chatter equivalent): who did what to which expense, and when.
CREATE TABLE app.expense_events (
    id          text PRIMARY KEY,
    business_id text NOT NULL REFERENCES app.businesses(id) ON DELETE CASCADE,
    expense_id  text NOT NULL REFERENCES app.expenses(id) ON DELETE CASCADE,
    actor_id    text REFERENCES app_auth.users(id) ON UPDATE CASCADE ON DELETE RESTRICT,
    action      text NOT NULL CHECK (action IN ('created', 'updated', 'submitted', 'approved', 'auto_approved', 'refused', 'reset')),
    detail      jsonb NOT NULL DEFAULT '{}',
    created_at  timestamp(3) without time zone NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX expense_events_expense_idx ON app.expense_events (expense_id, created_at);
SELECT app.enable_tenant_rls('app.expense_events'::regclass);
-- Schema default privileges grant UPDATE/DELETE on every new table: revoke them so the history stays append-only
-- (the FK cascade from a deleted draft expense still works: it runs as the table owner).
REVOKE UPDATE, DELETE, TRUNCATE ON app.expense_events FROM tijaru_app;
COMMIT;
