-- Deploy 015-stock-lots
-- FIFO costing: one lot per receipt of a product into a warehouse, plus a
-- snapshot of which lots every outgoing movement consumed. Prior art: Odoo
-- stock_account (valuation layer per receipt, _run_fifo) and ERPNext
-- valuation.py FIFOValuation (queue of [qty, rate] bins, consume oldest first).
-- Existing stock is backfilled as one 'opening' lot per stock level.
BEGIN;
SET LOCAL lock_timeout = '10s';
-- No stock write may land between the backfill snapshot and COMMIT (reads stay allowed).
LOCK TABLE app.stock_levels IN EXCLUSIVE MODE;

CREATE TABLE app.stock_lots (
    id text PRIMARY KEY,
    business_id text NOT NULL REFERENCES app.businesses(id) ON UPDATE CASCADE ON DELETE CASCADE,
    product_id text NOT NULL REFERENCES app.products(id) ON UPDATE CASCADE ON DELETE CASCADE,
    warehouse_id text NOT NULL REFERENCES app.warehouses(id) ON UPDATE CASCADE ON DELETE CASCADE,
    origin text NOT NULL CHECK (origin IN ('purchase','opening','adjustment','return','transfer')),
    qty_received double precision NOT NULL CHECK (qty_received > 0),
    qty_remaining double precision NOT NULL CHECK (qty_remaining >= 0 AND qty_remaining <= qty_received),
    unit_cost numeric(14,4) NOT NULL CHECK (unit_cost >= 0),
    received_at timestamp(3) NOT NULL,
    batch text,
    expiry timestamp(3),
    source_movement_id text REFERENCES app.movements(id) ON UPDATE CASCADE ON DELETE SET NULL,
    created_at timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX stock_lots_fifo_idx
    ON app.stock_lots (business_id, product_id, warehouse_id, received_at, id)
    WHERE qty_remaining > 0;
-- FK lookups for ON DELETE SET NULL when a movement is deleted (tenant purge, demo unseed).
CREATE INDEX stock_lots_source_movement_idx
    ON app.stock_lots (source_movement_id) WHERE source_movement_id IS NOT NULL;

CREATE TABLE app.lot_consumptions (
    id text PRIMARY KEY,
    business_id text NOT NULL REFERENCES app.businesses(id) ON UPDATE CASCADE ON DELETE CASCADE,
    movement_id text NOT NULL REFERENCES app.movements(id) ON UPDATE CASCADE ON DELETE CASCADE,
    lot_id text NOT NULL REFERENCES app.stock_lots(id) ON UPDATE CASCADE ON DELETE CASCADE,
    qty double precision NOT NULL CHECK (qty > 0),
    unit_cost numeric(14,4) NOT NULL
);
CREATE INDEX lot_consumptions_movement_id_idx ON app.lot_consumptions (movement_id);
CREATE INDEX lot_consumptions_lot_id_idx ON app.lot_consumptions (lot_id);

ALTER TABLE app.movements
    ADD COLUMN unit_cost numeric(14,4),
    ADD COLUMN unit_price numeric(14,4);

SELECT app.enable_tenant_rls('app.stock_lots'::regclass);
SELECT app.enable_tenant_rls('app.lot_consumptions'::regclass);
GRANT SELECT, INSERT, UPDATE, DELETE ON app.stock_lots TO tijaru_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON app.lot_consumptions TO tijaru_app;

-- Backfill: current stock becomes one opening lot per product+warehouse.
INSERT INTO app.stock_lots (id, business_id, product_id, warehouse_id, origin,
                            qty_received, qty_remaining, unit_cost, received_at)
SELECT 'lot_' || md5(s."productId" || s."warehouseId"), s."businessId", s."productId", s."warehouseId", 'opening',
       s.qty, s.qty,
       CASE WHEN s."avgCost" > 0 THEN s."avgCost" ELSE p.purchase END,
       s."updatedAt"
FROM app.stock_levels s JOIN app.products p ON p.id = s."productId"
WHERE s.qty > 0;

COMMIT;
