-- Verify 015-stock-lots
SELECT id, business_id, product_id, warehouse_id, origin, qty_received, qty_remaining, unit_cost,
       received_at, batch, expiry, source_movement_id, created_at FROM app.stock_lots WHERE FALSE;
SELECT id, business_id, movement_id, lot_id, qty, unit_cost FROM app.lot_consumptions WHERE FALSE;
SELECT unit_cost, unit_price FROM app.movements WHERE FALSE;
SELECT 1/count(*) FROM pg_indexes WHERE schemaname = 'app' AND indexname = 'stock_lots_source_movement_idx';
