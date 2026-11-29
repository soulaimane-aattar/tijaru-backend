import { z } from 'zod';

export const ListLotsQuerySchema = z.object({
  warehouseId: z.string().min(1).optional(),
  includeEmpty: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),
});
export type ListLotsQuery = z.infer<typeof ListLotsQuerySchema>;

export const UpdateLotCostSchema = z.object({ unitCost: z.number().min(0).max(9_999_999) });
export type UpdateLotCostInput = z.infer<typeof UpdateLotCostSchema>;

export type LotDto = {
  id: string;
  warehouseId: string;
  warehouseName: string;
  origin: 'purchase' | 'opening' | 'adjustment' | 'return' | 'transfer';
  receivedAt: string;
  batch: string | null;
  expiry: string | null;
  qtyReceived: number;
  qtyRemaining: number;
  unitCost: number;
  soldQty: number;
  revenue: number;
  cogs: number;
  gain: number;
  lostQty: number;
};

export type ProductLotsDto = {
  productId: string;
  unit: string;
  onHand: number;
  stockValue: number;
  lots: LotDto[];
};
