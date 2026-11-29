import { Injectable } from '@nestjs/common';

import { round3, sumQty } from '../../../common/quantity';
import {
  ReportsRepository,
  type OutboundMovementRow,
  type ProductStockRow,
} from '../domain/reports.repository';
import type { DaysQuery } from '../dto/report.dto';

const DAY_MS = 86_400_000;

const withTotalStock = (p: ProductStockRow): ProductStockRow & { totalStock: number } => ({
  ...p,
  totalStock: sumQty(p.stockLevels, (l) => l.qty),
});

@Injectable()
export class ReportsService {
  constructor(private readonly reports: ReportsRepository) {}

  async lowStock(): Promise<unknown> {
    const products = await this.reports.findActiveProductsWithStock();
    return products
      .map(withTotalStock)
      .filter((p) => p.totalStock > 0 && p.totalStock <= p.minStock)
      .sort((a, b) => a.totalStock - b.totalStock);
  }

  async outOfStock(): Promise<unknown> {
    const products = await this.reports.findActiveProductsWithStock();
    return products.map(withTotalStock).filter((p) => p.totalStock === 0);
  }

  expiring(q: DaysQuery): Promise<unknown> {
    const horizon = new Date(Date.now() + q.days * DAY_MS);
    return this.reports.findExpiring(horizon);
  }

  /** Stock value per warehouse (HT): Σ(qty_remaining × unit_cost) over the stock lots. */
  async value(): Promise<unknown> {
    const rows = await this.reports.findStockValueRows();
    const byWarehouse = new Map<
      string,
      { warehouseId: string; name: string; city: string; value: number; units: number }
    >();
    let grandValue = 0;
    let grandUnits = 0;
    for (const row of rows) {
      const { value } = row;
      grandValue += value;
      grandUnits += row.qty;
      const entry = byWarehouse.get(row.warehouseId) ?? {
        warehouseId: row.warehouseId,
        name: row.warehouseName,
        city: row.warehouseCity,
        value: 0,
        units: 0,
      };
      entry.value += value;
      entry.units += row.qty;
      byWarehouse.set(row.warehouseId, entry);
    }
    return {
      total: { value: +grandValue.toFixed(2), units: round3(grandUnits) },
      perWarehouse: [...byWarehouse.values()].map((e) => ({
        ...e,
        value: +e.value.toFixed(2),
        units: round3(e.units),
      })),
    };
  }

  /** Margin per product from the cost of the lots consumed; losses (casse, péremption, ajustement) reported apart. */
  async margins(q: DaysQuery): Promise<unknown> {
    const aggs = await this.reports.findMarginAggregates(new Date(Date.now() - q.days * DAY_MS));
    const pct = (margin: number, revenue: number): number | null =>
      revenue === 0 ? null : Math.round((margin / revenue) * 1000) / 10;
    const r2 = (n: number): number => Math.round(n * 100) / 100;
    const rows = aggs
      .map((a) => {
        const revenue = a.soldRevenue - a.returnRevenue;
        const cogs = a.soldCost - a.returnCost;
        return {
          product: { id: a.productId, name: a.productName, sku: a.sku, unit: a.unit },
          qtySold: round3(a.soldQty - a.returnQty),
          revenue: r2(revenue),
          cogs: r2(cogs),
          margin: r2(revenue - cogs),
          marginPct: pct(revenue - cogs, revenue),
          lossQty: round3(a.lossQty),
          lossCost: r2(a.lossCost),
        };
      })
      .filter((r) => [r.qtySold, r.revenue, r.cogs, r.lossQty, r.lossCost].some((n) => n !== 0))
      .sort((a, b) => b.margin - a.margin);
    const sumOf = (f: (r: (typeof rows)[number]) => number): number => r2(rows.reduce((s, r) => s + f(r), 0));
    const revenue = sumOf((r) => r.revenue);
    const margin = sumOf((r) => r.margin);
    return {
      total: { revenue, cogs: sumOf((r) => r.cogs), margin, marginPct: pct(margin, revenue), lossCost: sumOf((r) => r.lossCost) },
      rows,
    };
  }

  /** Top outbound products in the last N days. */
  async top(q: DaysQuery): Promise<unknown> {
    const since = new Date(Date.now() - q.days * DAY_MS);
    const movements = await this.reports.findOutboundSince(since);
    const byProduct = new Map<string, { product: OutboundMovementRow['product']; qty: number }>();
    for (const m of movements) {
      const e = byProduct.get(m.productId);
      if (e) e.qty += m.qty;
      else byProduct.set(m.productId, { product: m.product, qty: m.qty });
    }
    return [...byProduct.values()]
      .map((e) => ({ ...e, qty: round3(e.qty) }))
      .sort((a, b) => b.qty - a.qty)
      .slice(0, 10);
  }

  /** Sales per product with per-customer breakdown (qty in the product's unit, e.g. kg). */
  async salesByProduct(q: DaysQuery): Promise<unknown> {
    const rows = await this.reports.findSaleLinesSince(new Date(Date.now() - q.days * DAY_MS));
    type Cust = { customerId: string | null; name: string | null; qty: number };
    const byProduct = new Map<
      string,
      { product: { id: string; name: string; sku: string; unit: string }; qty: number; customers: Map<string, Cust> }
    >();
    for (const r of rows) {
      const e = byProduct.get(r.productId) ?? {
        product: { id: r.productId, name: r.productName, sku: r.sku, unit: r.unit },
        qty: 0,
        customers: new Map<string, Cust>(),
      };
      e.qty += r.qty;
      const c = e.customers.get(r.customerId ?? '') ?? { customerId: r.customerId, name: r.customerName, qty: 0 };
      c.qty += r.qty;
      e.customers.set(r.customerId ?? '', c);
      byProduct.set(r.productId, e);
    }
    return [...byProduct.values()]
      .map((e) => ({
        product: e.product,
        qty: round3(e.qty),
        customers: [...e.customers.values()].map((c) => ({ ...c, qty: round3(c.qty) })).sort((a, b) => b.qty - a.qty),
      }))
      .sort((a, b) => b.qty - a.qty);
  }
}
