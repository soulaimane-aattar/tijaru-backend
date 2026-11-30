import { round3 } from '../../../common/quantity';

export type FifoLot = { id: string; qtyRemaining: number; unitCost: number };
export type FifoSlice = { lotId: string; qty: number; unitCost: number };
export type FifoResult = { slices: FifoSlice[]; unitCost: number; shortfall: number };

/** `lots` must already be ordered oldest first. Never mutates its input. */
export function allocateFifo(lots: readonly FifoLot[], qty: number): FifoResult {
  if (!Number.isFinite(qty) || qty < 0) {
    throw new RangeError('allocateFifo: qty must be a finite number >= 0');
  }
  const slices: FifoSlice[] = [];
  let left = round3(qty);
  for (const lot of lots) {
    if (left <= 0) break;
    const take = round3(Math.min(left, lot.qtyRemaining));
    if (take <= 0) continue;
    slices.push({ lotId: lot.id, qty: take, unitCost: lot.unitCost });
    left = round3(left - take);
  }
  const taken = slices.reduce((s, x) => s + x.qty, 0);
  const cost = slices.reduce((s, x) => s + x.qty * x.unitCost, 0);
  return {
    slices,
    unitCost: taken > 0 ? Math.round((cost / taken) * 10000) / 10000 : 0,
    shortfall: left,
  };
}
