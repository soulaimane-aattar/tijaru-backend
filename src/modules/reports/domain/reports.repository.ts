/**
 * Port: persistence contract for the reports business logic.
 *
 * The application service depends on this abstraction only; the Kysely
 * implementation lives in `../infrastructure`. The abstract class doubles as
 * the Nest injection token (interfaces are erased at runtime).
 *
 * Repository methods return raw aggregates; thresholds, grouping and shaping
 * are business rules applied by the service.
 */

/** Minimal shape the stock threshold rules read. Adapters return richer rows. */
export type ProductStockRow = {
  minStock: number;
  stockLevels: { qty: number }[];
} & Record<string, unknown>;

export interface StockValueRow {
  warehouseId: string;
  warehouseName: string;
  warehouseCity: string;
  /** Σ qty_remaining of the warehouse's lots. */
  qty: number;
  /** Σ qty_remaining × unit_cost of the warehouse's lots (HT). */
  value: number;
}

/** Per-product raw sums over a period (movements). Costs are Σ qty × movement.unit_cost. */
export interface MarginAggregateRow {
  productId: string;
  productName: string;
  sku: string;
  unit: string;
  soldQty: number;
  soldRevenue: number;
  soldCost: number;
  returnQty: number;
  returnRevenue: number;
  returnCost: number;
  lossQty: number;
  lossCost: number;
}

export interface OutboundMovementRow {
  productId: string;
  qty: number;
  product: { id: string; name: string; sku: string; tone: string };
}

export interface SaleLineRow {
  productId: string;
  productName: string;
  sku: string;
  unit: string;
  /** null = walk-in / counter sale. */
  customerId: string | null;
  customerName: string | null;
  qty: number;
}

export abstract class ReportsRepository {
  /** Non-deleted products with stock levels and category summary. */
  abstract findActiveProductsWithStock(): Promise<ProductStockRow[]>;

  /** Products tracking expiry with `now <= expiry <= horizon`, soonest first. */
  abstract findExpiring(horizon: Date): Promise<unknown[]>;

  /** Stock value per warehouse, from lots, of non-deleted products. */
  abstract findStockValueRows(): Promise<StockValueRow[]>;

  /** Outbound movements since the given date, with product summary. */
  abstract findOutboundSince(since: Date): Promise<OutboundMovementRow[]>;

  /**
   * Net sold qty since the date, pre-aggregated per product+customer: `out` bons (qty sent)
   * minus `retour` bons + non-parked POS tickets. May return several rows per pair (one per source).
   */
  abstract findSaleLinesSince(since: Date): Promise<SaleLineRow[]>;

  /** Sales, customer returns and losses per product since the date (aggregated in SQL). */
  abstract findMarginAggregates(since: Date): Promise<MarginAggregateRow[]>;
}
