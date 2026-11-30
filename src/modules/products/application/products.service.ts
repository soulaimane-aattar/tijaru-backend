import { Injectable } from '@nestjs/common';


import type { AuthUser } from '../../../common/auth/auth-user.type';
import { ConflictError, NotFoundError, ValidationError } from '../../../common/errors';
import { sumQty } from '../../../common/quantity';
import { LocalStorageService } from '../../../common/storage/local-storage.service';
import { Db } from '../../../database';
import type { AppMovementreason as MovementReason } from '../../../database/types';
import { StockLedgerService } from '../../stock-ledger/application/stock-ledger.service';
import { ProductsRepository, type ProductStockView } from '../domain/products.repository';
import type { AdjustProductInput } from '../dto/adjust.dto';
import type { CreateProductInput, ListProductsQuery, UpdateProductInput } from '../dto/product.dto';

/**
 * Maps the user-facing adjustment reason to the closest `MovementReason`.
 * The DB enum (achat|vente|transfert|peremption|ajustement|casse) is narrower
 * than what users pick from — the original reason is preserved in the
 * movement `ref` for audit clarity.
 */
const ADJUST_REASON_MAP: Record<AdjustProductInput['reason'], MovementReason> = {
  ecart: 'ajustement',
  casse: 'casse',
  perime: 'peremption',
  vol: 'casse',
  retour: 'ajustement',
};

type Paginated<T> = {
  items: T[];
  page: number;
  pageSize: number;
  total: number;
};

const DAY_MS = 86_400_000;

@Injectable()
export class ProductsService {
  constructor(
    private readonly products: ProductsRepository,
    private readonly ledger: StockLedgerService,
    private readonly db: Db,
    private readonly storage: LocalStorageService,
  ) {}

  async list(query: ListProductsQuery): Promise<Paginated<unknown>> {
    const { items: allMatching, total } = await this.products.findAllMatching({
      search: query.search,
      categoryId: query.categoryId,
      supplierId: query.supplierId,
      expiringBefore: query.expiringDays
        ? new Date(Date.now() + query.expiringDays * DAY_MS)
        : undefined,
      sort: query.sort,
      order: query.order,
    });

    // Low/out-of-stock depend on the sum across warehouses → business rule, applied here.
    const stockOf = (p: ProductStockView) => {
      const sum = sumQty(p.stockLevels, (l) => l.qty);
      return { low: sum <= p.minStock && sum > 0, out: sum === 0 };
    };

    let filtered = allMatching;
    if (query.lowStock) filtered = filtered.filter((p) => stockOf(p).low);
    if (query.outOfStock) filtered = filtered.filter((p) => stockOf(p).out);
    if (query.warehouseId) {
      filtered = filtered.filter((p) =>
        p.stockLevels.some((l) => l.warehouseId === query.warehouseId && l.qty > 0),
      );
    }

    const start = (query.page - 1) * query.pageSize;
    const items = filtered.slice(start, start + query.pageSize);
    const effectiveTotal =
      query.lowStock || query.outOfStock || query.warehouseId ? filtered.length : total;

    return { items, page: query.page, pageSize: query.pageSize, total: effectiveTotal };
  }

  async get(id: string): Promise<unknown> {
    const product = await this.products.findDetail(id);
    if (!product) throw new NotFoundError('Product', id);
    return product;
  }

  async findByBarcode(_actor: AuthUser, code: string): Promise<unknown> {
    const product = await this.products.findByBarcode(code);
    if (!product) throw new NotFoundError('product_not_found');
    return product;
  }

  /**
   * Optional opening stock goes through the ledger (not a raw stock_levels
   * insert) so it shows in movement history and seeds avgCost from `purchase`.
   */
  async create(user: AuthUser, input: CreateProductInput): Promise<unknown> {
    if (await this.products.hasBarcodeOrSkuConflict(input.barcode, input.sku)) {
      throw new ConflictError('Barcode or SKU already in use');
    }

    const opening = new Map<string, number>();
    for (const s of input.stock) {
      if (s.qty > 0) opening.set(s.warehouseId, (opening.get(s.warehouseId) ?? 0) + s.qty);
    }
    for (const warehouseId of opening.keys()) {
      if (!(await this.products.warehouseExists(warehouseId))) {
        throw new NotFoundError('Warehouse', warehouseId);
      }
    }

    return this.db.tx(async () => {
      const { stock: _opening, ...fields } = input;
      void _opening;
      const created = (await this.products.create(fields)) as { id: string };
      if (opening.size === 0) return created;
      await this.ledger.post({
        businessId: user.businessId,
        userId: user.id,
        type: 'in',
        reason: 'ajustement',
        ref: 'stock initial',
        lines: [...opening].map(([warehouseId, delta]) => ({
          productId: created.id,
          warehouseId,
          delta,
          unitCost: input.purchase,
        })),
      });
      return this.products.findDetail(created.id);
    });
  }

  async update(id: string, input: UpdateProductInput): Promise<unknown> {
    const existing = await this.products.findIdentity(id);
    if (!existing) throw new NotFoundError('Product', id);

    if (
      (input.barcode || input.sku) &&
      (await this.products.hasBarcodeOrSkuConflict(input.barcode, input.sku, id))
    ) {
      throw new ConflictError('Barcode or SKU already in use');
    }

    return this.products.update(id, input);
  }

  /**
   * Manual stock adjustment for one product at one warehouse. Posts a single
   * ledger line (positive delta → `in`, negative → `out`) so `StockLevel`
   * stays the single source of truth — this is the only sanctioned way to
   * correct stock outside of movements/POS/PO/inventory flows (fix B2).
   */
  async adjust(user: AuthUser, productId: string, input: AdjustProductInput): Promise<unknown> {
    const existing = await this.products.findIdentity(productId);
    if (!existing) throw new NotFoundError('Product', productId);

    if (!(await this.products.warehouseExists(input.warehouseId))) {
      throw new NotFoundError('Warehouse', input.warehouseId);
    }

    if (input.delta === 0) throw new ValidationError('adjust_delta_zero');

    const movements = await this.db.tx(async () => {
      const posted = await this.ledger.post({
        businessId: user.businessId,
        userId: user.id,
        type: input.delta > 0 ? 'in' : 'out',
        reason: ADJUST_REASON_MAP[input.reason],
        ref: input.note ? `${input.reason}: ${input.note}` : input.reason,
        lines: [{ productId, warehouseId: input.warehouseId, delta: input.delta }],
      });

      await this.products.logActivity({
        userId: user.id,
        action: 'stock.adjust',
        desc: `Ajustement ${input.delta > 0 ? '+' : ''}${input.delta} × ${existing.name} (${input.reason})`,
        ...(user.device !== undefined ? { device: user.device } : {}),
      });

      return posted;
    });

    return movements[0];
  }

  async remove(id: string): Promise<void> {
    const existing = await this.products.findIdentity(id);
    if (!existing) throw new NotFoundError('Product', id);
    await this.products.softDelete(id);
  }

  /**
   * Store a new product photo. Replaces any prior image — the old file is
   * removed best-effort so a stale blob never lingers when a user re-shoots.
   */
  async uploadImage(
    id: string,
    buffer: Buffer,
    businessId: string,
  ): Promise<{ imagePath: string }> {
    const existing = await this.products.findIdentity(id);
    if (!existing) throw new NotFoundError('Product', id);
    const ext = this.storage.sniffExtension(buffer);
    if (!ext) throw new ValidationError('Unsupported image format');
    const imagePath = await this.storage.save('products', businessId, buffer, ext);
    const previous = await this.products.setImagePath(id, imagePath);
    if (previous) {
      await this.storage.remove(previous).catch(() => undefined);
    }
    return { imagePath };
  }

  async deleteImage(id: string): Promise<void> {
    const existing = await this.products.findIdentity(id);
    if (!existing) throw new NotFoundError('Product', id);
    const previous = await this.products.clearImagePath(id);
    if (previous) {
      await this.storage.remove(previous).catch(() => undefined);
    }
  }

  async readImage(id: string): Promise<{ buffer: Buffer; ext: string }> {
    const path = await this.products.findImagePath(id);
    if (!path) throw new NotFoundError('ProductImage', id);
    return { buffer: await this.storage.read(path), ext: path.split('.').pop() ?? 'jpg' };
  }

  async duplicate(id: string): Promise<unknown> {
    const src = await this.products.findIdentity(id);
    if (!src) throw new NotFoundError('Product', id);
    const sku = `${src.sku}-COPY-${Date.now().toString(36).slice(-4).toUpperCase()}`;
    // Same barcode would conflict; suffix it. User must update it before real use.
    const barcode = src.barcode.slice(0, 12) + '0';
    return this.products.duplicateFrom(id, { name: `${src.name} (copie)`, sku, barcode });
  }
}
