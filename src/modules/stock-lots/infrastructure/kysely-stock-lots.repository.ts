import { Injectable } from '@nestjs/common';
import { sql } from 'kysely';

import { Db } from '../../../database';
import { newId } from '../../../database/ids';
import { refreshAvgCost } from '../../stock-ledger/application/avg-cost';
import {
  type ActivityEntry,
  type LotRow,
  StockLotsRepository,
} from '../domain/stock-lots.repository';

type RawLot = Omit<LotRow, 'receivedAt' | 'expiry'> & { receivedAt: Date; expiry: Date | null };

@Injectable()
export class KyselyStockLotsRepository extends StockLotsRepository {
  constructor(private readonly db: Db) {
    super();
  }

  async findProduct(id: string): Promise<{ id: string; unit: string } | null> {
    const r = await this.db.q
      .selectFrom('app.products')
      .select(['id', 'unit'])
      .where('business_id', '=', this.db.businessId)
      .where('id', '=', id)
      .where('deletedAt', 'is', null)
      .executeTakeFirst();
    return r ? { id: r.id, unit: String(r.unit) } : null;
  }

  /**
   * One row per lot, with sums over the lot's own consumptions (lateral aggregate). Same rule as the
   * margins report (D-060): sale = out with a price or reason 'vente' (revenue = price, else 0);
   * loss = any other priceless out; transfers are neither.
   */
  private lots(where: ReturnType<typeof sql>) {
    const bid = this.db.businessId;
    return sql<RawLot>`
      SELECT l.id, l.warehouse_id AS "warehouseId", w.name AS "warehouseName", l.origin,
             l.received_at AS "receivedAt", l.batch, l.expiry,
             l.qty_received::float8 AS "qtyReceived", l.qty_remaining::float8 AS "qtyRemaining",
             l.unit_cost::float8 AS "unitCost",
             coalesce(a.sold_qty, 0)::float8 AS "soldQty", coalesce(a.revenue, 0)::float8 AS revenue,
             coalesce(a.cogs, 0)::float8 AS cogs, coalesce(a.lost_qty, 0)::float8 AS "lostQty"
      FROM app.stock_lots l
      JOIN app.warehouses w ON w.id = l.warehouse_id
      LEFT JOIN LATERAL (
        SELECT sum(c.qty) FILTER (WHERE s.sale) AS sold_qty,
               sum(c.qty::numeric * coalesce(m.unit_price, 0)) FILTER (WHERE s.sale) AS revenue,
               sum(c.qty::numeric * c.unit_cost) FILTER (WHERE s.sale) AS cogs,
               sum(c.qty) FILTER (WHERE NOT s.sale) AS lost_qty
        FROM app.lot_consumptions c
        JOIN app.movements m ON m.id = c.movement_id AND m.business_id = c.business_id
        CROSS JOIN LATERAL (SELECT m.unit_price IS NOT NULL OR m.reason = 'vente' AS sale) s
        WHERE c.lot_id = l.id AND c.business_id = ${bid} AND m.type = 'out'
      ) a ON true
      WHERE l.business_id = ${bid} AND ${where}
      ORDER BY l.received_at, l.id`;
  }

  async listLots(productId: string, warehouseId?: string): Promise<LotRow[]> {
    const where = warehouseId
      ? sql`l.product_id = ${productId} AND l.warehouse_id = ${warehouseId}`
      : sql`l.product_id = ${productId}`;
    return (await this.lots(where).execute(this.db.q)).rows;
  }

  async findLot(id: string): Promise<LotRow | null> {
    return (await this.lots(sql`l.id = ${id}`).execute(this.db.q)).rows[0] ?? null;
  }

  async setUnitCost(id: string, unitCost: number): Promise<number | null> {
    const bid = this.db.businessId;
    return this.db.tx(async (q) => {
      const lot = await q
        .selectFrom('app.stock_lots')
        .select(['product_id', 'warehouse_id'])
        .where('business_id', '=', bid)
        .where('id', '=', id)
        .executeTakeFirst();
      if (!lot) return null;
      // Same order as the ledger (level row first, then lots) so concurrent posts cannot deadlock with us.
      await q
        .selectFrom('app.stock_levels')
        .select('qty')
        .where('businessId', '=', bid)
        .where('productId', '=', lot.product_id)
        .where('warehouseId', '=', lot.warehouse_id)
        .forUpdate()
        .execute();
      const locked = await q
        .selectFrom('app.stock_lots')
        .select(sql<number>`unit_cost::float8`.as('unitCost'))
        .where('business_id', '=', bid)
        .where('id', '=', id)
        .forUpdate()
        .executeTakeFirst();
      if (!locked) return null;
      await q
        .updateTable('app.stock_lots')
        .set({ unit_cost: unitCost })
        .where('business_id', '=', bid)
        .where('id', '=', id)
        .execute();
      await refreshAvgCost(q, bid, lot.product_id, lot.warehouse_id);
      return Number(locked.unitCost);
    });
  }

  async logActivity(a: ActivityEntry): Promise<void> {
    await this.db.q
      .insertInto('app.activities')
      .values({
        id: newId(),
        business_id: this.db.businessId,
        userId: a.userId,
        action: a.action,
        desc: a.desc,
        device: a.device ?? null,
      })
      .execute();
  }
}
