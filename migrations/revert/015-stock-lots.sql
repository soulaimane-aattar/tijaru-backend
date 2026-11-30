-- Revert 015-stock-lots
BEGIN;
ALTER TABLE app.movements DROP COLUMN IF EXISTS unit_price, DROP COLUMN IF EXISTS unit_cost;
DROP TABLE IF EXISTS app.lot_consumptions;
DROP TABLE IF EXISTS app.stock_lots;
COMMIT;
