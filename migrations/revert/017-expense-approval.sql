-- Revert 017-expense-approval
BEGIN;
DROP TABLE IF EXISTS app.expense_events;
DROP INDEX IF EXISTS app.expenses_business_status_idx;
ALTER TABLE app.expenses DROP COLUMN IF EXISTS refuse_reason, DROP COLUMN IF EXISTS decided_at,
    DROP COLUMN IF EXISTS decided_by_id, DROP COLUMN IF EXISTS submitted_at, DROP COLUMN IF EXISTS status;
COMMIT;
