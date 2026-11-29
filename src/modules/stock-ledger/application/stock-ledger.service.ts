import { Injectable } from '@nestjs/common';
import { type Kysely, sql } from 'kysely';

import { ConflictError, ValidationError } from '../../../common/errors';
import { round3, roundedSum } from '../../../common/quantity';
import { Db } from '../../../database';
import { newId } from '../../../database/ids';
import type { DB } from '../../../database/types';
import { camelRow } from '../../row-case';
import { allocateFifo, type FifoResult } from '../domain/fifo';
import type { LedgerLine, LedgerMovement, LedgerPost } from '../domain/stock-ledger.types';

@Injectable()
export class StockLedgerService {
  constructor(private readonly db: Db) {}

  /** Joins the ambient request transaction (or opens one), so stock + movement rows stay atomic with the caller's work. */
  async post(input: LedgerPost): Promise<LedgerMovement[]> {
    if (input.type === 'transfer' && !input.toWarehouseId) {
      throw new ValidationError('transfer_missing_destination');
    }
    if (input.type === 'transfer' && input.lines.some((l) => l.delta > 0)) {
      throw new ValidationError('transfer_qty_must_be_negative');
    }
    return this.db.tx(async (q) => {
      const movements: LedgerMovement[] = new Array(input.lines.length);
      const at = input.date ?? new Date();
      const bid = input.businessId;
      // Deterministic apply order: tickets with lines [A,B] and [B,A] take row locks in the same order.
      const order = input.lines
        .map((line, i) => ({ line, i }))
        .sort(
          (x, y) =>
            cmp(x.line.productId, y.line.productId) ||
            cmp(x.line.warehouseId, y.line.warehouseId) ||
            x.i - y.i,
        );
      for (const { line, i } of order) {
        const toWh = input.type === 'transfer' ? (input.toWarehouseId as string) : null;
        if (toWh && line.delta !== 0) {
          // Both level rows in ascending warehouse order, whatever the direction (no opposite-transfer deadlock).
          await q
            .selectFrom('app.stock_levels')
            .select('warehouseId')
            .where('productId', '=', line.productId)
            .where('businessId', '=', bid)
            .where('warehouseId', 'in', [line.warehouseId, toWh])
            .orderBy('warehouseId')
            .forUpdate()
            .execute();
        }
        const src = await this.applyDelta(q, bid, line);
        const row = await q
          .insertInto('app.movements')
          .values({
            id: newId(),
            business_id: bid,
            userId: input.userId,
            type: input.type,
            reason: input.reason,
            ref: input.ref ?? null,
            date: at,
            productId: line.productId,
            warehouseId: line.warehouseId,
            qty: Math.abs(line.delta),
            toWarehouseId: toWh,
            batch: line.batch ?? null,
            expiry: line.expiry ?? null,
            unit_cost: src.cost ?? src.fifo?.unitCost ?? null,
            unit_price: toWh ? null : (line.unitPrice ?? null),
          })
          .returningAll()
          .executeTakeFirstOrThrow();
        await this.record(q, input, line, src, row.id, at);
        await this.refreshAvgCost(q, bid, line);
        if (toWh && src.fifo) {
          // Destination takes the consumed slices as lots: same cost, age, batch and expiry as the source lots.
          const dest = { ...line, warehouseId: toWh };
          await this.increaseLevel(q, bid, dest, -line.delta);
          for (const s of src.fifo.slices) {
            const from = src.lots?.get(s.lotId);
            await q
              .insertInto('app.stock_lots')
              .values({
                id: newId(),
                business_id: bid,
                product_id: line.productId,
                warehouse_id: toWh,
                origin: 'transfer',
                qty_received: s.qty,
                qty_remaining: s.qty,
                unit_cost: s.unitCost,
                received_at: from?.received_at ?? at,
                batch: from?.batch ?? null,
                expiry: from?.expiry ?? null,
                source_movement_id: row.id,
              })
              .execute();
          }
          await this.refreshAvgCost(q, bid, dest);
        }
        movements[i] = camelRow(row);
      }
      return movements;
    });
  }

  /** Writes what a level change implies on the lots: a new lot for an increase, consumption rows for a decrease. */
  private async record(
    q: Kysely<DB>,
    input: LedgerPost,
    line: LedgerLine,
    applied: Applied,
    movementId: string,
    at: Date,
  ): Promise<void> {
    if (applied.cost !== undefined)
      await this.openLot(q, input, line, applied.cost, movementId, at);
    if (applied.fifo && applied.fifo.slices.length > 0) {
      await q
        .insertInto('app.lot_consumptions')
        .values(
          applied.fifo.slices.map((s) => ({
            id: newId(),
            business_id: input.businessId,
            movement_id: movementId,
            lot_id: s.lotId,
            qty: s.qty,
            unit_cost: s.unitCost,
          })),
        )
        .execute();
    }
  }

  /** Derived value kept for existing readers: weighted average cost of what is left in the level's lots. */
  private async refreshAvgCost(q: Kysely<DB>, businessId: string, line: LedgerLine): Promise<void> {
    await q
      .updateTable('app.stock_levels')
      .set({
        avgCost: sql<number>`coalesce((
          SELECT sum(l.qty_remaining::numeric * l.unit_cost) / nullif(sum(l.qty_remaining::numeric), 0)
          FROM app.stock_lots l
          WHERE l.business_id = ${businessId} AND l.product_id = ${line.productId}
            AND l.warehouse_id = ${line.warehouseId} AND l.qty_remaining > 0), 0)`,
      })
      .where('productId', '=', line.productId)
      .where('warehouseId', '=', line.warehouseId)
      .where('businessId', '=', businessId)
      .execute();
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
      input.reason === 'achat' ? 'purchase' : input.reason === 'retour' ? 'return' : 'adjustment';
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

  /** Adds `by` to the level (creating it) and returns the row as it was before. FOR UPDATE: the level row is the lock every post takes first. */
  private async increaseLevel(
    q: Kysely<DB>,
    businessId: string,
    line: LedgerLine,
    by: number,
  ): Promise<{ qty: number; avgCost: number } | undefined> {
    const existing = await q
      .selectFrom('app.stock_levels')
      .select(['qty', sql<number>`"avgCost"::float8`.as('avgCost')])
      .where('productId', '=', line.productId)
      .where('warehouseId', '=', line.warehouseId)
      .where('businessId', '=', businessId)
      .forUpdate()
      .executeTakeFirst();
    await q
      .insertInto('app.stock_levels')
      .values({
        productId: line.productId,
        warehouseId: line.warehouseId,
        businessId,
        qty: round3(by),
        updatedAt: new Date(),
      })
      .onConflict((oc) =>
        oc.columns(['productId', 'warehouseId']).doUpdateSet(() => ({
          qty: roundedSum(sql.ref('app.stock_levels.qty'), by),
          updatedAt: new Date(),
        })),
      )
      .execute();
    return existing;
  }

  /**
   * Applies the stock-level change. Increase → returns the cost the new lot must carry.
   * Decrease → consumes lots FIFO and returns the slices. Lock order is fixed (level row, then
   * lots oldest first) so concurrent posts on the same product+warehouse cannot deadlock.
   */
  private async applyDelta(q: Kysely<DB>, businessId: string, line: LedgerLine): Promise<Applied> {
    if (line.delta === 0) return {};
    if (line.delta > 0) {
      const existing = await this.increaseLevel(q, businessId, line, line.delta);
      // Lot cost: explicit line cost, else the level's current average, else the catalogue purchase price.
      if (line.unitCost != null) return { cost: line.unitCost };
      if (Number(existing?.avgCost ?? 0) > 0) return { cost: Number(existing?.avgCost) };
      const prod = await q
        .selectFrom('app.products')
        .select(sql<number>`purchase::float8`.as('purchase'))
        .where('id', '=', line.productId)
        .executeTakeFirst();
      return { cost: Number(prod?.purchase ?? 0) };
    }
    const needed = Math.abs(line.delta);
    // The conditional decrement is the stock guard and takes the level row lock.
    const r = await q
      .updateTable('app.stock_levels')
      .set({ qty: roundedSum(sql.ref('qty'), -needed), updatedAt: new Date() })
      .where('productId', '=', line.productId)
      .where('warehouseId', '=', line.warehouseId)
      .where('businessId', '=', businessId)
      .where('qty', '>=', needed)
      .executeTakeFirst();
    if (r.numUpdatedRows === 0n) throw new ConflictError('insufficient_stock');
    const lots = await q
      .selectFrom('app.stock_lots')
      .select([
        'id',
        'qty_remaining',
        'received_at',
        'batch',
        'expiry',
        sql<number>`unit_cost::float8`.as('unit_cost'),
      ])
      .where('business_id', '=', businessId)
      .where('product_id', '=', line.productId)
      .where('warehouse_id', '=', line.warehouseId)
      .where('qty_remaining', '>', 0)
      .orderBy('received_at')
      .orderBy('id')
      .forUpdate()
      .execute();
    const fifo = allocateFifo(
      lots.map((l) => ({ id: l.id, qtyRemaining: l.qty_remaining, unitCost: Number(l.unit_cost) })),
      needed,
    );
    // Lots no longer cover the level: the invariant is broken, never sell from thin air.
    if (fifo.shortfall > 0) throw new ConflictError('lot_mismatch');
    for (const s of fifo.slices) {
      const u = await q
        .updateTable('app.stock_lots')
        .set({ qty_remaining: roundedSum(sql.ref('qty_remaining'), -s.qty) })
        .where('id', '=', s.lotId)
        .where('business_id', '=', businessId)
        .where('qty_remaining', '>=', s.qty)
        .executeTakeFirst();
      if (u.numUpdatedRows === 0n) throw new ConflictError('lot_mismatch');
    }
    return { fifo, lots: new Map(lots.map((l) => [l.id, l])) };
  }
}

type Applied = {
  cost?: number;
  fifo?: FifoResult;
  lots?: Map<string, { received_at: Date; batch: string | null; expiry: string | Date | null }>;
};

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
