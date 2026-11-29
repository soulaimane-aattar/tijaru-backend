-- Test: migration 015 — stock lots / lot consumptions: constraints, RLS, opening-lot backfill

\unset ECHO
\set QUIET 1
SET client_min_messages TO warning;
CREATE EXTENSION IF NOT EXISTS pgtap;
RESET client_min_messages;

BEGIN;

SELECT plan(9);

-- Fixtures (as superuser, before impersonation)
SELECT set_config('test.biz_a', tests.create_business('Biz A', 'a@t.com'), false);
SELECT set_config('test.biz_b', tests.create_business('Biz B', 'b@t.com'), false);
SELECT set_config('test.prod_a', tests.create_product(current_setting('test.biz_a'), 'Product A', 10.00), false);
SELECT set_config('test.wh_a', tests.gen_id(), false);

INSERT INTO app.warehouses (id, name, city, business_id, "updatedAt")
VALUES (current_setting('test.wh_a'), 'WH A', 'Casa', current_setting('test.biz_a'), now());

SELECT has_table('app', 'stock_lots', 'stock_lots exists');
SELECT has_table('app', 'lot_consumptions', 'lot_consumptions exists');
SELECT has_column('app', 'movements', 'unit_cost', 'movements.unit_cost exists');
SELECT has_column('app', 'movements', 'unit_price', 'movements.unit_price exists');

-- constraints
SELECT throws_ok(
    $$INSERT INTO app.stock_lots (id, business_id, product_id, warehouse_id, origin, qty_received, qty_remaining, unit_cost, received_at)
      VALUES ('l-bad1', current_setting('test.biz_a'), current_setting('test.prod_a'), current_setting('test.wh_a'), 'purchase', 10, 11, 5, now())$$,
    '23514', NULL, 'remaining cannot exceed received');
SELECT throws_ok(
    $$INSERT INTO app.stock_lots (id, business_id, product_id, warehouse_id, origin, qty_received, qty_remaining, unit_cost, received_at)
      VALUES ('l-bad2', current_setting('test.biz_a'), current_setting('test.prod_a'), current_setting('test.wh_a'), 'gift', 10, 10, 5, now())$$,
    '23514', NULL, 'origin is restricted');

-- a valid lot and a stock level that matches it (keeps the backfill invariant true for fixtures)
INSERT INTO app.stock_levels ("productId", "warehouseId", qty, "businessId", "avgCost", "updatedAt")
VALUES (current_setting('test.prod_a'), current_setting('test.wh_a'), 10, current_setting('test.biz_a'), 5, now());
INSERT INTO app.stock_lots (id, business_id, product_id, warehouse_id, origin, qty_received, qty_remaining, unit_cost, received_at)
VALUES ('l-ok', current_setting('test.biz_a'), current_setting('test.prod_a'), current_setting('test.wh_a'), 'opening', 10, 10, 5, now());

-- RLS: tenant B sees none of tenant A's lots / consumptions
SELECT tests.impersonate(current_setting('test.biz_b'));
SELECT is((SELECT count(*)::int FROM app.stock_lots), 0, 'tenant B cannot read tenant A lots');
SELECT is((SELECT count(*)::int FROM app.lot_consumptions), 0, 'tenant B cannot read tenant A consumptions');
SELECT tests.reset_impersonation();

-- backfill invariant
SELECT is_empty($$SELECT s."productId" FROM app.stock_levels s
  LEFT JOIN (SELECT product_id, warehouse_id, sum(qty_remaining) q FROM app.stock_lots GROUP BY 1,2) l
    ON l.product_id = s."productId" AND l.warehouse_id = s."warehouseId"
  WHERE round(s.qty::numeric,3) <> round(coalesce(l.q,0)::numeric,3)$$, 'lots equal stock levels after backfill');

SELECT * FROM finish();
ROLLBACK;
