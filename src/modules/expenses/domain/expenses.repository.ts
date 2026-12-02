/**
 * Port: persistence contract for the expenses business logic.
 *
 * `businessId` never appears here — implementations take it from the request tenant (`Db.businessId`).
 */

import type { ExpenseStatus, ListExpensesQuery } from '../dto/expense.dto';

export type CreateExpenseData = {
  date: Date;
  amount: number;
  taxAmount?: number | undefined;
  category: string;
  supplierId?: string | undefined;
  warehouseId?: string | undefined;
  merchantName?: string | undefined;
  note?: string | undefined;
  paymentMethod: string;
  receiptPath?: string | undefined;
  receiptHash?: string | undefined;
  ocrStatus?: string | undefined;
  ocrRaw?: unknown;
  createdById: string;
  status: ExpenseStatus;
  submittedAt?: Date | undefined;
  decidedById?: string | undefined;
  decidedAt?: Date | undefined;
};

export type UpdateExpenseData = {
  [K in keyof Omit<CreateExpenseData, 'createdById' | 'status' | 'submittedAt' | 'decidedById' | 'decidedAt'>]?: CreateExpenseData[K] | undefined;
};

/** Minimal projection the service needs for existence checks and file cleanup. */
export type ExpenseRef = { id: string; receiptPath: string | null; businessId: string };

/** Fields shown when warning the user that a scanned receipt already exists. */
export type ExpenseDuplicate = {
  id: string;
  date: Date;
  amount: unknown;
  merchantName: string | null;
};

/** What the workflow needs to decide who may do what to an expense. */
export type ExpenseState = {
  id: string;
  createdById: string;
  status: ExpenseStatus;
  receiptPath: string | null;
  amount: number;
  label: string;
};

export type ExpenseEventAction = 'created' | 'updated' | 'submitted' | 'approved' | 'auto_approved' | 'refused' | 'reset';

export type ExpenseEvent = {
  id: string;
  action: ExpenseEventAction;
  detail: Record<string, unknown>;
  createdAt: Date;
  actor: { id: string; name: string } | null;
};

export type WorkflowPatch = {
  status: ExpenseStatus;
  submittedAt?: Date | null;
  decidedById?: string | null;
  decidedAt?: Date | null;
  refuseReason?: string | null;
};

/** Spend only counts approved expenses; `pending` is what still awaits a decision. */
export type ExpenseSummary = {
  total: number;
  byCategory: { category: string; total: number }[];
  pending: { count: number; total: number };
};

export abstract class ExpensesRepository {
  /** Most recent first, capped. */
  abstract findAll(query: ListExpensesQuery): Promise<unknown[]>;

  abstract findDetail(id: string): Promise<unknown | null>;

  abstract findById(id: string): Promise<ExpenseRef | null>;

  /** Most recent expense (in the current tenant) that stored the same receipt bytes. */
  abstract findByReceiptHash(hash: string): Promise<ExpenseDuplicate | null>;

  abstract summary(query: ListExpensesQuery): Promise<ExpenseSummary>;

  abstract create(data: CreateExpenseData): Promise<unknown>;

  abstract findState(id: string): Promise<ExpenseState | null>;

  /** Move to a new status only if the row is still in `from` (guards concurrent decisions); rows changed. */
  abstract transition(id: string, from: ExpenseStatus[], patch: WorkflowPatch): Promise<number>;

  abstract addEvent(e: { expenseId: string; actorId: string; action: ExpenseEventAction; detail?: Record<string, unknown> }): Promise<void>;

  abstract listEvents(expenseId: string): Promise<ExpenseEvent[]>;

  /** Line in the global activity journal (who did what, readable). */
  abstract logActivity(a: { userId: string; action: string; desc: string; device?: string | undefined }): Promise<void>;

  /** Rows updated (0 when the expense does not exist). */
  abstract update(id: string, data: UpdateExpenseData): Promise<number>;

  /** Rows deleted (0 when the expense does not exist). */
  abstract delete(id: string): Promise<number>;

  // ── Expense photos ──

  abstract addPhoto(expenseId: string, path: string): Promise<{ id: string }>;

  abstract listPhotos(expenseId: string): Promise<{ id: string; path: string; createdAt: Date }[]>;

  abstract findPhoto(photoId: string): Promise<{ id: string; path: string; expenseId: string } | null>;

  abstract deletePhoto(photoId: string): Promise<number>;
}
