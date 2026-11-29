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
    expect(
      allocateFifo([{ id: 'e', qtyRemaining: 0, unitCost: 1 }, ...lots], 1).slices[0]?.lotId,
    ).toBe('old');
    expect(allocateFifo(lots, 0)).toEqual({ slices: [], unitCost: 0, shortfall: 0 });
  });

  it('does not mutate its input', () => {
    const copy = structuredClone(lots);
    allocateFifo(lots, 100);
    expect(lots).toEqual(copy);
  });
});
