export interface LotRow {
  id: string;
  warehouseId: string;
  warehouseName: string;
  origin: 'purchase' | 'opening' | 'adjustment' | 'return' | 'transfer';
  receivedAt: Date;
  batch: string | null;
  expiry: Date | null;
  qtyReceived: number;
  qtyRemaining: number;
  unitCost: number;
  /** Raw SQL sums over the lot's consumptions (transfers excluded); the service rounds. */
  soldQty: number;
  revenue: number;
  cogs: number;
  lostQty: number;
}

export interface ActivityEntry {
  userId: string;
  action: string;
  desc: string;
  device?: string | undefined;
}

export abstract class StockLotsRepository {
  abstract findProduct(id: string): Promise<{ id: string; unit: string } | null>;
  /** Every lot of the product (optionally one warehouse), oldest first (received_at, id). */
  abstract listLots(productId: string, warehouseId?: string): Promise<LotRow[]>;
  abstract findLot(id: string): Promise<LotRow | null>;
  /**
   * Locks the lot, sets its unit_cost, recomputes the level avgCost. Returns the previous
   * cost, or null when the lot does not exist in this tenant.
   */
  abstract setUnitCost(id: string, unitCost: number): Promise<number | null>;
  abstract logActivity(entry: ActivityEntry): Promise<void>;
}
