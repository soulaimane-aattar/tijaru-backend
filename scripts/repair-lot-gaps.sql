-- Stock-lots repair: opens an 'opening' lot for every stock level that its lots do NOT cover.
--
-- When: scripts/check-lot-invariant.sql lists rows with a POSITIVE difference (level_qty >
-- lots_qty), e.g. stock written straight into app.stock_levels by a script or an old backend
-- that ran on the new schema. Sales on those products fail with lot_mismatch until repaired.
-- It tops up the positive gap only, costed like the migration 015 backfill (level avgCost,
-- else products.purchase), so re-running it adds nothing.
--
-- It never touches rows with lots > level (negative difference): those mean stock left without
-- a ledger movement and need a human look (check script lists them; fix with an inventory count
-- or by hand). Run as the DB OWNER role (tijaru_app sees nothing under FORCE RLS):
--   make prod-backup
--   docker compose -f docker-compose.prod.yml --env-file .env.prod exec -T postgres \
--     sh -c 'psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"' < scripts/repair-lot-gaps.sql
-- then run scripts/check-lot-invariant.sql again: only negative differences may remain.
BEGIN;
-- Same lock as migration 015: no stock write between the gap snapshot and COMMIT.
SET LOCAL lock_timeout = '10s';
LOCK TABLE app.stock_levels IN EXCLUSIVE MODE;

INSERT INTO app.stock_lots (id, business_id, product_id, warehouse_id, origin,
                            qty_received, qty_remaining, unit_cost, received_at)
SELECT 'lot_' || md5(random()::text || s."productId" || s."warehouseId"), s."businessId",
       s."productId", s."warehouseId", 'opening', s.gap, s.gap,
       CASE WHEN s."avgCost" > 0 THEN s."avgCost" ELSE p.purchase END, now()
FROM (
  SELECT sl.*, round((sl.qty - coalesce(l.q, 0))::numeric, 3)::float8 AS gap
  FROM app.stock_levels sl
  LEFT JOIN (SELECT business_id, product_id, warehouse_id, sum(qty_remaining) q
             FROM app.stock_lots GROUP BY 1, 2, 3) l
    ON l.business_id = sl."businessId" AND l.product_id = sl."productId" AND l.warehouse_id = sl."warehouseId"
) s JOIN app.products p ON p.id = s."productId"
WHERE s.gap > 0;

COMMIT;
