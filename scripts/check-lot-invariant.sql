-- Stock-lots invariant (read-only): for every business/product/warehouse,
-- sum(stock_lots.qty_remaining) must equal stock_levels.qty. Zero rows = healthy.
-- Run (owner role, bypasses RLS):  psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f scripts/check-lot-invariant.sql
SELECT b.name                                   AS business,
       p.name                                   AS product,
       p.sku,
       w.name                                   AS warehouse,
       k."businessId"                           AS business_id,
       k."productId"                            AS product_id,
       k."warehouseId"                          AS warehouse_id,
       round(k.level_qty::numeric, 3)           AS level_qty,
       round(k.lots_qty::numeric, 3)            AS lots_qty,
       round((k.level_qty - k.lots_qty)::numeric, 3) AS difference
FROM (
  SELECT coalesce(s."businessId", l.business_id)  AS "businessId",
         coalesce(s."productId", l.product_id)    AS "productId",
         coalesce(s."warehouseId", l.warehouse_id) AS "warehouseId",
         coalesce(s.qty, 0)                       AS level_qty,
         coalesce(l.q, 0)                         AS lots_qty
  FROM app.stock_levels s
  FULL JOIN (SELECT business_id, product_id, warehouse_id, sum(qty_remaining) AS q
             FROM app.stock_lots GROUP BY 1, 2, 3) l
    ON l.product_id = s."productId" AND l.warehouse_id = s."warehouseId"
) k
LEFT JOIN app.businesses b ON b.id = k."businessId"
LEFT JOIN app.products   p ON p.id = k."productId"
LEFT JOIN app.warehouses w ON w.id = k."warehouseId"
WHERE round(k.level_qty::numeric, 3) <> round(k.lots_qty::numeric, 3)
ORDER BY b.name, p.name, w.name;
