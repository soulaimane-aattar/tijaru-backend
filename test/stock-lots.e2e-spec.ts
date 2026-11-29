import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import type { INestApplication } from '@nestjs/common';
import { sql } from 'kysely';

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
import { createTenant } from './helpers/tenant';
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
      // product sale 20 HT + 20% VAT → ticket priceTtc 24 → stored back without VAT
      expect(mv).toMatchObject({ unit_cost: '10.0000', unit_price: '20.0000' });
    });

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
      const ab: number[] = [];
      const ba: number[] = [];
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
        ab.push(rs[4]!.status);
        ba.push(rs[5]!.status);
      }
      // Stock never runs out here (500 each), so the only tolerated failure is a 409 conflict.
      expect(statuses.filter((s) => s !== 201 && s !== 409)).toEqual([]);
      expect(ab).toContain(201);
      expect(ba).toContain(201);
      expect(await invariantViolations([a.id, b.id])).toEqual([]);
    });
  });

  describe('callers pass purchase cost and selling price', () => {
    let wh: string;
    let supplierId: string;
    let customerId: string;
    const movementsOf = (productId: string, ref: string) =>
      testDb
        .selectFrom('app.movements')
        .selectAll()
        .where('productId', '=', productId)
        .where('ref', '=', ref)
        .orderBy('id')
        .execute();
    type BonLine = { productId: string; qty: number; price: number };
    const bon = async (type: 'in_' | 'out', lines: BonLine[]) => {
      const created = await api(app)
        .post('/api/v1/delivery-notes')
        .set(bearer(ctx.token))
        .send({
          type,
          ...(type === 'out' ? { customerId } : { supplierId }),
          lines: lines.map((l) => ({
            productId: l.productId,
            label: 'x',
            ordered: l.qty,
            sent: l.qty,
            unitPrice: l.price,
          })),
        })
        .expect(201);
      await api(app)
        .post(`/api/v1/delivery-notes/${created.body.id}/sign`)
        .set(bearer(ctx.token))
        .send({})
        .expect(204);
      return created.body as { id: string; number: string; lines: { id: string }[] };
    };

    beforeAll(async () => {
      wh = ctx.warehouseId;
      supplierId = (await testDb.selectFrom('app.suppliers').select('id').executeTakeFirstOrThrow())
        .id;
      customerId = (await testDb.selectFrom('app.customers').select('id').executeTakeFirstOrThrow())
        .id;
    });

    it('manual achat with a price opens a purchase lot at that price', async () => {
      const m = await seedProduct(ctx, { purchase: 10 });
      await api(app)
        .post('/api/v1/movements')
        .set(bearer(ctx.token))
        .send({
          type: 'in',
          reason: 'achat',
          productId: m.id,
          warehouseId: wh,
          qty: 20,
          unitCost: 18,
        })
        .expect(201);
      expect((await lotsOf(m.id)).at(-1)).toMatchObject({
        origin: 'purchase',
        qty_remaining: 20,
        unit_cost: '18.0000',
      });
      const prod = await testDb
        .selectFrom('app.products')
        .select('purchase')
        .where('id', '=', m.id)
        .executeTakeFirstOrThrow();
      expect(Number(prod.purchase)).toBe(10); // a manual achat does not touch products.purchase
    });

    it('manual unitCost on an out movement is rejected', async () => {
      const m = await seedProduct(ctx, { purchase: 10, stock: [{ warehouseId: wh, qty: 5 }] });
      await api(app)
        .post('/api/v1/movements')
        .set(bearer(ctx.token))
        .send({
          type: 'out',
          reason: 'casse',
          productId: m.id,
          warehouseId: wh,
          qty: 1,
          unitCost: 3,
        })
        .expect(400);
    });

    it('signing a bon de réception costs the lot at the line price', async () => {
      const m = await seedProduct(ctx, { purchase: 5 });
      await bon('in_', [{ productId: m.id, qty: 10, price: 9 }]);
      expect(await lotsOf(m.id)).toMatchObject([
        { origin: 'purchase', qty_remaining: 10, unit_cost: '9.0000' },
      ]);
    });

    it('a bon de réception line without a price is costed from avgCost; with a price at that price', async () => {
      const m = await seedProduct(ctx, { purchase: 5 });
      await stockIn(ctx, m.id, 10, 10);
      await stockIn(ctx, m.id, 10, 15); // level avgCost 12.5
      await bon('in_', [{ productId: m.id, qty: 4, price: 0 }]);
      await bon('in_', [{ productId: m.id, qty: 3, price: 9 }]);
      const lots = (await lotsOf(m.id)).slice(-2);
      expect(lots[0]).toMatchObject({ qty_received: 4, unit_cost: '12.5000' });
      expect(lots[1]).toMatchObject({ qty_received: 3, unit_cost: '9.0000' });
    });

    it('signing a BL stores the line price on the movement', async () => {
      const m = await seedProduct(ctx, { purchase: 10, stock: [{ warehouseId: wh, qty: 50 }] });
      const b = await bon('out', [{ productId: m.id, qty: 5, price: 25 }]);
      expect(await movementsOf(m.id, b.number)).toMatchObject([
        { unit_price: '25.0000', unit_cost: '10.0000' },
      ]);
    });

    it('two lines of the same product each get their own movement and price', async () => {
      const m = await seedProduct(ctx, { purchase: 10, stock: [{ warehouseId: wh, qty: 50 }] });
      const b = await bon('out', [
        { productId: m.id, qty: 5, price: 25 },
        { productId: m.id, qty: 3, price: 30 },
      ]);
      const mvs = await movementsOf(m.id, b.number);
      expect(mvs.map((x) => x.unit_price).sort()).toEqual(['25.0000', '30.0000']);
      const consumed = await Promise.all(mvs.map((x) => consumptionsOf(x.id)));
      expect(consumed.flat().reduce((a, c) => a + c.qty, 0)).toBe(8);
      expect(await invariantViolations([m.id])).toEqual([]);
    });

    describe('returns', () => {
      const giveBack = (blId: string, lineId: string, qty: number) =>
        api(app)
          .post(`/api/v1/delivery-notes/${blId}/return`)
          .set(bearer(ctx.token))
          .send({ lines: [{ lineId, qty }] })
          .expect(201);

      it('a return re-enters stock at the cost the sale consumed', async () => {
        const m = await seedProduct(ctx, { purchase: 10, stock: [{ warehouseId: wh, qty: 20 }] });
        await stockIn(ctx, m.id, 20, 30); // avg cost drifts to 20, sale still consumes the @10 lot
        const bl = await bon('out', [{ productId: m.id, qty: 10, price: 40 }]);
        const rt = await giveBack(bl.id, bl.lines[0]!.id, 4);
        const lots = await lotsOf(m.id);
        expect(lots.at(-1)).toMatchObject({
          origin: 'return',
          qty_received: 4,
          qty_remaining: 4,
          unit_cost: '10.0000',
        });
        expect(await movementsOf(m.id, rt.body.number)).toMatchObject([
          { unit_price: '40.0000', reason: 'retour' },
        ]);
        expect(await invariantViolations([m.id])).toEqual([]);
      });

      it('return of a pre-migration sale falls back to the average cost', async () => {
        const m = await seedProduct(ctx, { purchase: 10, stock: [{ warehouseId: wh, qty: 20 }] });
        const bl = await bon('out', [{ productId: m.id, qty: 10, price: 40 }]);
        await testDb
          .updateTable('app.movements')
          .set({ unit_cost: null })
          .where('ref', '=', bl.number)
          .execute();
        await giveBack(bl.id, bl.lines[0]!.id, 4);
        expect((await lotsOf(m.id)).at(-1)).toMatchObject({
          origin: 'return',
          unit_cost: '10.0000', // level avgCost of the remaining @10 lots
        });
      });
    });

    it('POS stores the price excluding VAT', async () => {
      const m = await seedProduct(ctx, { purchase: 10, stock: [{ warehouseId: wh, qty: 5 }] });
      const mv = await sellViaPos(ctx, m.id, { qty: 1, priceHt: 20 }); // seeded vat 20 → priceTtc 24
      expect(mv.unit_price).toBe('20.0000');
    });

    it('POS vat 0 keeps the price as is', async () => {
      const m = await seedProduct(ctx, { purchase: 10, stock: [{ warehouseId: wh, qty: 5 }] });
      await testDb.updateTable('app.products').set({ vat: 0 }).where('id', '=', m.id).execute();
      const mv = await sellViaPos(ctx, m.id, { qty: 1, priceHt: 24 });
      expect(mv.unit_price).toBe('24.0000');
    });

    it('POS prorates the ticket discount into the price excluding VAT', async () => {
      const m = await seedProduct(ctx, { purchase: 10, stock: [{ warehouseId: wh, qty: 5 }] });
      const mv = await sellViaPos(ctx, m.id, { qty: 1, priceHt: 20, discount: 2.4 }); // 24 TTC − 10%
      expect(mv.unit_price).toBe('18.0000');
    });

    it('POS discount proration with vat 0', async () => {
      const m = await seedProduct(ctx, { purchase: 10, stock: [{ warehouseId: wh, qty: 5 }] });
      await testDb.updateTable('app.products').set({ vat: 0 }).where('id', '=', m.id).execute();
      const mv = await sellViaPos(ctx, m.id, { qty: 1, priceHt: 24, discount: 2.4 });
      expect(mv.unit_price).toBe('21.6000');
    });
  });

  describe('lots API', () => {
    let lp: { id: string };
    let otherToken: string;
    let cashierToken: string;
    let lotB: string;
    const get = (path: string, token = ctx.token) => api(app).get(`/api/v1${path}`).set(bearer(token));
    const patch = (path: string, token = ctx.token) =>
      api(app).patch(`/api/v1${path}`).set(bearer(token));

    beforeAll(async () => {
      lp = await seedProduct(ctx, { purchase: 10, stock: [{ warehouseId: ctx.warehouseId, qty: 60 }] });
      await stockIn(ctx, lp.id, 100, 14);
      await sellViaPos(ctx, lp.id, { qty: 50, priceHt: 20 });
      await sellViaPos(ctx, lp.id, { qty: 30, priceHt: 20 });
      lotB = (await lotsOf(lp.id))[1]!.id;
      cashierToken = (await login(app, 'cashier')).accessToken;
      await createTenant({
        name: 'Lots Rival',
        ice: '888888888888888',
        moduleId: 'products',
        email: 'lots-rival@example.ma',
      });
      otherToken = (await login(app, 'lots-rival@example.ma')).accessToken;
    });

    it('lists lots with bought, left, cost and gain', async () => {
      const body = (await get(`/products/${lp.id}/lots`).expect(200)).body;
      expect(body).toMatchObject({ productId: lp.id, onHand: 80, stockValue: 1120 }); // 80 x 14
      expect(body.lots[0]).toMatchObject({
        qtyReceived: 60, qtyRemaining: 0, unitCost: 10, soldQty: 60, revenue: 1200, cogs: 600, gain: 600, lostQty: 0,
      });
      expect(body.lots[1]).toMatchObject({
        id: lotB, qtyReceived: 100, qtyRemaining: 80, unitCost: 14, soldQty: 20, revenue: 400, cogs: 280, gain: 120,
        warehouseId: ctx.warehouseId, origin: 'purchase',
      });
    });

    it('is not shadowed by the products controller routes', async () => {
      expect((await get(`/products/${lp.id}`).expect(200)).body).toMatchObject({ id: lp.id });
      expect((await get(`/products/${lp.id}/lots`).expect(200)).body.lots).toBeInstanceOf(Array);
    });

    it('returns emptied lots by default and hides them with includeEmpty=false; totals stay whole', async () => {
      expect((await get(`/products/${lp.id}/lots`)).body.lots).toHaveLength(2);
      const hidden = (await get(`/products/${lp.id}/lots?includeEmpty=false`)).body;
      expect(hidden.lots).toHaveLength(1);
      expect(hidden).toMatchObject({ onHand: 80, stockValue: 1120 });
      await get(`/products/${lp.id}/lots?includeEmpty=maybe`).expect(400);
    });

    it('filters by warehouse', async () => {
      const other = await testDb.selectFrom('app.warehouses').select('id').where('id', '<>', ctx.warehouseId).executeTakeFirstOrThrow();
      const body = (await get(`/products/${lp.id}/lots?warehouseId=${other.id}`).expect(200)).body;
      expect(body).toMatchObject({ onHand: 0, stockValue: 0, lots: [] });
    });

    it('counts breakage-style outflows as lostQty, not sales', async () => {
      const m = await seedProduct(ctx, { purchase: 10, stock: [{ warehouseId: ctx.warehouseId, qty: 10 }] });
      await applyInventoryCount(ctx, m.id, 7); // ajustement -3, no unit_price
      const lot = (await get(`/products/${m.id}/lots`).expect(200)).body.lots[0];
      expect(lot).toMatchObject({ qtyRemaining: 7, soldQty: 0, revenue: 0, cogs: 0, gain: 0, lostQty: 3 });
    });

    it('requires products.edit to change a cost and isolates tenants', async () => {
      await patch(`/stock-lots/${lotB}`, cashierToken).send({ unitCost: 1 }).expect(403);
      await get(`/products/${lp.id}/lots`, otherToken).expect(404);
      await patch(`/stock-lots/${lotB}`, otherToken).send({ unitCost: 1 }).expect(404);
      expect((await lotsOf(lp.id))[1]!.unit_cost).toBe('14.0000');
    });

    it('hides costs from roles without products.viewPurchasePrice', async () => {
      // Intentional change: cashier used to read lots with products.view alone.
      await get(`/products/${lp.id}/lots`, cashierToken).expect(403);
      await get(`/products/${lp.id}/lots`, (await login(app, 'stockkeeper')).accessToken).expect(403);
      await get(`/products/${lp.id}/lots`, (await login(app, 'manager')).accessToken).expect(200);
      await patch(`/stock-lots/${lotB}`, (await login(app, 'stockkeeper')).accessToken)
        .send({ unitCost: 14 })
        .expect(403);
    });

    it('validates the body and 404s on an unknown lot', async () => {
      await patch(`/stock-lots/${lotB}`).send({ unitCost: -1 }).expect(400);
      await patch(`/stock-lots/${lotB}`).send({ unitCost: 10_000_000 }).expect(400);
      await patch('/stock-lots/nope').send({ unitCost: 1 }).expect(404);
    });

    it('editing a lot cost changes future sales only, avgCost and activity follow', async () => {
      const res = await patch(`/stock-lots/${lotB}`).send({ unitCost: 15 }).expect(200);
      expect(res.body).toMatchObject({ id: lotB, unitCost: 15, cogs: 280 });
      const lots = (await get(`/products/${lp.id}/lots?includeEmpty=true`)).body.lots;
      expect(lots[1]).toMatchObject({ unitCost: 15, cogs: 280 }); // history unchanged
      expect(await avgCostOf(lp.id, ctx.warehouseId)).toBe(15);
      const act = await testDb
        .selectFrom('app.activities')
        .select('desc')
        .where('action', '=', 'lot.cost')
        .executeTakeFirstOrThrow();
      expect(act.desc).toMatch(/14.*15/);
      const mv = await sellViaPos(ctx, lp.id, { qty: 10, priceHt: 20 });
      expect(mv.unit_cost).toBe('15.0000');
      expect(await invariantViolations([lp.id])).toEqual([]);
    });
  });
  describe('reports: margins and stock value from lots', () => {
    let rp: { id: string };
    let wh2: string;
    const get = (path: string) => api(app).get(`/api/v1${path}`).set(bearer(ctx.token)).expect(200);
    const rowOf = async (id: string) =>
      ((await get('/reports/margins?days=30')).body.rows as { product: { id: string }; margin: number }[]).find(
        (r) => r.product.id === id,
      );
    const totalValue = async (): Promise<number> => (await get('/reports/value')).body.total.value;
    const lotsValue = async (): Promise<number> => {
      const r = await testDb
        .selectFrom('app.stock_lots as l')
        .innerJoin('app.products as p', 'p.id', 'l.product_id')
        .select(sql<string>`coalesce(sum(l.qty_remaining * l.unit_cost), 0)`.as('v'))
        .where('p.deletedAt', 'is', null)
        .executeTakeFirstOrThrow();
      return Math.round(Number(r.v) * 100) / 100;
    };

    beforeAll(async () => {
      wh2 = (
        await testDb.selectFrom('app.warehouses').select('id').where('id', '<>', ctx.warehouseId).executeTakeFirstOrThrow()
      ).id;
      rp = await seedProduct(ctx, { purchase: 10, stock: [{ warehouseId: ctx.warehouseId, qty: 60 }] });
      await stockIn(ctx, rp.id, 100, 14);
      await sellViaPos(ctx, rp.id, { qty: 50, priceHt: 20 });
      await sellViaPos(ctx, rp.id, { qty: 30, priceHt: 20 });
    });

    it('margin uses the cost of the lots actually consumed', async () => {
      expect(await rowOf(rp.id)).toMatchObject({
        qtySold: 80, revenue: 1600, cogs: 880, margin: 720, marginPct: 45, lossQty: 0, lossCost: 0,
      });
    });

    it('a custom selling price changes the margin of that sale only', async () => {
      await sellViaPos(ctx, rp.id, { qty: 10, priceHt: 12 }); // below cost 14
      expect(await rowOf(rp.id)).toMatchObject({ qtySold: 90, revenue: 1720, cogs: 1020, margin: 700, marginPct: 40.7 });
    });

    it('a customer return reduces revenue and cost', async () => {
      const m = await seedProduct(ctx, { purchase: 10, stock: [{ warehouseId: ctx.warehouseId, qty: 20 }] });
      const customerId = (await testDb.selectFrom('app.customers').select('id').executeTakeFirstOrThrow()).id;
      const bl = await api(app)
        .post('/api/v1/delivery-notes')
        .set(bearer(ctx.token))
        .send({ type: 'out', customerId, lines: [{ productId: m.id, label: 'x', ordered: 10, sent: 10, unitPrice: 20 }] })
        .expect(201);
      await api(app).post(`/api/v1/delivery-notes/${bl.body.id}/sign`).set(bearer(ctx.token)).send({}).expect(204);
      expect(await rowOf(m.id)).toMatchObject({ qtySold: 10, revenue: 200, cogs: 100 });
      await api(app)
        .post(`/api/v1/delivery-notes/${bl.body.id}/return`)
        .set(bearer(ctx.token))
        .send({ lines: [{ lineId: bl.body.lines[0].id, qty: 4 }] })
        .expect(201);
      expect(await rowOf(m.id)).toMatchObject({ qtySold: 6, revenue: 120, cogs: 60, margin: 60, marginPct: 50 });
    });

    it('breakage is a loss, not a negative margin', async () => {
      const before = (await rowOf(rp.id))!;
      const total0 = (await get('/reports/margins?days=30')).body.total.lossCost as number;
      await api(app)
        .post('/api/v1/movements')
        .set(bearer(ctx.token))
        .send({ type: 'out', reason: 'casse', productId: rp.id, warehouseId: ctx.warehouseId, qty: 2 })
        .expect(201);
      const body = (await get('/reports/margins?days=30')).body;
      const row = body.rows.find((r: { product: { id: string } }) => r.product.id === rp.id);
      expect(row).toMatchObject({ margin: before.margin, qtySold: 90, lossQty: 2, lossCost: 28 }); // 2 x 14
      expect(body.total.lossCost).toBeCloseTo(total0 + 28, 2);
    });

    it('a sale-reason movement without price counts as a sale with zero revenue, never as a loss', async () => {
      const m = await seedProduct(ctx, { purchase: 10, stock: [{ warehouseId: ctx.warehouseId, qty: 20 }] });
      await api(app)
        .post('/api/v1/movements')
        .set(bearer(ctx.token))
        .send({ type: 'out', reason: 'vente', productId: m.id, warehouseId: ctx.warehouseId, qty: 5 })
        .expect(201);
      expect(await rowOf(m.id)).toMatchObject({
        qtySold: 5, revenue: 0, cogs: 50, margin: -50, marginPct: null, lossQty: 0, lossCost: 0,
      });
    });

    it('stock value is the sum of what is left in each lot', async () => {
      const v0 = await totalValue();
      expect(v0).toBe(await lotsValue());
      const m = await seedProduct(ctx, { purchase: 99 }); // catalogue price must not matter
      await stockIn(ctx, m.id, 10, 3);
      expect(await totalValue()).toBeCloseTo(v0 + 30, 2);
      expect(await totalValue()).toBe(await lotsValue());
    });

    it('a transfer is neither a sale nor a loss and keeps total stock value', async () => {
      const t = await seedProduct(ctx, { purchase: 10, stock: [{ warehouseId: ctx.warehouseId, qty: 30 }] });
      const v0 = await totalValue();
      await api(app)
        .post('/api/v1/movements')
        .set(bearer(ctx.token))
        .send({ type: 'transfer', reason: 'transfert', productId: t.id, warehouseId: ctx.warehouseId, toWarehouseId: wh2, qty: 30 })
        .expect(201);
      expect(await totalValue()).toBe(v0);
      expect(await rowOf(t.id)).toBeUndefined(); // no sale, no loss, no row
    });

    it('lots API and margins classify the same movements the same way', async () => {
      const m = await seedProduct(ctx, { purchase: 10, stock: [{ warehouseId: ctx.warehouseId, qty: 10 }] });
      await stockIn(ctx, m.id, 10, 14);
      const out = (reason: string, qty: number) =>
        api(app)
          .post('/api/v1/movements')
          .set(bearer(ctx.token))
          .send({ type: 'out', reason, productId: m.id, warehouseId: ctx.warehouseId, qty })
          .expect(201);
      await sellViaPos(ctx, m.id, { qty: 4, priceHt: 20 }); // priced sale, 4@10
      await out('vente', 2); // priceless sale, 2@10
      await out('casse', 1); // loss, 1@10
      await out('achat', 2); // odd manual out: priceless, not a sale → loss, 2@10
      const customerId = (await testDb.selectFrom('app.customers').select('id').executeTakeFirstOrThrow()).id;
      const bl = await api(app)
        .post('/api/v1/delivery-notes')
        .set(bearer(ctx.token))
        .send({ type: 'out', customerId, lines: [{ productId: m.id, label: 'x', ordered: 3, sent: 3, unitPrice: 25 }] })
        .expect(201);
      await api(app).post(`/api/v1/delivery-notes/${bl.body.id}/sign`).set(bearer(ctx.token)).send({}).expect(204);
      await api(app)
        .post(`/api/v1/delivery-notes/${bl.body.id}/return`)
        .set(bearer(ctx.token))
        .send({ lines: [{ lineId: bl.body.lines[0].id, qty: 2 }] })
        .expect(201);

      type Lot = { origin: string; unitCost: number; soldQty: number; cogs: number; lostQty: number };
      const lots = (await get(`/products/${m.id}/lots`)).body.lots as Lot[];
      const row = (await rowOf(m.id)) as unknown as {
        qtySold: number; cogs: number; lossQty: number; lossCost: number;
      };
      const returned = lots.filter((l) => l.origin === 'return');
      const returnQty = 2;
      const returnCost = returned.reduce((s, l) => s + returnQty * l.unitCost, 0);
      const sum = (f: (l: Lot) => number) => lots.reduce((s, l) => s + f(l), 0);
      // Lots report gross sales (a return opens a new lot, it does not un-sell the old one); margins net returns out.
      expect(sum((l) => l.soldQty)).toBeCloseTo(row.qtySold + returnQty, 3); // 9 = 7 + 2
      expect(sum((l) => l.cogs)).toBeCloseTo(row.cogs + returnCost, 2); // 98
      expect(sum((l) => l.lostQty)).toBeCloseTo(row.lossQty, 3); // 3 (casse + achat-out)
      expect(sum((l) => l.lostQty * l.unitCost)).toBeCloseTo(row.lossCost, 2); // 30
      expect(row).toMatchObject({ qtySold: 7, lossQty: 3, lossCost: 30 });
    });
  });

  describe('purchase cost visibility', () => {
    let reportsOnlyToken: string;
    let hassanId: string;
    let vp: { id: string };
    const overrides = (o: Record<string, unknown>) =>
      api(app).patch(`/api/v1/admin/users/${hassanId}/overrides`).set(bearer(ctx.token)).send({ overrides: o }).expect(200);
    const hasKey = (v: unknown, key: string): boolean =>
      Array.isArray(v)
        ? v.some((x) => hasKey(x, key))
        : v !== null && typeof v === 'object' && Object.entries(v).some(([k, x]) => k === key || hasKey(x, key));

    beforeAll(async () => {
      vp = await seedProduct(ctx, { purchase: 10, stock: [{ warehouseId: ctx.warehouseId, qty: 20 }] });
      await stockIn(ctx, vp.id, 5, 12);
      hassanId = (await login(app, 'stockkeeper')).userId;
      await overrides({ 'reports.view': true }); // stockkeeper + reports.view, still no viewPurchasePrice
      reportsOnlyToken = (await login(app, 'stockkeeper')).accessToken;
    });

    afterAll(async () => {
      await overrides({ 'reports.view': 'role' });
    });

    it('movements hide unitCost from roles without products.viewPurchasePrice', async () => {
      const cashier = (await login(app, 'cashier')).accessToken;
      const list = (await api(app).get(`/api/v1/movements?productId=${vp.id}`).set(bearer(cashier)).expect(200)).body;
      expect(list.items.length).toBeGreaterThan(0);
      expect(hasKey(list, 'unitCost')).toBe(false);
      expect(list.items[0]).toHaveProperty('qty');
      const posted = await api(app)
        .post('/api/v1/movements')
        .set(bearer(cashier))
        .send({ type: 'out', reason: 'casse', productId: vp.id, warehouseId: ctx.warehouseId, qty: 1 })
        .expect(201);
      expect(posted.body).toHaveProperty('id');
      expect(hasKey(posted.body, 'unitCost')).toBe(false);
    });

    it('movements keep unitCost for roles with products.viewPurchasePrice', async () => {
      const manager = (await login(app, 'manager')).accessToken;
      const list = (await api(app).get(`/api/v1/movements?productId=${vp.id}&type=in`).set(bearer(manager)).expect(200)).body;
      expect(list.items.find((i: { qty: number }) => i.qty === 5)).toMatchObject({ unitCost: '12.0000' });
    });

    it('reports strip purchase cost for reports.view holders without the capability', async () => {
      const top = (await api(app).get('/api/v1/reports/top?days=30').set(bearer(reportsOnlyToken)).expect(200)).body;
      expect(hasKey(top, 'unitCost')).toBe(false);
      const low = (await api(app).get('/api/v1/reports/low-stock').set(bearer(reportsOnlyToken)).expect(200)).body;
      expect(hasKey(low, 'purchase')).toBe(false);
      const lowOwner = (await api(app).get('/api/v1/reports/low-stock').set(bearer(ctx.token)).expect(200)).body;
      if ((lowOwner as unknown[]).length > 0) expect(hasKey(lowOwner, 'purchase')).toBe(true);
    });

    it('margins require reports.view and products.viewPurchasePrice; value stays reports.view', async () => {
      await api(app).get('/api/v1/reports/margins?days=30').set(bearer(reportsOnlyToken)).expect(403);
      await api(app).get('/api/v1/reports/value').set(bearer(reportsOnlyToken)).expect(200);
      await api(app).get('/api/v1/reports/margins?days=30').set(bearer((await login(app, 'manager')).accessToken)).expect(200);
      await api(app).get('/api/v1/reports/margins?days=30').set(bearer(ctx.token)).expect(200);
      await api(app).get('/api/v1/reports/margins?days=30').set(bearer((await login(app, 'cashier')).accessToken)).expect(403);
    });
  });
});
