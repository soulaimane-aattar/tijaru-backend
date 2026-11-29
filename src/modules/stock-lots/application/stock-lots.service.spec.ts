import type { AuthUser } from '../../../common/auth/auth-user.type';
import { NotFoundError } from '../../../common/errors';
import type { LotRow, StockLotsRepository } from '../domain/stock-lots.repository';

import { StockLotsService } from './stock-lots.service';

const row = (o: Partial<LotRow> = {}): LotRow => ({
  id: 'lot1', warehouseId: 'w1', warehouseName: 'Main', origin: 'purchase',
  receivedAt: new Date('2026-01-01T00:00:00Z'), batch: null, expiry: null,
  qtyReceived: 100, qtyRemaining: 80, unitCost: 14, soldQty: 0, revenue: 0, cogs: 0, lostQty: 0, ...o,
});
const user = { id: 'u1', businessId: 'b1', device: 'web' } as AuthUser;

const make = (over: Partial<Record<keyof StockLotsRepository, jest.Mock>> = {}) => {
  const repo = {
    findProduct: jest.fn().mockResolvedValue({ id: 'p1', unit: 'kg' }),
    listLots: jest.fn().mockResolvedValue([]),
    findLot: jest.fn().mockResolvedValue(row()),
    setUnitCost: jest.fn().mockResolvedValue(14),
    logActivity: jest.fn().mockResolvedValue(undefined),
    ...over,
  };
  return { repo, svc: new StockLotsService(repo as unknown as StockLotsRepository) };
};

describe('StockLotsService.listForProduct', () => {
  it('gain = revenue - cogs, amounts at 2 dp, quantities at 3 dp', async () => {
    const { svc } = make({
      listLots: jest.fn().mockResolvedValue([
        row({ revenue: 1000, cogs: 500, soldQty: 0.1 + 0.2, lostQty: 1.0004 }),
        row({ id: 'lot2', revenue: 10.004, cogs: 3.3333 }),
      ]),
    });
    const r = await svc.listForProduct('p1', { includeEmpty: true });
    expect(r.lots[0]).toMatchObject({ revenue: 1000, cogs: 500, gain: 500, soldQty: 0.3, lostQty: 1 });
    expect(r.lots[1]).toMatchObject({ cogs: 3.33, gain: 6.67 });
    expect(r.lots[0]!.receivedAt).toBe('2026-01-01T00:00:00.000Z');
  });

  it('onHand and stockValue cover all lots even when empty ones are hidden', async () => {
    const lots = [row({ id: 'a', qtyRemaining: 0, unitCost: 10 }), row({ id: 'b', qtyRemaining: 80, unitCost: 14 })];
    const { svc } = make({ listLots: jest.fn().mockResolvedValue(lots) });
    const all = await svc.listForProduct('p1', { includeEmpty: true });
    const some = await svc.listForProduct('p1', { includeEmpty: false });
    expect(all.lots).toHaveLength(2);
    expect(some.lots.map((l) => l.id)).toEqual(['b']);
    expect(some).toMatchObject({ onHand: 80, stockValue: 1120, unit: 'kg', productId: 'p1' });
  });

  it('404s on an unknown product', async () => {
    const { svc } = make({ findProduct: jest.fn().mockResolvedValue(null) });
    await expect(svc.listForProduct('x', { includeEmpty: true })).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe('StockLotsService.updateCost', () => {
  it('logs the old and new cost and returns the updated lot', async () => {
    const { svc, repo } = make({ setUnitCost: jest.fn().mockResolvedValue(14), findLot: jest.fn().mockResolvedValue(row({ unitCost: 15 })) });
    const dto = await svc.updateCost(user, 'lot1', 15);
    expect(repo.setUnitCost).toHaveBeenCalledWith('lot1', 15);
    expect(repo.logActivity).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'u1', action: 'lot.cost', desc: expect.stringMatching(/14.*15/) }),
    );
    expect(dto.unitCost).toBe(15);
  });

  it('404s on an unknown lot without logging', async () => {
    const { svc, repo } = make({ setUnitCost: jest.fn().mockResolvedValue(null) });
    await expect(svc.updateCost(user, 'nope', 1)).rejects.toBeInstanceOf(NotFoundError);
    expect(repo.logActivity).not.toHaveBeenCalled();
  });
});
