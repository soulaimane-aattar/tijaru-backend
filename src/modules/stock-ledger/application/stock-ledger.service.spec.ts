import { ConflictError, ValidationError } from '../../../common/errors';
import type { LedgerPost } from '../domain/stock-ledger.types';

import { StockLedgerService } from './stock-ledger.service';

const PID = 'p1';
const WH = 'wh1';
const WH2 = 'wh2';
const BID = 'biz1';
const UID = 'user1';

type Call = { op: string; table: string; args: Record<string, unknown> };

/**
 * Recording fake of the Kysely builder: every chained method returns the same proxy, builder
 * callbacks (`set(eb => …)`, `onConflict(oc => …)`) are executed with tiny stand-ins so the
 * resulting values can be asserted, and `execute*` resolves from the scripted `existing` / `updated`.
 */
const setup = (
  script: {
    existing?: { qty: number; avgCost: number } | undefined;
    updated?: bigint;
    lotUpdated?: bigint;
    purchase?: number;
    lots?: {
      id: string;
      qty_remaining: number;
      unit_cost: number;
      received_at?: Date;
      batch?: string;
    }[];
  } = {},
) => {
  const calls: Call[] = [];
  const eb = (a: string, op: string, b: unknown) => ({ a, op, b });
  const q = {
    selectFrom: (table: string) => chain('select', table),
    insertInto: (table: string) => chain('insert', table),
    updateTable: (table: string) => chain('update', table),
  };
  function chain(op: string, table: string) {
    const call: Call = { op, table, args: {} };
    calls.push(call);
    const p: unknown = new Proxy(
      {},
      {
        get: (_t, name: string) => {
          if (name === 'executeTakeFirst') {
            return async () =>
              op === 'update'
                ? {
                    numUpdatedRows:
                      table === 'app.stock_lots'
                        ? (script.lotUpdated ?? 1n)
                        : (script.updated ?? 1n),
                  }
                : table === 'app.products'
                  ? { purchase: script.purchase ?? 0 }
                  : script.existing;
          }
          if (name === 'executeTakeFirstOrThrow')
            return async () => ({ id: 'm1', ...(call.args.values as object) });
          if (name === 'execute')
            return async () =>
              op === 'select' && table === 'app.stock_lots'
                ? (script.lots ?? [{ id: 'lot1', qty_remaining: 1000, unit_cost: 1 }])
                : [];
          return (...a: unknown[]) => {
            if (name === 'values') call.args.values = a[0];
            if (name === 'orderBy') ((call.args.orderBy ??= []) as unknown[]).push(a[0]);
            if (name === 'where') ((call.args.where ??= []) as unknown[]).push(a);
            if (name === 'set')
              call.args.set =
                typeof a[0] === 'function' ? (a[0] as (e: typeof eb) => unknown)(eb) : a[0];
            if (name === 'onConflict') {
              (a[0] as (oc: unknown) => unknown)({
                columns: () => ({
                  doUpdateSet: (f: (e: typeof eb) => unknown) => (call.args.conflict = f(eb)),
                }),
              });
            }
            return p;
          };
        },
      },
    );
    return p;
  }
  const db = { tx: jest.fn(async (fn: (q: unknown) => unknown) => fn(q)) };
  const svc = new StockLedgerService(db as never);
  return { svc, calls, db };
};

const basePost = (over: Partial<LedgerPost> = {}): LedgerPost => ({
  businessId: BID,
  userId: UID,
  type: 'in',
  reason: 'achat',
  lines: [{ productId: PID, warehouseId: WH, delta: 5 }],
  ...over,
});

/** Delta bound in a `roundedSum(column, delta)` expression (round((col + $delta)::numeric, 3)). */
const deltaOf = (expr: unknown): unknown => {
  const node = (
    expr as { toOperationNode(): { parameters: { value?: unknown }[] } }
  ).toOperationNode();
  return node.parameters[1]?.value;
};
const qtyDelta = (args: unknown): unknown => deltaOf((args as { qty: unknown }).qty);

const find = (calls: Call[], op: string, table: string) =>
  calls.filter((c) => c.op === op && c.table === table);

describe('StockLedgerService.post', () => {
  it('increments stock and emits Movement on type=in, inside db.tx', async () => {
    const { svc, calls, db } = setup({ existing: { qty: 3, avgCost: 2 } });

    const result = await svc.post(basePost());

    expect(db.tx).toHaveBeenCalledTimes(1);
    expect(find(calls, 'select', 'app.stock_levels')).toHaveLength(1);
    const [ins] = find(calls, 'insert', 'app.stock_levels');
    expect(qtyDelta(ins!.args.conflict)).toBe(5);
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({
      productId: PID,
      warehouseId: WH,
      qty: 5,
      type: 'in',
      businessId: BID,
    });
  });

  it('rejects out when qty < |delta| (conditional update matches 0 rows)', async () => {
    const { svc } = setup({ updated: 0n });
    const post = () =>
      svc.post(
        basePost({
          type: 'out',
          reason: 'vente',
          lines: [{ productId: PID, warehouseId: WH, delta: -2 }],
        }),
      );

    await expect(post()).rejects.toBeInstanceOf(ConflictError);
    await expect(post()).rejects.toMatchObject({
      response: expect.objectContaining({ title: 'insufficient_stock' }),
    });
  });

  it('creates the stock row with a rounded qty when missing on positive delta', async () => {
    const { svc, calls } = setup();
    await svc.post(
      basePost({ lines: [{ productId: PID, warehouseId: WH, delta: 0.1 + 0.2, unitCost: 3 }] }),
    );

    const [ins] = find(calls, 'insert', 'app.stock_levels');
    expect(ins!.args.values).toMatchObject({
      productId: PID,
      warehouseId: WH,
      businessId: BID,
      qty: 0.3,
    });
  });

  it('for transfer: decrements source and increments toWarehouseId', async () => {
    const { svc, calls } = setup();
    const result = await svc.post(
      basePost({
        type: 'transfer',
        reason: 'transfert',
        toWarehouseId: WH2,
        lines: [{ productId: PID, warehouseId: WH, delta: -3 }],
      }),
    );

    const [upd] = find(calls, 'update', 'app.stock_levels');
    expect(qtyDelta(upd!.args.set)).toBe(-3);
    const [ins] = find(calls, 'insert', 'app.stock_levels');
    expect(ins!.args.values).toMatchObject({ warehouseId: WH2, qty: 3 });
    expect(result[0]).toMatchObject({ toWarehouseId: WH2 });
  });

  /** avgCost writes: the post-line recompute from the level's lots (no arithmetic in the upsert). */
  const avgCostRefreshes = (calls: Call[]) =>
    find(calls, 'update', 'app.stock_levels').filter(
      (c) => (c.args.set as Record<string, unknown> | undefined)?.avgCost !== undefined,
    );

  it('recomputes avgCost from the lots after every line, in or out', async () => {
    const inn = setup({ existing: { qty: 10, avgCost: 5 } });
    await inn.svc.post(
      basePost({ lines: [{ productId: PID, warehouseId: WH, delta: 10, unitCost: 10 }] }),
    );
    const [ins] = find(inn.calls, 'insert', 'app.stock_levels');
    expect(qtyDelta(ins!.args.conflict)).toBe(10);
    expect(ins!.args.conflict).not.toHaveProperty('avgCost');
    const [refresh] = avgCostRefreshes(inn.calls);
    expect(refresh!.args.where).toEqual(
      expect.arrayContaining([
        ['productId', '=', PID],
        ['warehouseId', '=', WH],
        ['businessId', '=', BID],
      ]),
    );

    const out = setup();
    await out.svc.post(
      basePost({
        type: 'out',
        reason: 'vente',
        lines: [{ productId: PID, warehouseId: WH, delta: -2 }],
      }),
    );
    expect(avgCostRefreshes(out.calls)).toHaveLength(1);

    const t = setup();
    await t.svc.post(
      basePost({
        type: 'transfer',
        reason: 'transfert',
        toWarehouseId: WH2,
        lines: [{ productId: PID, warehouseId: WH, delta: -3 }],
      }),
    );
    const refreshed = avgCostRefreshes(t.calls).map((c) => c.args.where);
    expect(refreshed).toHaveLength(2);
    expect(refreshed[0]).toEqual(expect.arrayContaining([['warehouseId', '=', WH]]));
    expect(refreshed[1]).toEqual(expect.arrayContaining([['warehouseId', '=', WH2]]));
  });

  it('decrements the level conditionally on negative delta (the stock guard)', async () => {
    const { svc, calls } = setup();
    await svc.post(
      basePost({
        type: 'out',
        reason: 'vente',
        lines: [{ productId: PID, warehouseId: WH, delta: -2 }],
      }),
    );

    expect(find(calls, 'insert', 'app.stock_levels')).toHaveLength(0);
    const [upd] = find(calls, 'update', 'app.stock_levels');
    expect(qtyDelta(upd!.args.set)).toBe(-2);
    expect(upd!.args.where).toContainEqual(['qty', '>=', 2]);
  });

  it('rejects transfer without toWarehouseId', async () => {
    const { svc } = setup();
    const post = () =>
      svc.post(
        basePost({
          type: 'transfer',
          reason: 'transfert',
          lines: [{ productId: PID, warehouseId: WH, delta: -5 }],
        }),
      );

    await expect(post()).rejects.toBeInstanceOf(ValidationError);
    await expect(post()).rejects.toMatchObject({
      response: expect.objectContaining({ title: 'transfer_missing_destination' }),
    });
  });

  it('rejects a transfer with more than one line before touching anything', async () => {
    const { svc, db } = setup();
    const post = () =>
      svc.post(
        basePost({
          type: 'transfer',
          reason: 'transfert',
          toWarehouseId: 'wh2',
          lines: [
            { productId: PID, warehouseId: WH, delta: -1 },
            { productId: PID, warehouseId: 'wh3', delta: -1 },
          ],
        }),
      );
    await expect(post()).rejects.toMatchObject({
      response: expect.objectContaining({ title: 'transfer_single_line_only' }),
    });
    expect(db.tx).not.toHaveBeenCalled();
  });

  describe('consumes lots FIFO on every decrease', () => {
    const out = (delta: number, over: Partial<LedgerPost> = {}) =>
      basePost({
        type: 'out',
        reason: 'vente',
        lines: [{ productId: PID, warehouseId: WH, delta, unitPrice: 20 }],
        ...over,
      });
    const lots = [
      { id: 'a', qty_remaining: 10, unit_cost: 10 },
      { id: 'b', qty_remaining: 100, unit_cost: 14 },
    ];

    it('decrements the oldest lots with guarded updates and records one consumption per slice', async () => {
      const { svc, calls } = setup({ lots });
      const [m] = await svc.post(out(-30));

      const lotUpdates = find(calls, 'update', 'app.stock_lots');
      expect(lotUpdates.map((c) => c.args.where)).toEqual([
        [
          ['id', '=', 'a'],
          ['business_id', '=', BID],
          ['qty_remaining', '>=', 10],
        ],
        [
          ['id', '=', 'b'],
          ['business_id', '=', BID],
          ['qty_remaining', '>=', 20],
        ],
      ]);
      expect(
        lotUpdates.map((c) => deltaOf((c.args.set as { qty_remaining: unknown }).qty_remaining)),
      ).toEqual([-10, -20]);
      const [cons] = find(calls, 'insert', 'app.lot_consumptions');
      expect(cons!.args.values).toMatchObject([
        { lot_id: 'a', qty: 10, unit_cost: 10, movement_id: m!.id, business_id: BID },
        { lot_id: 'b', qty: 20, unit_cost: 14, movement_id: m!.id, business_id: BID },
      ]);
      expect(m).toMatchObject({ unitCost: 12.6667, unitPrice: 20 });
    });

    it('locks the level row before the lots', async () => {
      const { svc, calls } = setup({ lots });
      await svc.post(out(-1));
      const level = calls.findIndex((c) => c.op === 'update' && c.table === 'app.stock_levels');
      const lotSelect = calls.findIndex((c) => c.op === 'select' && c.table === 'app.stock_lots');
      expect(level).toBeGreaterThanOrEqual(0);
      expect(lotSelect).toBeGreaterThan(level);
    });

    it('fails with lot_mismatch when lots cannot cover the quantity', async () => {
      const { svc, calls } = setup({ lots: [{ id: 'a', qty_remaining: 1, unit_cost: 10 }] });
      await expect(svc.post(out(-2))).rejects.toMatchObject({
        response: expect.objectContaining({ title: 'lot_mismatch' }),
      });
      expect(find(calls, 'update', 'app.stock_lots')).toHaveLength(0);
      expect(find(calls, 'insert', 'app.movements')).toHaveLength(0);
    });

    it('fails with lot_mismatch when a lot decrement matches no row', async () => {
      const { svc } = setup({
        lots: [{ id: 'a', qty_remaining: 5, unit_cost: 10 }],
        lotUpdated: 0n,
      });
      await expect(svc.post(out(-2))).rejects.toMatchObject({
        response: expect.objectContaining({ title: 'lot_mismatch' }),
      });
    });

    it('transfer: consumes at the source, movement carries the consumed cost and no price', async () => {
      const { svc, calls } = setup({ lots });
      const [m] = await svc.post(
        out(-15, { type: 'transfer', reason: 'transfert', toWarehouseId: WH2 }),
      );
      expect(find(calls, 'insert', 'app.lot_consumptions')).toHaveLength(1);
      expect(m).toMatchObject({ unitCost: 11.3333, unitPrice: null }); // (10×10+5×14)/15
    });
  });

  describe('opens a lot on every increase', () => {
    const lotOf = (calls: Call[]) =>
      find(calls, 'insert', 'app.stock_lots').map((c) => c.args.values);

    it('uses line.unitCost and maps reason achat to purchase', async () => {
      const { svc, calls } = setup({ existing: { qty: 3, avgCost: 2 }, purchase: 9 });
      const [m] = await svc.post(
        basePost({ lines: [{ productId: PID, warehouseId: WH, delta: 5, unitCost: 4 }] }),
      );
      expect(lotOf(calls)).toMatchObject([
        {
          origin: 'purchase',
          qty_received: 5,
          qty_remaining: 5,
          unit_cost: 4,
          source_movement_id: expect.any(String),
        },
      ]);
      expect(m).toMatchObject({ unitCost: 4 });
    });

    it('falls back to avgCost when > 0, else products.purchase; retour -> return, other -> adjustment', async () => {
      const a = setup({ existing: { qty: 3, avgCost: 2.5 }, purchase: 9 });
      await a.svc.post(basePost({ reason: 'retour' }));
      expect(lotOf(a.calls)).toMatchObject([{ origin: 'return', unit_cost: 2.5 }]);

      const b = setup({ existing: { qty: 0, avgCost: 0 }, purchase: 9 });
      await b.svc.post(basePost({ reason: 'ajustement' }));
      expect(lotOf(b.calls)).toMatchObject([{ origin: 'adjustment', unit_cost: 9 }]);
    });

    it('opens no lot on a decrement; transfer opens per-slice lots at the destination', async () => {
      const out = setup();
      await out.svc.post(
        basePost({
          type: 'out',
          reason: 'vente',
          lines: [{ productId: PID, warehouseId: WH, delta: -2 }],
        }),
      );
      expect(lotOf(out.calls)).toHaveLength(0);

      // The destination lots are the consumed source slices: same cost, age, batch and expiry.
      const born = new Date('2026-01-02T00:00:00Z');
      const t = setup({
        lots: [
          { id: 'a', qty_remaining: 2, unit_cost: 10, received_at: born, batch: 'B1' },
          { id: 'b', qty_remaining: 9, unit_cost: 14 },
        ],
      });
      await t.svc.post(
        basePost({
          type: 'transfer',
          reason: 'transfert',
          toWarehouseId: WH2,
          lines: [{ productId: PID, warehouseId: WH, delta: -3 }],
        }),
      );
      expect(lotOf(t.calls)).toMatchObject([
        {
          warehouse_id: WH2,
          origin: 'transfer',
          qty_received: 2,
          unit_cost: 10,
          received_at: born,
          batch: 'B1',
        },
        { warehouse_id: WH2, origin: 'transfer', qty_received: 1, unit_cost: 14 },
      ]);
    });

    it('locks both transfer levels in ascending warehouse order, whatever the direction', async () => {
      for (const [from, to] of [
        [WH, WH2],
        [WH2, WH],
      ] as const) {
        const { svc, calls } = setup();
        await svc.post(
          basePost({
            type: 'transfer',
            reason: 'transfert',
            toWarehouseId: to,
            lines: [{ productId: PID, warehouseId: from, delta: -1 }],
          }),
        );
        const [lock] = find(calls, 'select', 'app.stock_levels');
        expect(lock!.args.where).toContainEqual(['warehouseId', 'in', [from, to]]);
        expect(lock!.args.orderBy).toEqual(['warehouseId']);
      }
    });

    it('applies lines in (product, warehouse) order but returns movements in input order', async () => {
      const { svc, calls } = setup();
      const res = await svc.post(
        basePost({
          lines: [
            { productId: PID, warehouseId: WH2, delta: 1, unitCost: 1 },
            { productId: PID, warehouseId: WH, delta: 2, unitCost: 1 },
          ],
        }),
      );
      const applied = find(calls, 'insert', 'app.movements').map(
        (c) => (c.args.values as { warehouseId: string }).warehouseId,
      );
      expect(applied).toEqual([WH, WH2]);
      expect(res.map((m) => m.warehouseId)).toEqual([WH2, WH]);
    });

    it('rounds lot qty like the stock level and skips lots that round to zero', async () => {
      const a = setup({ purchase: 1 });
      await a.svc.post(
        basePost({ lines: [{ productId: PID, warehouseId: WH, delta: 0.1 + 0.2 }] }),
      );
      expect(lotOf(a.calls)).toMatchObject([{ qty_received: 0.3, qty_remaining: 0.3 }]);

      const b = setup({ purchase: 1 });
      await b.svc.post(basePost({ lines: [{ productId: PID, warehouseId: WH, delta: 0.0004 }] }));
      expect(lotOf(b.calls)).toHaveLength(0);
    });
  });
});
