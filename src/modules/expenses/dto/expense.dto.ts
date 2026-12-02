import { z } from 'zod';

export const PAYMENT_METHODS = ['cash', 'card', 'credit', 'split'] as const;

/** Odoo hr_expense flow: draft → submitted → approved | refused (refused/submitted can be reset to draft). */
export const EXPENSE_STATUSES = ['draft', 'submitted', 'approved', 'refused'] as const;
export type ExpenseStatus = (typeof EXPENSE_STATUSES)[number];

/**
 * Categories are per-tenant configurable — validated in the service layer
 * against `ExpenseCategoryDef` rows the tenant owns, not against a hard-coded enum.
 */
const CategoryKey = z
  .string()
  .min(1)
  .max(40)
  .regex(/^[a-z0-9][a-z0-9_-]*$/, 'category must be lowercase slug');

export const CreateExpenseSchema = z.object({
  date: z.coerce.date(),
  amount: z.number().positive().max(99_999_999),
  taxAmount: z.number().min(0).max(99_999_999).optional(),
  category: CategoryKey.default('other'),
  supplierId: z.string().cuid().optional(),
  warehouseId: z.string().cuid().optional(),
  merchantName: z.string().max(160).optional(),
  note: z.string().max(1000).optional(),
  paymentMethod: z.enum(PAYMENT_METHODS).default('cash'),
  /** Relative path returned by `POST /expenses/scan`. */
  receiptPath: z.string().max(300).optional(),
  /** sha256 of the receipt bytes, returned by `POST /expenses/scan`. */
  receiptHash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  /** Save as draft instead of submitting for approval right away. */
  draft: z.boolean().optional(),
});
export type CreateExpenseInput = z.infer<typeof CreateExpenseSchema>;

export const UpdateExpenseSchema = CreateExpenseSchema.omit({ draft: true }).partial();
export type UpdateExpenseInput = z.infer<typeof UpdateExpenseSchema>;

export const ListExpensesSchema = z.object({
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
  category: CategoryKey.optional(),
  createdById: z.string().optional(),
  /** One status or a comma-separated list (e.g. `draft,submitted,refused` = not approved). */
  status: z
    .string()
    .transform((v) => v.split(',').map((x) => x.trim()).filter(Boolean))
    .pipe(z.array(z.enum(EXPENSE_STATUSES)).min(1).max(EXPENSE_STATUSES.length))
    .optional(),
});
export type ListExpensesQuery = z.infer<typeof ListExpensesSchema>;

/** A refusal always carries a reason the employee can read (Odoo's refuse wizard). */
export const RefuseExpenseSchema = z.object({ reason: z.string().trim().min(3).max(500) });
export type RefuseExpenseInput = z.infer<typeof RefuseExpenseSchema>;
