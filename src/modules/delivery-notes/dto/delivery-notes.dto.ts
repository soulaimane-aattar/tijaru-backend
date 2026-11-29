import { z } from 'zod';

import { zQty, zQtyOrZero } from '../../../common/quantity';

export const DeliveryNoteTypeSchema = z.enum(['order', 'out', 'in_', 'retour']);
export type DeliveryNoteType = z.infer<typeof DeliveryNoteTypeSchema>;

/** RT (retour) notes are created exclusively through `POST :id/return`. */
export const CreatableDeliveryNoteTypeSchema = z.enum(['order', 'out', 'in_']);

export const DeliveryNoteStatusSchema = z.enum([
  'prepared',
  'sent',
  'shipped',
  'partial',
  'delivered',
  'closed',
  'cancelled',
]);
export type DeliveryNoteStatus = z.infer<typeof DeliveryNoteStatusSchema>;

export const DeliveryNoteLineInputSchema = z.object({
  productId: z.string().cuid(),
  label: z.string().min(1).max(200),
  ordered: zQty,
  sent: zQtyOrZero.default(0),
  unitPrice: z.number().nonnegative().optional(),
});
export type DeliveryNoteLineInput = z.infer<typeof DeliveryNoteLineInputSchema>;

export const CreateDeliveryNoteSchema = z
  .object({
    type: CreatableDeliveryNoteTypeSchema,
    date: z.coerce.date().optional(),
    customerId: z.string().cuid().optional(),
    supplierId: z.string().cuid().optional(),
    sourceRef: z.string().max(60).optional(),
    carrier: z.string().max(120).optional(),
    notes: z.string().max(2000).optional(),
    status: DeliveryNoteStatusSchema.default('prepared'),
    lines: z.array(DeliveryNoteLineInputSchema).min(1),
  })
  .superRefine((d, ctx) => {
    if (d.type === 'out' && !d.customerId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['customerId'],
        message: 'Delivery notes (out) require a customer',
      });
    }
    if ((d.type === 'in_' || d.type === 'order') && !d.supplierId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['supplierId'],
        message: 'Purchase / receipt notes require a supplier',
      });
    }
  });
export type CreateDeliveryNoteInput = z.infer<typeof CreateDeliveryNoteSchema>;

export const UpdateSentSchema = z.object({
  lineId: z.string().cuid(),
  sent: zQtyOrZero,
});
export type UpdateSentInput = z.infer<typeof UpdateSentSchema>;

/** Object wrapper so the body survives the global class-validator whitelist pipe. */
export const SetStatusSchema = z.object({
  status: DeliveryNoteStatusSchema,
});
export type SetStatusInput = z.infer<typeof SetStatusSchema>;

export const SignSchema = z.object({ warehouseId: z.string().min(1).optional() }).default({});
export type SignInput = z.infer<typeof SignSchema>;

export const BonPaymentMethodSchema = z.enum(['cash', 'card', 'transfer', 'other']);
export type BonPaymentMethod = z.infer<typeof BonPaymentMethodSchema>;

export const AddPaymentSchema = z.object({
  amount: z.number().positive(),
  method: BonPaymentMethodSchema.default('cash'),
  note: z.string().max(500).optional(),
});
export type AddPaymentInput = z.infer<typeof AddPaymentSchema>;

export const CreateReturnSchema = z.object({
  lines: z
    .array(
      z.object({
        lineId: z.string().cuid(),
        qty: zQty,
      }),
    )
    .min(1),
  notes: z.string().max(2000).optional(),
});
export type CreateReturnInput = z.infer<typeof CreateReturnSchema>;

export const UpdateDeliveryNoteSchema = z.object({
  date: z.coerce.date().optional(),
  customerId: z.string().cuid().optional(),
  supplierId: z.string().cuid().optional(),
  sourceRef: z.string().max(60).optional(),
  carrier: z.string().max(120).optional(),
  notes: z.string().max(2000).optional(),
  lines: z.array(DeliveryNoteLineInputSchema).min(1).optional(),
});
export type UpdateDeliveryNoteInput = z.infer<typeof UpdateDeliveryNoteSchema>;

export const ListDeliveryNotesQuerySchema = z.object({
  type: DeliveryNoteTypeSchema.optional(),
  status: DeliveryNoteStatusSchema.optional(),
  partyId: z.string().cuid().optional(),
  search: z.string().max(120).optional(),
  /** Inclusive yyyy-mm-dd bounds on the bon date. */
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  /** '1' = only bons still awaiting signature (not signed, not cancelled). */
  unsigned: z.literal('1').optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
});
export type ListDeliveryNotesQuery = z.infer<typeof ListDeliveryNotesQuerySchema>;
