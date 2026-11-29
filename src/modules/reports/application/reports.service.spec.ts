import type { MarginAggregateRow, ReportsRepository, SaleLineRow } from '../domain/reports.repository';

import { ReportsService } from './reports.service';

const line = (customerId: string | null, qty: number): SaleLineRow => ({
  productId: 'p1', productName: 'Avocat', sku: 'AV', unit: 'kg', customerId, customerName: customerId, qty,
});

describe('ReportsService.salesByProduct', () => {
  it('sums qty per product and per customer, biggest first', async () => {
    const repo = { findSaleLinesSince: async () => [line('A', 40), line('B', 60.5), line('A', 10), line(null, 5)] };
    const svc = new ReportsService(repo as unknown as ReportsRepository);
    const [row] = (await svc.salesByProduct({ days: 30 })) as { qty: number; customers: { name: string | null; qty: number }[] }[];
    expect(row?.qty).toBe(115.5);
    expect(row?.customers.map((c) => [c.name, c.qty])).toEqual([['B', 60.5], ['A', 50], [null, 5]]);
  });
});

const agg = (o: Partial<MarginAggregateRow> & { productId: string }): MarginAggregateRow => ({
  productName: o.productId, sku: o.productId, unit: 'kg',
  soldQty: 0, soldRevenue: 0, soldCost: 0, returnQty: 0, returnRevenue: 0, returnCost: 0, lossQty: 0, lossCost: 0,
  ...o,
});
const margins = (rows: MarginAggregateRow[]) =>
  new ReportsService({ findMarginAggregates: async () => rows } as unknown as ReportsRepository).margins({ days: 30 }) as Promise<{
    total: Record<string, number | null>;
    rows: { product: { id: string }; qtySold: number; revenue: number; cogs: number; margin: number; marginPct: number | null; lossQty: number; lossCost: number }[];
  }>;

describe('ReportsService.margins', () => {
  it('computes margin and percentage', async () => {
    const { rows } = await margins([agg({ productId: 'a', soldQty: 80, soldRevenue: 1600, soldCost: 880 })]);
    expect(rows[0]).toMatchObject({ qtySold: 80, revenue: 1600, cogs: 880, margin: 720, marginPct: 45 });
  });

  it('marginPct is null when revenue is zero', async () => {
    const { rows, total } = await margins([agg({ productId: 'a', soldQty: 1, soldRevenue: 0, soldCost: 5 })]);
    expect(rows[0]).toMatchObject({ margin: -5, marginPct: null });
    expect(total.marginPct).toBeNull();
  });

  it('subtracts customer returns', async () => {
    const { rows } = await margins([
      agg({ productId: 'a', soldQty: 10, soldRevenue: 200, soldCost: 100, returnQty: 4, returnRevenue: 80, returnCost: 40 }),
    ]);
    expect(rows[0]).toMatchObject({ qtySold: 6, revenue: 120, cogs: 60, margin: 60, marginPct: 50 });
  });

  it('keeps losses out of the margin and sums them', async () => {
    const { rows, total } = await margins([
      agg({ productId: 'a', soldQty: 10, soldRevenue: 200, soldCost: 100, lossQty: 2, lossCost: 28 }),
      agg({ productId: 'b', lossQty: 1, lossCost: 3.5 }),
    ]);
    expect(rows.find((r) => r.product.id === 'a')).toMatchObject({ margin: 100, lossQty: 2, lossCost: 28 });
    expect(total).toMatchObject({ revenue: 200, cogs: 100, margin: 100, marginPct: 50, lossCost: 31.5 });
  });

  it('orders rows by margin descending and totals them', async () => {
    const { rows, total } = await margins([
      agg({ productId: 'low', soldQty: 1, soldRevenue: 10, soldCost: 9 }),
      agg({ productId: 'high', soldQty: 1, soldRevenue: 100, soldCost: 10 }),
      agg({ productId: 'neg', soldQty: 1, soldRevenue: 5, soldCost: 9 }),
    ]);
    expect(rows.map((r) => r.product.id)).toEqual(['high', 'low', 'neg']);
    expect(total).toMatchObject({ revenue: 115, cogs: 28, margin: 87, marginPct: 75.7 });
  });

  it('negative margin gives a negative percentage', async () => {
    const { rows } = await margins([agg({ productId: 'a', soldQty: 1, soldRevenue: 90, soldCost: 100 })]);
    expect(rows[0]).toMatchObject({ margin: -10, marginPct: -11.1 });
  });

  it('counts a sale without price (revenue 0) via the repository sums', async () => {
    const { rows } = await margins([agg({ productId: 'a', soldQty: 5, soldRevenue: 0, soldCost: 50 })]);
    expect(rows[0]).toMatchObject({ qtySold: 5, revenue: 0, cogs: 50, margin: -50, marginPct: null });
  });

  it('keeps a row whose qty and revenue net to zero but cost does not', async () => {
    const { rows } = await margins([
      agg({ productId: 'a', soldQty: 4, soldRevenue: 80, soldCost: 40, returnQty: 4, returnRevenue: 80, returnCost: 36 }),
      agg({ productId: 'b', lossCost: 5 }),
      agg({ productId: 'c' }),
    ]);
    expect(rows.map((r) => r.product.id).sort()).toEqual(['a', 'b']);
  });
});
