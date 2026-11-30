import { type Kysely, sql } from 'kysely';

import type { DB } from '../../../database/types';

/** Derived value kept for existing readers: weighted average cost of what is left in the level's lots. */
export async function refreshAvgCost(
  q: Kysely<DB>,
  businessId: string,
  productId: string,
  warehouseId: string,
): Promise<void> {
  await q
    .updateTable('app.stock_levels')
    .set({
      avgCost: sql<number>`coalesce((
        SELECT sum(l.qty_remaining::numeric * l.unit_cost) / nullif(sum(l.qty_remaining::numeric), 0)
        FROM app.stock_lots l
        WHERE l.business_id = ${businessId} AND l.product_id = ${productId}
          AND l.warehouse_id = ${warehouseId} AND l.qty_remaining > 0), 0)`,
    })
    .where('productId', '=', productId)
    .where('warehouseId', '=', warehouseId)
    .where('businessId', '=', businessId)
    .execute();
}
