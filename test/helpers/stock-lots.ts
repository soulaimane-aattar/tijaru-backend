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
