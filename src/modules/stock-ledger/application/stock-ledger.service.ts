import { Injectable } from '@nestjs/common';
import { type Kysely, sql } from 'kysely';

import { ConflictError, ValidationError } from '../../../common/errors';
import { round3, roundedSum } from '../../../common/quantity';
import { Db } from '../../../database';
import { newId } from '../../../database/ids';
import type { DB } from '../../../database/types';
import { camelRow } from '../../row-case';
import type { LedgerLine, LedgerMovement, LedgerPost } from '../domain/stock-ledger.types';

@Injectable()
export class StockLedgerService {
  constructor(private readonly db: Db) {}

  /** Joins the ambient request transaction (or opens one), so stock + movement rows stay atomic with the caller's work. */
  async post(input: LedgerPost): Promise<LedgerMovement[]> {
    if (input.type === 'transfer' && !input.toWarehouseId) {
      throw new ValidationError('transfer_missing_destination');
    }
    return this.db.tx(async (q) => {
      const movements: LedgerMovement[] = [];
      const at = input.date ?? new Date();
      for (const line of input.lines) {
        const cost = await this.applyDelta(q, input.businessId, line);
        // ponytail: transfer destination gets one lot at the resolved cost; Task 5 replaces it with per-slice lots.
        const destLine: LedgerLine | null =
          input.type === 'transfer'
            ? {
                ...line,
                warehouseId: input.toWarehouseId as string,
                delta: -line.delta, // sign flip so positive = increment dest
              }
            : null;
        const destCost = destLine
          ? await this.applyDelta(q, input.businessId, destLine)
          : undefined;
        const row = await q
          .insertInto('app.movements')
          .values({
            id: newId(),
            business_id: input.businessId,
            userId: input.userId,
            type: input.type,
            reason: input.reason,
            ref: input.ref ?? null,
            date: at,
            productId: line.productId,
            warehouseId: line.warehouseId,
            qty: Math.abs(line.delta),
            toWarehouseId: input.type === 'transfer' ? (input.toWarehouseId ?? null) : null,
            batch: line.batch ?? null,
            expiry: line.expiry ?? null,
            unit_cost: cost ?? null,
          })
          .returningAll()
          .executeTakeFirstOrThrow();
        if (cost !== undefined) await this.openLot(q, input, line, cost, row.id, at);
        if (destLine && destCost !== undefined) {
          await this.openLot(q, input, destLine, destCost, row.id, at);
        }
        movements.push(camelRow(row));
      }
      return movements;
    });
  }

  private async openLot(
    q: Kysely<DB>,
    input: LedgerPost,
    line: LedgerLine,
    unitCost: number,
    movementId: string,
    receivedAt: Date,
  ): Promise<void> {
    const qty = round3(line.delta);
    if (qty <= 0) return; // level is unchanged by sub-0.001 deltas, so no lot either
    const origin =
      input.type === 'transfer'
        ? 'transfer'
        : input.reason === 'achat'
          ? 'purchase'
          : input.reason === 'retour'
            ? 'return'
            : 'adjustment';
    await q
      .insertInto('app.stock_lots')
      .values({
        id: newId(),
        business_id: input.businessId,
        product_id: line.productId,
        warehouse_id: line.warehouseId,
        origin,
        qty_received: qty,
        qty_remaining: qty,
        unit_cost: unitCost,
        received_at: receivedAt,
        batch: line.batch ?? null,
        expiry: line.expiry ?? null,
        source_movement_id: movementId,
      })
      .execute();
  }

  /** Applies the stock-level change; for increases returns the cost the new lot must carry. */
  private async applyDelta(
    q: Kysely<DB>,
    businessId: string,
    line: LedgerLine,
  ): Promise<number | undefined> {
    if (line.delta === 0) return undefined;
    if (line.delta > 0) {
      // Lock row with FOR UPDATE to prevent concurrent avgCost corruption.
      const existing = await q
        .selectFrom('app.stock_levels')
        .select(['qty', sql<number>`"avgCost"::float8`.as('avgCost')])
        .where('productId', '=', line.productId)
        .where('warehouseId', '=', line.warehouseId)
        .where('businessId', '=', businessId)
        .forUpdate()
        .executeTakeFirst();
      const newQty = round3((existing?.qty ?? 0) + line.delta);
      const newAvg =
        line.unitCost != null && existing
          ? (Number(existing.avgCost) * existing.qty + line.unitCost * line.delta) / newQty
          : (line.unitCost ?? Number(existing?.avgCost ?? 0));
      await q
        .insertInto('app.stock_levels')
        .values({
          productId: line.productId,
          warehouseId: line.warehouseId,
          businessId,
          qty: line.delta,
          avgCost: newAvg,
          updatedAt: new Date(),
        })
        .onConflict((oc) =>
          oc.columns(['productId', 'warehouseId']).doUpdateSet(() => ({
            qty: roundedSum(sql.ref('app.stock_levels.qty'), line.delta),
            ...(line.unitCost != null ? { avgCost: newAvg } : {}),
            updatedAt: new Date(),
          })),
        )
        .execute();
      // Lot cost: explicit line cost, else the level's current average, else the catalogue purchase price.
      if (line.unitCost != null) return line.unitCost;
      if (Number(existing?.avgCost ?? 0) > 0) return Number(existing?.avgCost);
      const prod = await q
        .selectFrom('app.products')
        .select(sql<number>`purchase::float8`.as('purchase'))
        .where('id', '=', line.productId)
        .executeTakeFirst();
      return Number(prod?.purchase ?? 0);
    } else {
      const needed = Math.abs(line.delta);
      const r = await q
        .updateTable('app.stock_levels')
        .set({ qty: roundedSum(sql.ref('qty'), -needed), updatedAt: new Date() })
        .where('productId', '=', line.productId)
        .where('warehouseId', '=', line.warehouseId)
        .where('businessId', '=', businessId)
        .where('qty', '>=', needed)
        .executeTakeFirst();
      if (r.numUpdatedRows === 0n) throw new ConflictError('insufficient_stock');
      return undefined;
    }
  }
}
