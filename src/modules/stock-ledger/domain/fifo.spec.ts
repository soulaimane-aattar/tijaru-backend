import { allocateFifo } from './fifo';

const lots = [
  { id: 'old', qtyRemaining: 60, unitCost: 10 },
  { id: 'new', qtyRemaining: 100, unitCost: 14 },
];

describe('allocateFifo', () => {
  it('takes the oldest lot first', () => {
    expect(allocateFifo(lots, 50)).toEqual({
      slices: [{ lotId: 'old', qty: 50, unitCost: 10 }],
      unitCost: 10,
      shortfall: 0,
    });
  });

  it('spills into the next lot and weights the cost', () => {
    const r = allocateFifo(lots, 100);
    expect(r.slices).toEqual([
      { lotId: 'old', qty: 60, unitCost: 10 },
      { lotId: 'new', qty: 40, unitCost: 14 },
    ]);
    expect(r.unitCost).toBe(11.6);
    expect(r.shortfall).toBe(0);
  });

  it('reports the shortfall when lots cannot cover', () => {
    expect(allocateFifo(lots, 170).shortfall).toBe(10);
  });

  it('rounds to 3 decimals', () => {
    const r = allocateFifo(
      [
        { id: 'a', qtyRemaining: 0.1, unitCost: 3 },
        { id: 'b', qtyRemaining: 0.2, unitCost: 3 },
      ],
      0.3,
    );
    expect(r.slices.map((s) => s.qty)).toEqual([0.1, 0.2]);
    expect(r.shortfall).toBe(0);
  });

  it('skips empty lots and handles zero quantity', () => {
    expect(allocateFifo([{ id: 'e', qtyRemaining: 0, unitCost: 1 }, ...lots], 1).slices).toEqual([
      { lotId: 'old', qty: 1, unitCost: 10 },
    ]);
    expect(allocateFifo(lots, 0)).toEqual({ slices: [], unitCost: 0, shortfall: 0 });
  });

  it('does not mutate its input', () => {
    const copy = structuredClone(lots);
    allocateFifo(lots, 100);
    expect(lots).toEqual(copy);
  });

  it.each([NaN, -1, Infinity])('throws on invalid qty %p', (q) => {
    expect(() => allocateFifo(lots, q)).toThrow(RangeError);
  });

  it('sums 0.7 + 0.1 to cover 0.8', () => {
    const r = allocateFifo(
      [
        { id: 'a', qtyRemaining: 0.7, unitCost: 1 },
        { id: 'b', qtyRemaining: 0.1, unitCost: 1 },
      ],
      0.8,
    );
    expect(r.slices.map((s) => s.qty)).toEqual([0.7, 0.1]);
    expect(r.shortfall).toBe(0);
  });

  it('tolerates float dust in qtyRemaining', () => {
    const r = allocateFifo([{ id: 'a', qtyRemaining: 0.30000000000000004, unitCost: 2 }], 0.3);
    expect(r.slices).toEqual([{ lotId: 'a', qty: 0.3, unitCost: 2 }]);
    expect(r.shortfall).toBe(0);
  });

  it('has no shortfall on exact coverage', () => {
    expect(allocateFifo(lots, 160).shortfall).toBe(0);
  });

  it('rounds the weighted cost to 4 decimals', () => {
    const r = allocateFifo(
      [
        { id: 'a', qtyRemaining: 1, unitCost: 3 },
        { id: 'b', qtyRemaining: 2, unitCost: 4 },
      ],
      3,
    );
    expect(r.unitCost).toBe(3.6667);
  });

  it('skips a sub-0.0005 remainder without a zero-qty slice', () => {
    const r = allocateFifo([{ id: 'd', qtyRemaining: 0.0004, unitCost: 1 }, ...lots], 1);
    expect(r.slices).toEqual([{ lotId: 'old', qty: 1, unitCost: 10 }]);
  });
});
