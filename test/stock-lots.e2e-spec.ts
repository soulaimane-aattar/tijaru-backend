import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import type { INestApplication } from '@nestjs/common';

import { closeTestDb, testDb } from './helpers/db';
import {
  applyInventoryCount,
  invariantViolations,
  lotsOf,
  seedProduct,
  stockIn,
  type LotsCtx,
} from './helpers/stock-lots';
import { bootTestApp, login, seedFresh } from './helpers/test-app';

/** Ledger opens a lot on every stock increase (Task 3 of the stock-lots plan). */
describe('Stock lots — opening on increase (e2e)', () => {
  let app: INestApplication;
  let ctx: LotsCtx;
  let p: { id: string };
  let q: { id: string };

  beforeAll(async () => {
    await seedFresh();
    app = await bootTestApp();
    const wh = await testDb
      .selectFrom('app.warehouses')
      .select('id')
      .where('isDefault', '=', true)
      .executeTakeFirstOrThrow();
    ctx = { app, token: (await login(app, 'owner')).accessToken, warehouseId: wh.id };
  });

  afterAll(async () => {
    await closeTestDb();
    await app.close();
  });

  it('product creation with opening stock opens one lot at the purchase price', async () => {
    p = await seedProduct(ctx, {
      purchase: 10,
      stock: [{ warehouseId: ctx.warehouseId, qty: 60 }],
    });
    expect(await lotsOf(p.id)).toMatchObject([
      { origin: 'adjustment', qty_received: 60, qty_remaining: 60, unit_cost: '10.0000' },
    ]);
  });

  it('PO receive opens a purchase lot at the PO line price', async () => {
    await stockIn(ctx, p.id, 100, 14);
    const lots = await lotsOf(p.id);
    expect(lots).toHaveLength(2);
    expect(lots[1]).toMatchObject({ origin: 'purchase', qty_remaining: 100, unit_cost: '14.0000' });
    expect(lots[1]!.source_movement_id).not.toBeNull();
    const mv = await testDb
      .selectFrom('app.movements')
      .select('unit_cost')
      .where('id', '=', lots[1]!.source_movement_id!)
      .executeTakeFirstOrThrow();
    expect(mv.unit_cost).toBe('14.0000');
  });

  it('in without unitCost uses avgCost, then product purchase', async () => {
    await applyInventoryCount(ctx, p.id, 165); // +5, no cost
    expect((await lotsOf(p.id))[2]).toMatchObject({
      origin: 'adjustment',
      qty_remaining: 5,
      unit_cost: '12.5000', // (60×10+100×14)/160
    });
    q = await seedProduct(ctx, { purchase: 7 });
    // a count only lists products that have a level row in the warehouse
    await testDb
      .insertInto('app.stock_levels')
      .values({
        productId: q.id,
        warehouseId: ctx.warehouseId,
        businessId: (
          await testDb
            .selectFrom('app.products')
            .select('business_id')
            .where('id', '=', q.id)
            .executeTakeFirstOrThrow()
        ).business_id,
        qty: 0,
        updatedAt: new Date(),
      })
      .execute();
    await applyInventoryCount(ctx, q.id, 3); // no avgCost yet
    expect((await lotsOf(q.id))[0]).toMatchObject({ unit_cost: '7.0000' });
  });

  it('lots always equal the stock level', async () => {
    expect(await invariantViolations([p.id, q.id])).toEqual([]);
  });
});
