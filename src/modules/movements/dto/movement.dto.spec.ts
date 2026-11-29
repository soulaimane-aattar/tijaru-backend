import { CreateMovementSchema } from './movement.dto';

const cuid = (i: number) => `c${'l'.repeat(23)}${i}`;
const base = { productId: cuid(1), warehouseId: cuid(2), qty: 5, reason: 'achat' as const };
const inMovement = { ...base, type: 'in' as const };
const outMovement = { ...base, type: 'out' as const, reason: 'vente' as const };
const transferMovement = {
  ...base,
  type: 'transfer' as const,
  reason: 'transfert' as const,
  toWarehouseId: cuid(3),
};

describe('CreateMovementSchema unitCost', () => {
  it('accepts unitCost on an in movement (coerced from string)', () => {
    const r = CreateMovementSchema.safeParse({ ...inMovement, unitCost: '14.5' });
    expect(r.success && r.data.unitCost).toBe(14.5);
  });

  it('works without unitCost (old app versions)', () => {
    expect(CreateMovementSchema.safeParse(inMovement).success).toBe(true);
  });

  it('rejects unitCost on out and transfer with unit_cost_only_for_in', () => {
    for (const m of [outMovement, transferMovement]) {
      const r = CreateMovementSchema.safeParse({ ...m, unitCost: 1 });
      expect(r.success).toBe(false);
      expect(!r.success && r.error.issues.map((i) => i.message)).toContain('unit_cost_only_for_in');
    }
  });

  it('rejects negative and absurd costs', () => {
    expect(CreateMovementSchema.safeParse({ ...inMovement, unitCost: -1 }).success).toBe(false);
    expect(CreateMovementSchema.safeParse({ ...inMovement, unitCost: 1e8 }).success).toBe(false);
  });
});
