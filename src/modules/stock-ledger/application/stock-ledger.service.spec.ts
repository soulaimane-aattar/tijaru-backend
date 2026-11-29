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
    purchase?: number;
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
                ? { numUpdatedRows: script.updated ?? 1n }
                : table === 'app.products'
                  ? { purchase: script.purchase ?? 0 }
                  : script.existing;
          }
          if (name === 'executeTakeFirstOrThrow')
            return async () => ({ id: 'm1', ...(call.args.values as object) });
          if (name === 'execute') return async () => [];
          return (...a: unknown[]) => {
            if (name === 'values') call.args.values = a[0];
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

  it('creates stock row with unitCost as avgCost when missing on positive delta', async () => {
    const { svc, calls } = setup();
    await svc.post(
      basePost({ lines: [{ productId: PID, warehouseId: WH, delta: 4, unitCost: 3 }] }),
    );

    const [ins] = find(calls, 'insert', 'app.stock_levels');
    expect(ins!.args.values).toMatchObject({
      productId: PID,
      warehouseId: WH,
      businessId: BID,
      qty: 4,
      avgCost: 3,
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

  it('updates avgCost using weighted average on positive delta with unitCost', async () => {
    const { svc, calls } = setup({ existing: { qty: 10, avgCost: 5 } });
    await svc.post(
      basePost({ lines: [{ productId: PID, warehouseId: WH, delta: 10, unitCost: 10 }] }),
    );

    const [ins] = find(calls, 'insert', 'app.stock_levels');
    expect(qtyDelta(ins!.args.conflict)).toBe(10);
    expect(ins!.args.conflict).toMatchObject({ avgCost: 7.5 });
  });

  it('leaves avgCost untouched on negative delta', async () => {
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

    it('opens no lot on a decrement; transfer opens one at the destination', async () => {
      const out = setup();
      await out.svc.post(
        basePost({
          type: 'out',
          reason: 'vente',
          lines: [{ productId: PID, warehouseId: WH, delta: -2 }],
        }),
      );
      expect(lotOf(out.calls)).toHaveLength(0);

      // Task 5: dest lot will take the consumed source lots' cost.
      // Today the destination lot is costed from the destination level's own avgCost...
      const t = setup({ existing: { qty: 1, avgCost: 6 }, purchase: 9 });
      const transfer = basePost({
        type: 'transfer',
        reason: 'transfert',
        toWarehouseId: WH2,
        lines: [{ productId: PID, warehouseId: WH, delta: -3 }],
      });
      await t.svc.post(transfer);
      expect(lotOf(t.calls)).toMatchObject([{ warehouse_id: WH2, qty_received: 3, unit_cost: 6 }]);

      // ...or, with no destination level yet, from products.purchase (not the source's cost).
      const u = setup({ purchase: 9 });
      await u.svc.post(transfer);
      expect(lotOf(u.calls)).toMatchObject([{ warehouse_id: WH2, unit_cost: 9 }]);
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
