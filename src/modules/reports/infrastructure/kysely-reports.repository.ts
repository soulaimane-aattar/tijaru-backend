import { Injectable } from '@nestjs/common';
import { sql } from 'kysely';

import { Db } from '../../../database';
import { camelRow } from '../../row-case';
import {
  ReportsRepository,
  type MarginAggregateRow,
  type OutboundMovementRow,
  type ProductStockRow,
  type SaleLineRow,
  type StockValueRow,
} from '../domain/reports.repository';

@Injectable()
export class KyselyReportsRepository extends ReportsRepository {
  constructor(private readonly db: Db) {
    super();
  }

  /** Non-deleted products (optionally narrowed) + their stock levels + `{ id, name, tone }` category. */
  private async productsWithStock(
    narrow: (
      q: ReturnType<KyselyReportsRepository['baseProducts']>,
    ) => ReturnType<KyselyReportsRepository['baseProducts']>,
  ): Promise<ProductStockRow[]> {
    const rows = await narrow(this.baseProducts()).execute();
    if (rows.length === 0) return [];
    const levels = await this.db.q
      .selectFrom('app.stock_levels')
      .selectAll()
      .where('businessId', '=', this.db.businessId)
      .where('productId', 'in', rows.map((r) => r.id))
      .execute();
    return rows.map(({ c_id, c_name, c_tone, ...p }) => ({
      ...camelRow(p),
      minStock: p.minStock,
      stockLevels: levels.filter((l) => l.productId === p.id),
      category: { id: c_id, name: c_name, tone: c_tone },
    }));
  }

  private baseProducts() {
    return this.db.q
      .selectFrom('app.products as p')
      .innerJoin('app.categories as c', 'c.id', 'p.categoryId')
      .selectAll('p')
      .select(['c.id as c_id', 'c.name as c_name', 'c.tone as c_tone'])
      .where('p.business_id', '=', this.db.businessId)
      .where('p.deletedAt', 'is', null);
  }

  findActiveProductsWithStock(): Promise<ProductStockRow[]> {
    return this.productsWithStock((q) => q);
  }

  findExpiring(horizon: Date): Promise<unknown[]> {
    return this.productsWithStock((q) =>
      q.where('p.trackExpiry', '=', true).where('p.expiry', '<=', horizon).where('p.expiry', '>=', new Date()).orderBy('p.expiry'),
    );
  }

  async findStockValueRows(): Promise<StockValueRow[]> {
    const rows = await this.db.q
      .selectFrom('app.stock_lots as l')
      .innerJoin('app.products as p', 'p.id', 'l.product_id')
      .innerJoin('app.warehouses as w', 'w.id', 'l.warehouse_id')
      .select([
        'l.warehouse_id as warehouseId',
        'w.name as warehouseName',
        'w.city as warehouseCity',
        sql<string>`sum(l.qty_remaining)`.as('qty'),
        sql<string>`sum(l.qty_remaining * l.unit_cost)`.as('value'),
      ])
      .where('l.business_id', '=', this.db.businessId)
      .where('p.deletedAt', 'is', null)
      .groupBy(['l.warehouse_id', 'w.name', 'w.city'])
      .execute();
    return rows.map((r) => ({ ...r, qty: Number(r.qty), value: Number(r.value) }));
  }

  async findMarginAggregates(since: Date): Promise<MarginAggregateRow[]> {
    const sum = (cond: ReturnType<typeof sql>, expr: ReturnType<typeof sql>) =>
      sql<string>`coalesce(sum(case when ${cond} then ${expr} else 0 end), 0)`;
    // Same rule as the lots API (D-060): sale = out with a price or reason 'vente' (zero revenue without
    // a price); loss = any other priceless out; transfers are neither. Rows without a cost snapshot
    // (written before migration 015) are left out of every bucket.
    const costed = sql`m.unit_cost is not null`;
    const sale = sql`m.type = 'out' and ${costed} and (m.unit_price is not null or m.reason = 'vente')`;
    const ret = sql`m.type = 'in' and m.reason = 'retour' and ${costed}`;
    const loss = sql`m.type = 'out' and ${costed} and m.unit_price is null and m.reason <> 'vente'`;
    const qty = sql`m.qty`;
    const rev = sql`m.qty * coalesce(m.unit_price, 0)`;
    const cost = sql`m.qty * coalesce(m.unit_cost, 0)`;
    const rows = await this.db.q
      .selectFrom('app.movements as m')
      .innerJoin('app.products as p', 'p.id', 'm.productId')
      .select([
        'p.id as productId',
        'p.name as productName',
        'p.sku',
        'p.unit',
        sum(sale, qty).as('soldQty'),
        sum(sale, rev).as('soldRevenue'),
        sum(sale, cost).as('soldCost'),
        sum(ret, qty).as('returnQty'),
        sum(ret, rev).as('returnRevenue'),
        sum(ret, cost).as('returnCost'),
        sum(loss, qty).as('lossQty'),
        sum(loss, cost).as('lossCost'),
      ])
      .where('m.business_id', '=', this.db.businessId)
      .where('m.date', '>=', since)
      .groupBy(['p.id', 'p.name', 'p.sku', 'p.unit'])
      .execute();
    return rows.map((r) => ({
      ...r,
      unit: String(r.unit),
      soldQty: Number(r.soldQty),
      soldRevenue: Number(r.soldRevenue),
      soldCost: Number(r.soldCost),
      returnQty: Number(r.returnQty),
      returnRevenue: Number(r.returnRevenue),
      returnCost: Number(r.returnCost),
      lossQty: Number(r.lossQty),
      lossCost: Number(r.lossCost),
    }));
  }

  async findOutboundSince(since: Date): Promise<OutboundMovementRow[]> {
    const rows = await this.db.q
      .selectFrom('app.movements as m')
      .innerJoin('app.products as p', 'p.id', 'm.productId')
      .selectAll('m')
      .select(['p.name as p_name', 'p.sku as p_sku', 'p.tone as p_tone'])
      .where('m.business_id', '=', this.db.businessId)
      .where('m.type', '=', 'out')
      .where('m.date', '>=', since)
      .execute();
    return rows.map(({ p_name, p_sku, p_tone, ...m }) => ({
      ...camelRow(m),
      productId: m.productId,
      qty: m.qty,
      product: { id: m.productId, name: p_name, sku: p_sku, tone: p_tone },
    }));
  }

  async findSaleLinesSince(since: Date): Promise<SaleLineRow[]> {
    // Bons: `out` adds, `retour` (customer return) subtracts. Aggregated in SQL.
    const bons = await this.db.q
      .selectFrom('app.delivery_note_lines as l')
      .innerJoin('app.delivery_notes as n', 'n.id', 'l.delivery_note_id')
      .innerJoin('app.products as p', 'p.id', 'l.product_id')
      .leftJoin('app.customers as c', 'c.id', 'n.customer_id')
      .select([
        'p.id as productId',
        'p.name as productName',
        'p.sku',
        'p.unit',
        'c.id as customerId',
        'c.name as customerName',
        sql<string>`sum(case when n.type = 'retour' then -l.sent else l.sent end)`.as('qty'),
      ])
      .where('n.business_id', '=', this.db.businessId)
      .where('n.type', 'in', ['out', 'retour'])
      .where('n.status', '!=', 'cancelled')
      .where('n.date', '>=', since)
      .groupBy(['p.id', 'p.name', 'p.sku', 'p.unit', 'c.id', 'c.name'])
      .execute();
    const tickets = await this.db.q
      .selectFrom('app.po_ticket_lines as l')
      .innerJoin('app.po_tickets as t', 't.id', 'l.ticketId')
      .innerJoin('app.products as p', 'p.id', 'l.productId')
      .leftJoin('app.customers as c', 'c.id', 't.customerId')
      .select([
        'p.id as productId',
        'p.name as productName',
        'p.sku',
        'p.unit',
        'c.id as customerId',
        'c.name as customerName',
        sql<string>`sum(l.qty)`.as('qty'),
      ])
      .where('t.business_id', '=', this.db.businessId)
      .where('t.parked', '=', false)
      .where('t.date', '>=', since)
      .groupBy(['p.id', 'p.name', 'p.sku', 'p.unit', 'c.id', 'c.name'])
      .execute();
    return [...bons, ...tickets].map((r) => ({ ...r, unit: String(r.unit), qty: Number(r.qty) }));
  }
}
