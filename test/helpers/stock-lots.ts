import type { INestApplication } from '@nestjs/common';
import { sql } from 'kysely';

import { testDb } from './db';
import { api, bearer } from './test-app';

/** HTTP/DB fixtures for stock-lot e2e specs. Everything goes through real endpoints except lookups. */
export type LotsCtx = { app: INestApplication; token: string; warehouseId: string };

let seq = 0;
const ean13 = (): string => {
  const base = `2${String(Date.now() % 1e6).padStart(6, '0')}${String(++seq % 1e5).padStart(5, '0')}`;
  const sum = base.split('').reduce((s, d, i) => s + Number(d) * (i % 2 === 0 ? 1 : 3), 0);
  return base + ((10 - (sum % 10)) % 10);
};

export async function seedProduct(
  ctx: LotsCtx,
  o: { purchase: number; stock?: { warehouseId: string; qty: number }[] },
): Promise<{ id: string }> {
  const cat = await testDb.selectFrom('app.categories').select('id').executeTakeFirstOrThrow();
  const res = await api(ctx.app)
    .post('/api/v1/products')
    .set(bearer(ctx.token))
    .send({
      name: `Lot test ${seq}`,
      barcode: ean13(),
      sku: `LOT-${Date.now()}-${seq}`,
      categoryId: cat.id,
      purchase: o.purchase,
      sale: o.purchase * 2,
      vat: 20,
      stock: o.stock ?? [],
    })
    .expect(201);
  return res.body;
}

/** Stock in at `price` through a purchase order receipt (reason `achat`, cost = line price). */
export async function stockIn(
  ctx: LotsCtx,
  productId: string,
  qty: number,
  price: number,
): Promise<void> {
  const supplier = await testDb.selectFrom('app.suppliers').select('id').executeTakeFirstOrThrow();
  const po = await api(ctx.app)
    .post('/api/v1/purchase-orders')
    .set(bearer(ctx.token))
    .send({
      supplierId: supplier.id,
      warehouseId: ctx.warehouseId,
      status: 'sent',
      lines: [{ productId, qty, price, vat: 20 }],
    })
    .expect(201);
  await api(ctx.app)
    .post(`/api/v1/purchase-orders/${po.body.id}/receive`)
    .set(bearer(ctx.token))
    .send({ lines: [{ lineId: po.body.lines[0].id, qty }] })
    .expect(201);
}

/** Physical count: sets the product's stock in `warehouseId` to `counted` (écart posts an ajustement, no cost). */
export async function applyInventoryCount(
  ctx: LotsCtx,
  productId: string,
  counted: number,
): Promise<void> {
  const started = await api(ctx.app)
    .post('/api/v1/inventory')
    .set(bearer(ctx.token))
    .send({ warehouseId: ctx.warehouseId })
    .expect(201);
  await api(ctx.app)
    .post(`/api/v1/inventory/${started.body.id}/apply`)
    .set(bearer(ctx.token))
    .send({ lines: [{ productId, counted }] })
    .expect(201);
}

export const lotsOf = (productId: string, warehouseId?: string) => {
  let q = testDb.selectFrom('app.stock_lots').selectAll().where('product_id', '=', productId);
  if (warehouseId) q = q.where('warehouse_id', '=', warehouseId);
  return q.orderBy('received_at').orderBy('id').execute();
};

/**
 * Fixture data written straight into stock_levels has no lots, and the ledger refuses to sell
 * what lots don't cover (lot_mismatch). Opens an 'opening' lot for every positive gap between
 * the level and its lots — same costing as the migration 015 backfill. Call after any direct
 * stock_levels write.
 */
export async function topUpOpeningLots(db = testDb): Promise<void> {
  await sql`
    INSERT INTO app.stock_lots (id, business_id, product_id, warehouse_id, origin,
                                qty_received, qty_remaining, unit_cost, received_at)
    SELECT 'lot_' || md5(random()::text || s."productId" || s."warehouseId"), s."businessId",
           s."productId", s."warehouseId", 'opening', s.gap, s.gap,
           CASE WHEN s."avgCost" > 0 THEN s."avgCost" ELSE p.purchase END, now()
    FROM (
      SELECT sl.*, round((sl.qty - coalesce(l.q, 0))::numeric, 3)::float8 AS gap
      FROM app.stock_levels sl
      LEFT JOIN (SELECT product_id, warehouse_id, sum(qty_remaining) q FROM app.stock_lots GROUP BY 1, 2) l
        ON l.product_id = sl."productId" AND l.warehouse_id = sl."warehouseId"
    ) s JOIN app.products p ON p.id = s."productId"
    WHERE s.gap > 0`.execute(db);
}

/** POSTs a one-line POS ticket (card) selling `qty` of the product at `priceHt` (set as the product's sale price); `discount` = ticket discount, TTC amount. */
export async function sellViaPosRaw(
  ctx: LotsCtx,
  productId: string,
  o: { qty: number; priceHt: number; discount?: number },
) {
  await testDb
    .updateTable('app.products')
    .set({ sale: o.priceHt })
    .where('id', '=', productId)
    .execute();
  return api(ctx.app)
    .post('/api/v1/pos/tickets')
    .set(bearer(ctx.token))
    .send({
      warehouseId: ctx.warehouseId,
      lines: [{ productId, qty: o.qty }],
      ...(o.discount !== undefined ? { discount: o.discount } : {}),
      payment: { method: 'card' },
    });
}

/** Like `sellViaPosRaw` but rejects with `{ status, body }` on failure; resolves to the sale movement row. */
export async function sellViaPos(
  ctx: LotsCtx,
  productId: string,
  o: { qty: number; priceHt: number; discount?: number },
) {
  const res = await sellViaPosRaw(ctx, productId, o);
  if (res.status !== 201) throw { status: res.status, body: res.body };
  return testDb
    .selectFrom('app.movements')
    .selectAll()
    .where('ref', '=', res.body.number)
    .where('productId', '=', productId)
    .executeTakeFirstOrThrow();
}

/** Consumption slices of a movement, oldest lot first. */
export const consumptionsOf = (movementId: string) =>
  testDb
    .selectFrom('app.lot_consumptions as c')
    .innerJoin('app.stock_lots as l', 'l.id', 'c.lot_id')
    .select(['c.lot_id', 'c.qty', 'c.unit_cost'])
    .where('c.movement_id', '=', movementId)
    .orderBy('l.received_at')
    .orderBy('l.id')
    .execute();

export async function avgCostOf(productId: string, warehouseId: string): Promise<number> {
  const row = await testDb
    .selectFrom('app.stock_levels')
    .select('avgCost')
    .where('productId', '=', productId)
    .where('warehouseId', '=', warehouseId)
    .executeTakeFirstOrThrow();
  return Number(row.avgCost);
}

/** Product/warehouse pairs where Σ lots.qty_remaining ≠ stock_levels.qty. Scope with `productIds` (seed data has no lots). */
export async function invariantViolations(productIds: string[]) {
  if (productIds.length === 0) return [];
  const { rows } = await sql<{ productId: string; warehouseId: string }>`
    SELECT s."productId", s."warehouseId" FROM app.stock_levels s
    LEFT JOIN (SELECT product_id, warehouse_id, sum(qty_remaining) q FROM app.stock_lots GROUP BY 1,2) l
      ON l.product_id = s."productId" AND l.warehouse_id = s."warehouseId"
    WHERE s."productId" IN (${sql.join(productIds)})
      AND round(s.qty::numeric,3) <> round(coalesce(l.q,0)::numeric,3)`.execute(testDb);
  return rows;
}
