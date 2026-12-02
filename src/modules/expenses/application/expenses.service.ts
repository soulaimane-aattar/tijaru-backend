import { createHash } from 'node:crypto';

import { Injectable, Logger } from '@nestjs/common';
import sharp from 'sharp';

import type { AuthUser } from '../../../common/auth/auth-user.type';
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from '../../../common/errors';
import { LocalStorageService } from '../../../common/storage/local-storage.service';
import { hasPermission } from '../../../domain/permissions';
import { ExpenseCategoriesRepository } from '../../expense-categories/domain/expense-categories.repository';
import { BusinessInfoLookup } from '../domain/business-info.lookup';
import {
  ExpensesRepository,
  type ExpenseDuplicate,
  type ExpenseEvent,
  type ExpenseState,
  type ExpenseSummary,
} from '../domain/expenses.repository';
import { OcrProvider, type OcrSuggestion } from '../domain/ocr.provider';
import type {
  ExpenseStatus,
  CreateExpenseInput,
  ListExpensesQuery,
  UpdateExpenseInput,
} from '../dto/expense.dto';

import type { PdfExpenseReport, PdfReceipt } from './expense-report-pdf.service';

export type ScanDuplicate = {
  id: string;
  date: string;
  amount: number;
  merchantName: string | null;
};

export type ScanResult = {
  receiptPath: string;
  receiptHash: string;
  ocrStatus: 'done' | 'failed' | 'skipped';
  suggestion: OcrSuggestion | null;
  /** Set when a prior expense in this tenant stored the same receipt bytes. */
  duplicate: ScanDuplicate | null;
};

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const QUARTER_RE = /^\d{4}-Q[1-4]$/;

const QUARTER_MONTH_LABEL_FR: Record<1 | 2 | 3 | 4, string> = {
  1: 'Jan–Mar',
  2: 'Avr–Juin',
  3: 'Juil–Sep',
  4: 'Oct–Déc',
};

/** Fields of an Expense row the monthly report consumes. */
type ReportRow = {
  date: Date;
  category: string;
  merchantName: string | null;
  paymentMethod: string;
  amount: unknown;
  taxAmount: unknown;
  receiptPath: string | null;
};

/** The authenticated caller, as far as the expense rules care. */
export type Actor = Pick<AuthUser, 'id' | 'role' | 'overrides' | 'device'>;

@Injectable()
export class ExpensesService {
  private readonly log = new Logger(ExpensesService.name);

  constructor(
    private readonly expenses: ExpensesRepository,
    private readonly storage: LocalStorageService,
    private readonly ocr: OcrProvider,
    private readonly businessInfo: BusinessInfoLookup,
    private readonly categories: ExpenseCategoriesRepository,
  ) {}

  list(query: ListExpensesQuery): Promise<unknown[]> {
    return this.expenses.findAll(query);
  }

  summary(query: ListExpensesQuery): Promise<ExpenseSummary> {
    return this.expenses.summary(query);
  }

  // ── Access + workflow (Odoo hr_expense model: draft → submitted → approved | refused) ──

  private canViewAll = (u: Actor): boolean => hasPermission(u, 'expenses.viewAll');

  /**
   * An expense is visible to its creator and to anyone with `expenses.viewAll`.
   * Anyone else gets 404 (not 403): another employee's expense must not even be confirmed to exist.
   */
  private async accessible(id: string, actor: Actor): Promise<ExpenseState> {
    const s = await this.expenses.findState(id);
    if (!s || (!this.canViewAll(actor) && s.createdById !== actor.id)) throw new NotFoundError('Expense', id);
    return s;
  }

  private async record(
    s: ExpenseState,
    actor: Actor,
    action: Parameters<ExpensesRepository['addEvent']>[0]['action'],
    detail: Record<string, unknown>,
    verb: string,
  ): Promise<void> {
    await this.expenses.addEvent({ expenseId: s.id, actorId: actor.id, action, detail });
    await this.expenses.logActivity({
      userId: actor.id,
      action: `expense.${action}`,
      desc: `Dépense « ${s.label} » ${s.amount.toFixed(2)} MAD : ${verb}`,
      ...(actor.device !== undefined ? { device: actor.device } : {}),
    });
  }

  private assertStatus(s: ExpenseState, allowed: ExpenseStatus[], what: string): void {
    if (!allowed.includes(s.status)) {
      throw new ConflictError(`Cannot ${what} an expense that is ${s.status}`);
    }
  }

  /**
   * Editing or deleting a draft/refused expense is the creator's job (Odoo: approvers decide, they do not rewrite
   * someone else's expense). The owner may step in.
   */
  private assertCanModify(s: ExpenseState, actor: Actor): void {
    if (s.createdById !== actor.id && actor.role !== 'owner') {
      throw new ForbiddenError('Only the creator or the owner can modify this expense');
    }
  }

  /** Approving/refusing: needs the capability, and nobody but the owner may decide on their own expense. */
  private assertCanDecide(s: ExpenseState, actor: Actor): void {
    if (!hasPermission(actor, 'expenses.approve')) throw new ForbiddenError('Missing capability: expenses.approve');
    if (s.createdById === actor.id && actor.role !== 'owner') {
      throw new ForbiddenError('You cannot approve or refuse your own expense — the owner must');
    }
  }

  async get(id: string, actor: Actor): Promise<unknown> {
    await this.accessible(id, actor);
    const found = await this.expenses.findDetail(id);
    if (!found) throw new NotFoundError('Expense', id);
    return found;
  }

  async history(id: string, actor: Actor): Promise<ExpenseEvent[]> {
    await this.accessible(id, actor);
    return this.expenses.listEvents(id);
  }

  async create(input: CreateExpenseInput, actor: Actor): Promise<unknown> {
    await this.assertCategoryUsable(input.category);
    const { draft, ...data } = input;
    // The owner is the approver of last resort: their own expenses are approved on the spot.
    const auto = !draft && actor.role === 'owner';
    const status: ExpenseStatus = draft ? 'draft' : auto ? 'approved' : 'submitted';
    const now = new Date();
    const created = (await this.expenses.create({
      ...data,
      createdById: actor.id,
      status,
      ...(draft ? {} : { submittedAt: now }),
      ...(auto ? { decidedById: actor.id, decidedAt: now } : {}),
    })) as { id: string };
    const s: ExpenseState = { id: created.id, createdById: actor.id, status, receiptPath: null, amount: input.amount, label: input.merchantName ?? input.category };
    await this.record(s, actor, 'created', { status }, 'créée');
    if (auto) await this.record(s, actor, 'auto_approved', {}, 'approuvée automatiquement (propriétaire)');
    else if (!draft) await this.record(s, actor, 'submitted', {}, 'soumise pour validation');
    return created;
  }

  async update(id: string, input: UpdateExpenseInput, actor: Actor): Promise<unknown> {
    const s = await this.accessible(id, actor);
    this.assertCanModify(s, actor);
    this.assertStatus(s, ['draft'], 'edit');
    if (input.category !== undefined) await this.assertCategoryUsable(input.category);
    // Replacing the receipt orphans the old file — drop it, best-effort.
    const prior = (await this.expenses.findDetail(id)) as Record<string, unknown> | null;
    const updated = await this.expenses.update(id, input);
    if (updated === 0) throw new NotFoundError('Expense', id);
    if (input.receiptPath && prior?.receiptPath && prior.receiptPath !== input.receiptPath) {
      await this.storage.remove(String(prior.receiptPath)).catch(() => undefined);
    }
    // Field-level change log (Odoo `tracking=True` equivalent): old → new for what actually changed.
    const changes: Record<string, { from: unknown; to: unknown }> = {};
    for (const [k, v] of Object.entries(input)) {
      if (k === 'receiptPath' || k === 'receiptHash' || v === undefined) continue;
      const before = prior?.[k];
      const norm = (x: unknown): string => (x instanceof Date ? x.toISOString().slice(0, 10) : String(x ?? ''));
      if (norm(before) !== norm(v)) changes[k] = { from: before instanceof Date ? before.toISOString() : (before ?? null), to: v instanceof Date ? v.toISOString() : v };
    }
    if (Object.keys(changes).length) await this.record(s, actor, 'updated', { changes }, 'modifiée');
    return this.expenses.findDetail(id);
  }

  /** draft → submitted (the owner's own draft is approved straight away). */
  async submit(id: string, actor: Actor): Promise<unknown> {
    const s = await this.accessible(id, actor);
    this.assertStatus(s, ['draft'], 'submit');
    const now = new Date();
    const auto = actor.role === 'owner' && s.createdById === actor.id;
    const changed = await this.expenses.transition(id, ['draft'], {
      status: auto ? 'approved' : 'submitted',
      submittedAt: now,
      ...(auto ? { decidedById: actor.id, decidedAt: now } : {}),
    });
    if (!changed) throw new ConflictError('Expense changed concurrently');
    await this.record(s, actor, auto ? 'auto_approved' : 'submitted', {}, auto ? 'approuvée automatiquement (propriétaire)' : 'soumise pour validation');
    return this.expenses.findDetail(id);
  }

  async approve(id: string, actor: Actor): Promise<unknown> {
    const s = await this.accessible(id, actor);
    this.assertCanDecide(s, actor);
    this.assertStatus(s, ['submitted'], 'approve');
    const changed = await this.expenses.transition(id, ['submitted'], { status: 'approved', decidedById: actor.id, decidedAt: new Date(), refuseReason: null });
    if (!changed) throw new ConflictError('Expense already decided');
    await this.record(s, actor, 'approved', {}, 'approuvée');
    return this.expenses.findDetail(id);
  }

  async refuse(id: string, reason: string, actor: Actor): Promise<unknown> {
    const s = await this.accessible(id, actor);
    this.assertCanDecide(s, actor);
    this.assertStatus(s, ['submitted'], 'refuse');
    const changed = await this.expenses.transition(id, ['submitted'], { status: 'refused', decidedById: actor.id, decidedAt: new Date(), refuseReason: reason });
    if (!changed) throw new ConflictError('Expense already decided');
    await this.record(s, actor, 'refused', { reason }, `refusée (${reason})`);
    return this.expenses.findDetail(id);
  }

  /**
   * Back to draft so it can be corrected and resubmitted. The creator may recall their own submitted/refused
   * expense; only an approver may reopen an approved one (never their own, unless owner).
   */
  async reset(id: string, actor: Actor): Promise<unknown> {
    const s = await this.accessible(id, actor);
    this.assertStatus(s, ['submitted', 'refused', 'approved'], 'reset');
    const isCreator = s.createdById === actor.id;
    const approver = hasPermission(actor, 'expenses.approve');
    if (s.status === 'approved') {
      this.assertCanDecide(s, actor);
    } else if (!isCreator && !approver) {
      throw new ForbiddenError('Only the creator or an approver can reset this expense');
    }
    const changed = await this.expenses.transition(id, ['submitted', 'refused', 'approved'], {
      status: 'draft', submittedAt: null, decidedById: null, decidedAt: null, refuseReason: null,
    });
    if (!changed) throw new ConflictError('Expense changed concurrently');
    await this.record(s, actor, 'reset', { from: s.status }, 'remise en brouillon');
    return this.expenses.findDetail(id);
  }

  /**
   * A category the tenant has archived (or never defined) must not accept new
   * writes — but historical rows keep their key, so we do not touch existing data.
   */
  private async assertCategoryUsable(key: string): Promise<void> {
    const found = await this.categories.findByKey(key);
    if (!found) throw new ValidationError(`Unknown expense category: ${key}`);
    if (found.archived) throw new ValidationError(`Archived expense category: ${key}`);
  }

  async remove(id: string, actor: Actor): Promise<void> {
    const found = await this.accessible(id, actor);
    this.assertCanModify(found, actor);
    // Submitted/approved expenses are part of the approval record: reset to draft first.
    this.assertStatus(found, ['draft', 'refused'], 'delete');
    await this.expenses.logActivity({
      userId: actor.id,
      action: 'expense.deleted',
      desc: `Dépense « ${found.label} » ${found.amount.toFixed(2)} MAD : supprimée`,
      ...(actor.device !== undefined ? { device: actor.device } : {}),
    });
    await this.expenses.delete(id);
    if (found.receiptPath) {
      // Best effort: a missing or unreadable file must not block the delete.
      await this.storage.remove(found.receiptPath).catch(() => undefined);
    }
  }

  /**
   * Store a receipt photo and return a best-effort field suggestion.
   *
   * Deliberately does NOT create an Expense: OCR output is a draft the user has
   * to confirm, and saving it silently would put unverified numbers in the books.
   */
  async scan(buffer: Buffer, businessId: string, uploadOnly = false): Promise<ScanResult> {
    const ext = this.storage.sniffFileExtension(buffer);
    if (!ext) throw new ValidationError('Unsupported file format');

    if (ext === 'pdf' && !uploadOnly) {
      throw new ValidationError('PDF receipts cannot be scanned — use uploadOnly=true');
    }

    const receiptHash = createHash('sha256').update(buffer).digest('hex');
    const prior = await this.expenses.findByReceiptHash(receiptHash);
    const receiptPath = await this.storage.save('receipts', businessId, buffer, ext);

    if (uploadOnly) {
      return {
        receiptPath,
        receiptHash,
        ocrStatus: 'skipped',
        suggestion: null,
        duplicate: prior ? this.toDuplicate(prior) : null,
      };
    }

    const result = await this.ocr.extract(buffer, `receipt.${ext}`);
    return {
      receiptPath,
      receiptHash,
      ocrStatus: result.status,
      suggestion: result.suggestion,
      duplicate: prior ? this.toDuplicate(prior) : null,
    };
  }

  private toDuplicate(row: ExpenseDuplicate): ScanDuplicate {
    return {
      id: row.id,
      date: row.date.toISOString(),
      amount: Number(row.amount),
      merchantName: row.merchantName,
    };
  }

  /**
   * Everything the monthly report PDF needs, fully resolved: the month's
   * expenses (oldest first), per-category totals, business letterhead, and
   * receipt bytes. Receipts degrade to `null` rather than failing the report —
   * a deleted file must not block the export. webp is converted to png because
   * pdfkit embeds only JPEG and PNG.
   */
  async monthlyReportData(month: string, businessId: string): Promise<PdfExpenseReport> {
    if (!MONTH_RE.test(month)) throw new ValidationError('month must be YYYY-MM');
    const [year, mon] = month.split('-').map(Number) as [number, number];
    const from = new Date(Date.UTC(year, mon - 1, 1));
    const to = new Date(Date.UTC(year, mon, 0, 23, 59, 59, 999));
    return this.assembleReport({
      period: month,
      title: `Rapport des dépenses — ${month}`,
      from,
      to,
      businessId,
    });
  }

  /** Same shape as monthlyReportData but spans a calendar quarter (`YYYY-Qn`). */
  async quarterlyReportData(quarter: string, businessId: string): Promise<PdfExpenseReport> {
    if (!QUARTER_RE.test(quarter)) throw new ValidationError('quarter must be YYYY-Qn');
    const year = Number(quarter.slice(0, 4));
    const q = Number(quarter.slice(6)) as 1 | 2 | 3 | 4;
    const startMonth = (q - 1) * 3;
    const from = new Date(Date.UTC(year, startMonth, 1));
    const to = new Date(Date.UTC(year, startMonth + 3, 0, 23, 59, 59, 999));
    return this.assembleReport({
      period: quarter,
      title: `Rapport trimestriel — ${year} Q${q} (${QUARTER_MONTH_LABEL_FR[q]})`,
      from,
      to,
      businessId,
    });
  }

  private async assembleReport(args: {
    period: string;
    title: string;
    from: Date;
    to: Date;
    businessId: string;
  }): Promise<PdfExpenseReport> {
    const { period, title, from, to, businessId } = args;
    const [rows, totals, business] = await Promise.all([
      this.expenses.findAll({ from, to, status: ['approved'] }) as Promise<ReportRow[]>,
      this.expenses.summary({ from, to }),
      this.businessInfo.get(businessId),
    ]);

    const lines = await Promise.all(
      rows.reverse().map(async (row) => ({
        date: row.date,
        category: row.category,
        merchantName: row.merchantName,
        paymentMethod: row.paymentMethod,
        amount: Number(row.amount),
        taxAmount: row.taxAmount == null ? null : Number(row.taxAmount),
        receipt: await this.loadReceipt(row.receiptPath),
      })),
    );

    const withPath = rows.filter((r) => r.receiptPath).length;
    const loaded = lines.filter((l) => l.receipt).length;
    if (loaded < withPath) {
      this.log.warn(`Report ${period}: ${loaded}/${withPath} receipts loaded (${withPath - loaded} failed)`);
    }

    return {
      period,
      title,
      business: business ?? { name: '', address: null, ice: null, phone: null },
      lines,
      totals,
    };
  }

  private async loadReceipt(receiptPath: string | null): Promise<PdfReceipt | null> {
    if (!receiptPath) return null;
    try {
      const raw = await this.storage.read(receiptPath);
      const buffer = await sharp(raw)
        .resize({ width: 1200, withoutEnlargement: true })
        .jpeg({ quality: 75 })
        .toBuffer();
      return { buffer, ext: 'jpg' };
    } catch (err) {
      this.log.warn(`Failed to load receipt ${receiptPath}: ${err}`);
      return null;
    }
  }

  /** Receipt bytes for an expense the caller's tenant owns. */
  async readReceipt(id: string, actor: Actor): Promise<{ buffer: Buffer; ext: string }> {
    const expense = await this.accessible(id, actor);
    if (!expense.receiptPath) throw new NotFoundError('Receipt', id);
    return {
      buffer: await this.storage.read(expense.receiptPath),
      ext: expense.receiptPath.split('.').pop() ?? 'jpg',
    };
  }

  // ── Expense photos (additional images, no OCR) ──

  async addPhoto(expenseId: string, buffer: Buffer, businessId: string, actor: Actor): Promise<{ id: string; path: string }> {
    const expense = await this.accessible(expenseId, actor);
    this.assertCanModify(expense, actor);
    this.assertStatus(expense, ['draft'], 'add a photo to');
    const ext = this.storage.sniffExtension(buffer);
    if (!ext) throw new ValidationError('Unsupported image format');
    const path = await this.storage.save('expense-photos', businessId, buffer, ext);
    const { id } = await this.expenses.addPhoto(expenseId, path);
    return { id, path };
  }

  async listPhotos(expenseId: string, actor: Actor) {
    await this.accessible(expenseId, actor);
    return this.expenses.listPhotos(expenseId);
  }

  async readPhoto(photoId: string, actor: Actor): Promise<{ buffer: Buffer; ext: string }> {
    const photo = await this.expenses.findPhoto(photoId);
    if (!photo) throw new NotFoundError('ExpensePhoto', photoId);
    // Tenant + ownership check: another employee's (or tenant's) photo → NotFound.
    await this.accessible(photo.expenseId, actor).catch(() => {
      throw new NotFoundError('ExpensePhoto', photoId);
    });
    return {
      buffer: await this.storage.read(photo.path),
      ext: photo.path.split('.').pop() ?? 'jpg',
    };
  }

  async removePhoto(photoId: string, actor: Actor): Promise<void> {
    const photo = await this.expenses.findPhoto(photoId);
    if (!photo) throw new NotFoundError('ExpensePhoto', photoId);
    const expense = await this.accessible(photo.expenseId, actor).catch(() => {
      throw new NotFoundError('ExpensePhoto', photoId);
    });
    this.assertCanModify(expense, actor);
    this.assertStatus(expense, ['draft'], 'remove a photo from');
    await this.expenses.deletePhoto(photoId);
    await this.storage.remove(photo.path).catch(() => undefined);
  }
}
