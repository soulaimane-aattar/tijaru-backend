import type {
  AppMovementreason as MovementReason,
  AppMovementtype as MovementType,
} from '../../../database/types';

export type LedgerLine = {
  productId: string;
  warehouseId: string;
  /**
   * Signed quantity delta.
   *   - Positive (`+n`) → stock increment on `warehouseId`.
   *   - Negative (`-n`) → stock decrement on `warehouseId`.
   *   - For `type: 'transfer'`, `delta` MUST be negative (representing the outflow from source);
   *     the ledger flips sign to credit `toWarehouseId`. A positive delta on a transfer
   *     would silently invert source and destination.
   */
  delta: number;
  unitCost?: number; // cost of the lot opened by a positive delta (default: avgCost, then products.purchase)
  unitPrice?: number; // selling price HT, snapshotted on the movement (margins)
  batch?: string | null;
  expiry?: Date | null;
};

export type LedgerPost = {
  businessId: string;
  userId: string;
  type: MovementType;
  reason: MovementReason;
  ref?: string | null;
  date?: Date;
  lines: LedgerLine[];
  toWarehouseId?: string; // required when type === 'transfer'
};

/** A posted movement row, camelCase like the old Prisma `Movement`. */
export type LedgerMovement = Record<string, unknown>;
