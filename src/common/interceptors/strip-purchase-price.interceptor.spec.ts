import { stripPurchaseCost } from './strip-purchase-price.interceptor';

describe('stripPurchaseCost', () => {
  it('drops purchase and unitCost at any depth, keeps unitPrice and non-plain objects', () => {
    const date = new Date('2026-11-29T00:00:00Z');
    const out = stripPurchaseCost({
      items: [{ id: 'm1', unitCost: '12.0000', unit_cost: '12', unitPrice: '20.0000', date, product: { id: 'p', purchase: 10, stockLevels: [{ qty: 3, avgCost: 9 }] } }],
      total: 1,
    });
    expect(out).toEqual({
      items: [{ id: 'm1', unitPrice: '20.0000', date, product: { id: 'p', stockLevels: [{ qty: 3 }] } }],
      total: 1,
    });
    expect((out as { items: { date: Date }[] }).items[0]!.date).toBe(date);
  });

  it('handles a single movement, arrays and scalars', () => {
    expect(stripPurchaseCost({ id: 'm', unitCost: '1' })).toEqual({ id: 'm' });
    expect(stripPurchaseCost([{ purchase: 1, sale: 2 }])).toEqual([{ sale: 2 }]);
    expect(stripPurchaseCost(null)).toBeNull();
    expect(stripPurchaseCost(3)).toBe(3);
  });
});
