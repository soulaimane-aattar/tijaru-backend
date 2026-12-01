-- Verify 017-expense-approval
SELECT status, submitted_at, decided_by_id, decided_at, refuse_reason FROM app.expenses WHERE FALSE;
SELECT id, expense_id, actor_id, action, detail FROM app.expense_events WHERE FALSE;
