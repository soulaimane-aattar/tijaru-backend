import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import type { INestApplication } from '@nestjs/common';

import { closeTestDb, testDb } from './helpers/db';
import {
  applyInventoryCount,
  avgCostOf,
  consumptionsOf,
  invariantViolations,
  lotsOf,
  seedProduct,
  sellViaPos,
  sellViaPosRaw,
  stockIn,
  type LotsCtx,
} from './helpers/stock-lots';
import { api, bearer, bootTestApp, login, seedFresh } from './helpers/test-app';

/** Ledger opens a lot on every increase (Task 3) and consumes lots FIFO on every decrease (Task 4). */
describe('Stock lots (e2e)', () => {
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

  describe('FIFO consumption on decrease', () => {
    // p now holds lot A 60 @10, lot B 100 @14, lot C 5 @12.5
    let broken: { id: string };
    const ids: string[] = [];
    const createProduct = async (o: {
      purchase: number;
      stock?: { warehouseId: string; qty: number }[];
    }) => {
      const r = await seedProduct(ctx, o);
      ids.push(r.id);
      return r;
    };

    beforeAll(async () => {
      broken = await seedProduct(ctx, {
        purchase: 1,
        stock: [{ warehouseId: ctx.warehouseId, qty: 5 }],
      });
    });

    it('a sale consumes the oldest lot first and snapshots cost', async () => {
      const mv = await sellViaPos(ctx, p.id, { qty: 50, priceHt: 20 });
      expect(await lotsOf(p.id)).toMatchObject([
        { qty_remaining: 10 },
        { qty_remaining: 100 },
        { qty_remaining: 5 },
      ]);
      expect(await consumptionsOf(mv.id)).toMatchObject([{ qty: 50, unit_cost: '10.0000' }]);
      expect(mv).toMatchObject({ unit_cost: '10.0000' });
    });
    it.todo(
      'a POS sale snapshots unit_price = priceHt on the movement (Task 6 wires POS unitPrice)',
    );

    it('a sale spanning two lots records one consumption per lot', async () => {
      const mv = await sellViaPos(ctx, p.id, { qty: 30, priceHt: 20 });
      expect(await consumptionsOf(mv.id)).toMatchObject([
        { qty: 10, unit_cost: '10.0000' },
        { qty: 20, unit_cost: '14.0000' },
      ]);
      expect(mv.unit_cost).toBe('12.6667'); // (10×10+20×14)/30
    });

    it('fractional sale empties the lot exactly', async () => {
      const f = await createProduct({
        purchase: 3,
        stock: [{ warehouseId: ctx.warehouseId, qty: 0.3 }],
      });
      await sellViaPos(ctx, f.id, { qty: 0.1, priceHt: 5 });
      await sellViaPos(ctx, f.id, { qty: 0.2, priceHt: 5 });
      expect((await lotsOf(f.id))[0]!.qty_remaining).toBe(0);
    });

    it('selling more than stock fails and changes nothing', async () => {
      const before = await lotsOf(p.id);
      // POS pre-checks stock (422) before the ledger's own guard (409 insufficient_stock).
      await expect(sellViaPos(ctx, p.id, { qty: 9999, priceHt: 20 })).rejects.toMatchObject({
        status: 422,
      });
      expect(await lotsOf(p.id)).toEqual(before);
    });

    it('lots that cannot cover the level fail with lot_mismatch', async () => {
      await testDb
        .updateTable('app.stock_lots')
        .set({ qty_remaining: 0 })
        .where('product_id', '=', broken.id)
        .execute();
      const res = await sellViaPosRaw(ctx, broken.id, { qty: 1, priceHt: 1 });
      expect(res.status).toBe(409);
      expect(res.body.title).toBe('lot_mismatch');
      const level = await testDb
        .selectFrom('app.stock_levels')
        .select('qty')
        .where('productId', '=', broken.id)
        .executeTakeFirstOrThrow();
      expect(level.qty).toBe(5); // the level decrement rolled back with the tx
    });

    it('concurrent sales keep lots consistent', async () => {
      const c = await createProduct({
        purchase: 2,
        stock: [{ warehouseId: ctx.warehouseId, qty: 10 }],
      });
      const results = await Promise.allSettled(
        Array.from({ length: 8 }, () => sellViaPos(ctx, c.id, { qty: 2, priceHt: 3 })),
      );
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(5);
      expect((await lotsOf(c.id))[0]!.qty_remaining).toBe(0);
      expect(await invariantViolations([p.id, ...ids])).toEqual([]);
    });

    it('avgCost follows the remaining lots', async () => {
      expect(await avgCostOf(p.id, ctx.warehouseId)).toBeCloseTo((80 * 14 + 5 * 12.5) / 85, 4);
    });
  });

  describe('transfers carry lots', () => {
    let wh2: string;
    const move = (productId: string, from: string, to: string, qty: number) =>
      api(app).post('/api/v1/movements').set(bearer(ctx.token)).send({
        type: 'transfer',
        reason: 'transfert',
        productId,
        warehouseId: from,
        toWarehouseId: to,
        qty,
      });
    let t: { id: string };

    beforeAll(async () => {
      wh2 = (
        await testDb
          .selectFrom('app.warehouses')
          .select('id')
          .where('id', '<>', ctx.warehouseId)
          .executeTakeFirstOrThrow()
      ).id;
    });

    it('a transfer moves the oldest lots with their cost and date', async () => {
      t = await seedProduct(ctx, {
        purchase: 10,
        stock: [{ warehouseId: ctx.warehouseId, qty: 60 }],
      });
      await stockIn(ctx, t.id, 100, 14);
      const res = await move(t.id, ctx.warehouseId, wh2, 80).expect(201);
      const src = await lotsOf(t.id, ctx.warehouseId);
      const dst = await lotsOf(t.id, wh2);
      expect(src.map((l) => l.qty_remaining)).toEqual([0, 80]);
      expect(dst).toMatchObject([
        { origin: 'transfer', qty_remaining: 60, unit_cost: '10.0000' },
        { origin: 'transfer', qty_remaining: 20, unit_cost: '14.0000' },
      ]);
      expect(dst[0]!.received_at).toEqual(src[0]!.received_at);
      expect(dst[1]!.received_at).toEqual(src[1]!.received_at);
      expect(dst[0]!.source_movement_id).toBe(res.body.id);
      expect(res.body).toMatchObject({ unitCost: '11.0000', unitPrice: null }); // (60×10+20×14)/80
      expect(await invariantViolations([t.id])).toEqual([]);
      expect(await avgCostOf(t.id, wh2)).toBeCloseTo((60 * 10 + 20 * 14) / 80, 4);
    });

    it('a sale at the destination still consumes the older cost first', async () => {
      const mv = await sellViaPos({ ...ctx, warehouseId: wh2 }, t.id, { qty: 70, priceHt: 20 });
      expect(await consumptionsOf(mv.id)).toMatchObject([
        { qty: 60, unit_cost: '10.0000' },
        { qty: 10, unit_cost: '14.0000' },
      ]);
      expect(await invariantViolations([t.id])).toEqual([]);
    });

    it('opposite transfers and reversed-order tickets never deadlock', async () => {
      const a = await seedProduct(ctx, {
        purchase: 3,
        stock: [{ warehouseId: ctx.warehouseId, qty: 500 }],
      });
      const b = await seedProduct(ctx, {
        purchase: 4,
        stock: [{ warehouseId: ctx.warehouseId, qty: 500 }],
      });
      await move(a.id, ctx.warehouseId, wh2, 200).expect(201);
      await move(b.id, ctx.warehouseId, wh2, 200).expect(201);
      const ticket = (ids: string[]) =>
        api(app)
          .post('/api/v1/pos/tickets')
          .set(bearer(ctx.token))
          .send({
            warehouseId: ctx.warehouseId,
            lines: ids.map((productId) => ({ productId, qty: 1 })),
            payment: { method: 'card' },
          });
      const statuses: number[] = [];
      for (let i = 0; i < 10; i++) {
        const rs = await Promise.all([
          move(a.id, ctx.warehouseId, wh2, 1),
          move(a.id, wh2, ctx.warehouseId, 1),
          move(b.id, ctx.warehouseId, wh2, 1),
          move(b.id, wh2, ctx.warehouseId, 1),
          ticket([a.id, b.id]),
          ticket([b.id, a.id]),
        ]);
        statuses.push(...rs.map((r) => r.status));
      }
      expect(statuses.filter((s) => s !== 201 && s !== 409 && s !== 422)).toEqual([]);
      expect(statuses.filter((s) => s === 201).length).toBeGreaterThan(0);
      expect(await invariantViolations([a.id, b.id])).toEqual([]);
    });
  });
});
