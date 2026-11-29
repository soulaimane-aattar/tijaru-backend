-- Test: migration 015 — stock lots / lot consumptions: constraints, RLS, opening-lot backfill

\unset ECHO
\set QUIET 1
SET client_min_messages TO warning;
CREATE EXTENSION IF NOT EXISTS pgtap;
RESET client_min_messages;

BEGIN;

SELECT plan(16);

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
SELECT has_index('app', 'stock_lots', 'stock_lots_source_movement_idx', ARRAY['source_movement_id'], 'stock_lots.source_movement_id is indexed');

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

-- a consumption for tenant A (movement + lot_consumptions), seeded so the RLS checks are not vacuous
SELECT set_config('test.user_a', tests.create_user(current_setting('test.biz_a'), 'owner-a@t.com', 'Owner A'), false);
INSERT INTO app.movements (id, type, "productId", qty, "warehouseId", "userId", reason, business_id)
VALUES ('m-a1', 'out', current_setting('test.prod_a'), 2, current_setting('test.wh_a'), current_setting('test.user_a'), 'vente', current_setting('test.biz_a'));
INSERT INTO app.lot_consumptions (id, business_id, movement_id, lot_id, qty, unit_cost)
VALUES ('lc-a1', current_setting('test.biz_a'), 'm-a1', 'l-ok', 2, 5);

-- RLS: tenant A sees its rows, tenant B sees none and cannot write for A
SELECT tests.impersonate(current_setting('test.biz_a'), current_setting('test.user_a'));
SELECT is((SELECT count(*)::int FROM app.lot_consumptions), 1, 'tenant A sees its consumption');
SELECT tests.reset_impersonation();

SELECT tests.impersonate(current_setting('test.biz_b'));
SELECT is((SELECT count(*)::int FROM app.stock_lots), 0, 'tenant B cannot read tenant A lots');
SELECT is((SELECT count(*)::int FROM app.lot_consumptions), 0, 'tenant B cannot read tenant A consumptions');
SELECT throws_ok(
    $$INSERT INTO app.lot_consumptions (id, business_id, movement_id, lot_id, qty, unit_cost)
      VALUES ('lc-x', current_setting('test.biz_a'), 'm-a1', 'l-ok', 1, 5)$$,
    '42501', NULL, 'tenant B cannot write a consumption for tenant A');
SELECT tests.reset_impersonation();

-- Backfill: fixture stock levels (a) qty>0 avgCost>0, (b) qty>0 avgCost=0, (c) qty=0
-- create_product makes one category per call, so clone Product A for the extra fixtures
SELECT set_config('test.prod_' || x, tests.gen_id(), false) FROM unnest(ARRAY['b','c','d']) x;
INSERT INTO app.products (id, name, barcode, sku, "categoryId", purchase, sale, vat, business_id, "createdAt", "updatedAt")
SELECT current_setting('test.prod_' || x), 'Product ' || x, 'BAR-' || x, 'SKU-' || x, "categoryId",
       CASE WHEN x = 'b' THEN 0 ELSE 12.00 END, 10, 20, business_id, now(), now()
FROM app.products, unnest(ARRAY['b','c','d']) x WHERE id = current_setting('test.prod_a');
INSERT INTO app.stock_levels ("productId", "warehouseId", qty, "businessId", "avgCost", "updatedAt") VALUES
  (current_setting('test.prod_b'), current_setting('test.wh_a'), 4,   current_setting('test.biz_a'), 7.5, now()),
  (current_setting('test.prod_c'), current_setting('test.wh_a'), 3.5, current_setting('test.biz_a'), 0,   now()),
  (current_setting('test.prod_d'), current_setting('test.wh_a'), 0,   current_setting('test.biz_a'), 9,   now());

-- Backfill statement copied from deploy/015-stock-lots.sql; only addition is the
-- business filter so it does not collide with lots the migration already created.
INSERT INTO app.stock_lots (id, business_id, product_id, warehouse_id, origin,
                            qty_received, qty_remaining, unit_cost, received_at)
SELECT 'lot_' || md5(s."productId" || s."warehouseId"), s."businessId", s."productId", s."warehouseId", 'opening',
       s.qty, s.qty,
       CASE WHEN s."avgCost" > 0 THEN s."avgCost" ELSE p.purchase END,
       s."updatedAt"
FROM app.stock_levels s JOIN app.products p ON p.id = s."productId"
WHERE s.qty > 0 AND s."businessId" = current_setting('test.biz_a')
  AND s."productId" IN (current_setting('test.prod_b'), current_setting('test.prod_c'), current_setting('test.prod_d'));

SELECT is((SELECT count(*)::int FROM app.stock_lots WHERE product_id IN
    (current_setting('test.prod_b'), current_setting('test.prod_c'), current_setting('test.prod_d'))), 2,
    'backfill creates a lot only for qty>0');
SELECT is((SELECT origin||'/'||qty_received||'/'||qty_remaining||'/'||unit_cost FROM app.stock_lots WHERE product_id = current_setting('test.prod_b')),
    'opening/4/4/7.5000', 'avgCost>0: opening lot at avgCost');
SELECT is((SELECT origin||'/'||qty_received||'/'||qty_remaining||'/'||unit_cost FROM app.stock_lots WHERE product_id = current_setting('test.prod_c')),
    'opening/3.5/3.5/12.0000', 'avgCost=0: opening lot at products.purchase');
SELECT is((SELECT count(*)::int FROM app.stock_lots WHERE product_id = current_setting('test.prod_d')), 0, 'qty=0: no lot');

-- invariant over data that now contains rows
SELECT is_empty($$SELECT s."productId" FROM app.stock_levels s
  LEFT JOIN (SELECT product_id, warehouse_id, sum(qty_remaining) q FROM app.stock_lots GROUP BY 1,2) l
    ON l.product_id = s."productId" AND l.warehouse_id = s."warehouseId"
  WHERE round(s.qty::numeric,3) <> round(coalesce(l.q,0)::numeric,3)$$, 'lots equal stock levels after backfill');

SELECT * FROM finish();
ROLLBACK;
