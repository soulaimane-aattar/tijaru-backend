import { Injectable } from '@nestjs/common';

import type { AuthUser } from '../../../common/auth/auth-user.type';
import { NotFoundError } from '../../../common/errors';
import { round3 } from '../../../common/quantity';
import type { LotRow } from '../domain/stock-lots.repository';
import { StockLotsRepository } from '../domain/stock-lots.repository';
import type { ListLotsQuery, LotDto, ProductLotsDto } from '../dto/stock-lot.dto';

const round2 = (n: number): number => Math.round(n * 100) / 100;

const toDto = (r: LotRow): LotDto => {
  const revenue = round2(r.revenue);
  const cogs = round2(r.cogs);
  return {
    id: r.id,
    warehouseId: r.warehouseId,
    warehouseName: r.warehouseName,
    origin: r.origin,
    receivedAt: r.receivedAt.toISOString(),
    batch: r.batch,
    expiry: r.expiry?.toISOString() ?? null,
    qtyReceived: round3(r.qtyReceived),
    qtyRemaining: round3(r.qtyRemaining),
    unitCost: r.unitCost,
    soldQty: round3(r.soldQty),
    revenue,
    cogs,
    gain: round2(revenue - cogs),
    lostQty: round3(r.lostQty),
  };
};

@Injectable()
export class StockLotsService {
  constructor(private readonly lots: StockLotsRepository) {}

  async listForProduct(productId: string, query: ListLotsQuery): Promise<ProductLotsDto> {
    const product = await this.lots.findProduct(productId);
    if (!product) throw new NotFoundError('Product', productId);
    const rows = await this.lots.listLots(productId, query.warehouseId);
    return {
      productId,
      unit: product.unit,
      // Totals cover every lot, whether or not empty ones are listed.
      onHand: round3(rows.reduce((s, r) => s + r.qtyRemaining, 0)),
      stockValue: round2(rows.reduce((s, r) => s + r.qtyRemaining * r.unitCost, 0)),
      lots: rows.filter((r) => query.includeEmpty || r.qtyRemaining > 0).map(toDto),
    };
  }

  /** Only what is still in the lot is re-costed; past consumptions keep their snapshot. */
  async updateCost(user: AuthUser, id: string, unitCost: number): Promise<LotDto> {
    const old = await this.lots.setUnitCost(id, unitCost);
    if (old === null) throw new NotFoundError('Lot', id);
    await this.lots.logActivity({
      userId: user.id,
      action: 'lot.cost',
      desc: `Coût du lot ${id} : ${old} -> ${unitCost}`,
      ...(user.device !== undefined ? { device: user.device } : {}),
    });
    const lot = await this.lots.findLot(id);
    if (!lot) throw new NotFoundError('Lot', id);
    return toDto(lot);
  }
}
