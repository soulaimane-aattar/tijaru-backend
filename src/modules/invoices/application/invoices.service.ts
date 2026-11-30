import { Injectable } from '@nestjs/common';

import { DocumentAuditService } from '../../../common/audit/document-audit.service';
import type { AuthUser } from '../../../common/auth/auth-user.type';
import { DomainError, NotFoundError } from '../../../common/errors';
import { newId } from '../../../database/ids';
import { computeInvoiceTotals, toEInvoice } from '../../einvoice/domain/mapper';
import {
  InvoicesRepository,
  type InvoiceCreateData,
  type InvoiceDetail,
  type InvoiceLineData,
  type InvoiceRow,
  type BuyerSnapshot,
  type SellerSnapshot,
} from '../domain/invoices.repository';
import { creditLineViolation, draftKey, localDay, sealHash, sortedLines, type DraftKeyInput } from '../domain/seal';
import type {
  CreateInvoiceInput,
  CreditNoteInput,
  InvoiceStatus,
  ListInvoicesQuery,
  RecordPaymentInput,
  UpdateInvoiceInput,
} from '../dto/invoices.dto';

const round2 = (n: number): number => Math.round(n * 100) / 100;

/**
 * Line total (HT after per-line discount) then TTC via VAT.
 * Kept as a free function so it's unit-testable without a repository.
 */
export function computeLineTotals(l: InvoiceLineData): {
  lineHt: number;
  lineTva: number;
  lineTtc: number;
} {
  const gross = l.priceHt * l.qty;
  const lineHt = Math.max(0, gross - l.discount);
  const lineTva = (lineHt * l.vat) / 100;
  return { lineHt: round2(lineHt), lineTva: round2(lineTva), lineTtc: round2(lineHt + lineTva) };
}

@Injectable()
export class InvoicesService {
  constructor(
    private readonly repo: InvoicesRepository,
    private readonly audit: DocumentAuditService,
  ) {}

  async list(businessId: string, query: ListInvoicesQuery): Promise<{
    items: InvoiceRow[];
    total: number;
    page: number;
    pageSize: number;
  }> {
    return this.repo.list({
      businessId,
      ...(query.status ? { status: query.status } : {}),
      ...(query.customerId ? { customerId: query.customerId } : {}),
      ...(query.search ? { search: query.search } : {}),
      page: query.page,
      pageSize: query.pageSize,
    });
  }

  async get(businessId: string, id: string): Promise<InvoiceDetail> {
    const found = await this.repo.findDetail(businessId, id);
    if (!found) throw new NotFoundError('Invoice', id);
    return found;
  }

  async create(input: CreateInvoiceInput, actor: AuthUser): Promise<InvoiceDetail> {
    if (input.status !== 'draft') {
      throw new DomainError('must_issue', 'Invoices are created as drafts; use the issue action', 422);
    }
    const date = input.date ?? new Date();
    if (input.dueDate.getTime() < date.getTime()) {
      throw new DomainError('invalid_due_date', 'Due date cannot be before invoice date', 422);
    }

    let ht = 0;
    let tva = 0;
    const lines: InvoiceLineData[] = input.lines.map((l) => {
      const t = computeLineTotals(l);
      ht += t.lineHt;
      tva += t.lineTva;
      return { ...l, discount: round2(l.discount) };
    });
    ht = round2(ht);
    tva = round2(tva);

    const discount = round2(input.discount);
    const gross = round2(ht + tva);
    if (discount > gross) {
      throw new DomainError('invalid_discount', 'Discount exceeds invoice total', 422);
    }
    const total = round2(gross - discount);

    // Real numbers are assigned gaplessly at issue; drafts carry a unique placeholder.
    const number = `BROUILLON-${newId().slice(-8)}`;

    const data: InvoiceCreateData = {
      businessId: actor.businessId,
      number,
      date,
      dueDate: input.dueDate,
      customerId: input.customerId,
      issuedById: actor.id,
      status: input.status,
      ht,
      tva,
      discount,
      total,
      notes: input.notes ?? null,
      terms: input.terms ?? null,
      lines,
    };
    const result = await this.repo.create(data);
    await this.audit.log({
      businessId: actor.businessId,
      docType: 'invoice',
      docId: result.id,
      docNumber: result.number,
      action: 'create',
      userId: actor.id,
      userName: result.issuedByName,
    });
    return result;
  }

  async update(
    businessId: string,
    id: string,
    input: UpdateInvoiceInput,
    actor: AuthUser,
  ): Promise<InvoiceDetail> {
    const existing = await this.repo.findDetail(businessId, id);
    if (!existing) throw new NotFoundError('Invoice', id);
    if (existing.status !== 'draft' || existing.issuedAt) {
      throw new DomainError('cannot_edit', 'Only draft invoices can be edited', 422);
    }

    const updateData: Parameters<typeof this.repo.update>[1] = {};
    const changes: Record<string, { old: unknown; new: unknown }> = {};

    if (input.customerId !== undefined && input.customerId !== existing.customerId && existing.creditOfId) {
      throw new DomainError('credit_note_customer_locked', 'A credit note keeps the customer of its invoice', 422);
    }
    if (input.customerId !== undefined && input.customerId !== existing.customerId) {
      updateData.customerId = input.customerId;
      changes.customerId = { old: existing.customerId, new: input.customerId };
    }
    if (input.date !== undefined) updateData.date = input.date;
    if (input.dueDate !== undefined) updateData.dueDate = input.dueDate;
    if (input.notes !== undefined) updateData.notes = input.notes ?? null;
    if (input.terms !== undefined) updateData.terms = input.terms ?? null;

    if (input.lines) {
      let ht = 0;
      let tva = 0;
      const lines: InvoiceLineData[] = input.lines.map((l) => {
        const t = computeLineTotals(l);
        ht += t.lineHt;
        tva += t.lineTva;
        return { ...l, discount: round2(l.discount) };
      });
      ht = round2(ht);
      tva = round2(tva);
      const discount = round2(input.discount ?? existing.discount);
      const gross = round2(ht + tva);
      if (discount > gross) {
        throw new DomainError('invalid_discount', 'Discount exceeds invoice total', 422);
      }
      updateData.ht = ht;
      updateData.tva = tva;
      updateData.discount = discount;
      updateData.total = round2(gross - discount);
      updateData.lines = lines;
      changes.lines = { old: existing.lines.length, new: lines.length };
      changes.total = { old: existing.total, new: updateData.total };
    } else if (input.discount !== undefined) {
      const discount = round2(input.discount);
      const gross = round2(existing.ht + existing.tva);
      if (discount > gross) {
        throw new DomainError('invalid_discount', 'Discount exceeds invoice total', 422);
      }
      updateData.discount = discount;
      updateData.total = round2(gross - discount);
      changes.discount = { old: existing.discount, new: discount };
    }

    const result = await this.repo.update(id, updateData);
    await this.audit.log({
      businessId,
      docType: 'invoice',
      docId: id,
      docNumber: existing.number,
      action: 'update',
      changes: Object.keys(changes).length > 0 ? changes : null,
      userId: actor.id,
      userName: result.issuedByName,
    });
    return result;
  }

  async recordPayment(
    businessId: string,
    id: string,
    input: RecordPaymentInput,
  ): Promise<InvoiceDetail> {
    const inv = await this.repo.findDetail(businessId, id);
    if (!inv) throw new NotFoundError('Invoice', id);
    if (inv.status === 'cancelled') {
      throw new DomainError('cancelled_invoice', 'Cannot pay a cancelled invoice', 422);
    }
    if (inv.kind === 'credit_note') {
      throw new DomainError('credit_note_not_payable', 'Credit notes cannot receive payments', 422);
    }
    if (!inv.issuedAt && inv.status === 'draft') {
      throw new DomainError('not_issued', 'Issue the invoice before recording a payment', 422);
    }
    const remaining = round2(inv.total - inv.paid);
    if (input.amount > remaining + 0.005) {
      throw new DomainError(
        'overpayment',
        `Payment ${input.amount} exceeds remaining ${remaining}`,
        422,
      );
    }
    const updated = await this.repo.addPayment(id, input.amount);
    const newStatus: InvoiceStatus =
      round2(updated.paid) >= round2(updated.total) ? 'paid' : 'partial';
    if (updated.status !== newStatus) await this.repo.updateStatus(id, newStatus);
    return { ...updated, status: newStatus };
  }

  async cancel(businessId: string, id: string, actor: AuthUser): Promise<void> {
    const inv = await this.repo.findDetail(businessId, id);
    if (!inv) throw new NotFoundError('Invoice', id);
    if (inv.issuedAt) {
      throw new DomainError('use_credit_note', 'Issued invoices are cancelled with a credit note', 422);
    }
    if (inv.status === 'paid') {
      throw new DomainError('cannot_cancel_paid', 'Paid invoices cannot be cancelled', 422);
    }
    if (inv.paid > 0) {
      throw new DomainError(
        'cannot_cancel_with_payments',
        'Cancel is blocked while a partial payment exists',
        422,
      );
    }
    await this.repo.updateStatus(id, 'cancelled');
    await this.audit.log({
      businessId,
      docType: 'invoice',
      docId: id,
      docNumber: inv.number,
      action: 'cancel',
      changes: { status: { old: inv.status, new: 'cancelled' } },
      userId: actor.id,
      userName: inv.issuedByName,
    });
  }

  /** Only sent ↔ overdue is a manual transition; paid/partial come from payments, cancelled from credit notes. */
  async setStatus(businessId: string, id: string, status: InvoiceStatus): Promise<void> {
    const inv = await this.repo.findDetail(businessId, id);
    if (!inv) throw new NotFoundError('Invoice', id);
    const manual: InvoiceStatus[] = ['sent', 'overdue'];
    if (!manual.includes(status) || !manual.includes(inv.status)) {
      throw new DomainError('invalid_transition', `Cannot change status ${inv.status} → ${status}`, 422);
    }
    await this.repo.updateStatus(id, status);
  }

  async liveSeller(businessId: string): Promise<SellerSnapshot> {
    return this.repo.getSeller(businessId);
  }

  /** Live seller/buyer for rendering a draft (issued invoices use their sealed snapshots). */
  async liveParties(businessId: string, customerId: string): Promise<{ seller: SellerSnapshot; buyer: BuyerSnapshot }> {
    return { seller: await this.repo.getSeller(businessId), buyer: await this.repo.getBuyer(businessId, customerId) };
  }

  /** Seal a draft: gapless number, immutable snapshots, EN 16931 totals, hash chain. */
  async issue(businessId: string, id: string, actor: AuthUser): Promise<InvoiceDetail> {
    const inv = await this.repo.findDetail(businessId, id);
    if (!inv) throw new NotFoundError('Invoice', id);
    if (inv.issuedAt || inv.status !== 'draft') {
      throw new DomainError('already_issued', 'Invoice is already issued', 422);
    }
    if (inv.discount > 0) {
      throw new DomainError(
        'einvoice_header_discount_unsupported',
        'Move the global discount onto the invoice lines before issuing',
        422,
      );
    }
    if (inv.lines.length === 0) throw new DomainError('no_lines', 'Invoice has no lines', 422);

    const seller = await this.repo.getSeller(businessId);
    if (!seller.ice || !seller.ifNum) {
      throw new DomainError('seller_fiscal_ids_missing', 'Business ICE and IF are required to issue invoices', 422);
    }
    const buyer = await this.repo.getBuyer(businessId, inv.customerId);

    const issuedAt = new Date();
    const kind = inv.kind;
    // Series year and the chronological-order check are done by the repository under the counter lock.
    let credited: { number: string; day: string } | undefined;
    if (inv.creditOfId) {
      const original = await this.repo.findDetail(businessId, inv.creditOfId);
      if (!original) throw new NotFoundError('Invoice', inv.creditOfId);
      credited = { number: original.number, day: original.issuedDay ?? localDay(original.date) };
    }

    const doc = toEInvoice({ ...inv, issuedAt }, seller, buyer, credited);
    // Validate BEFORE a number is consumed: the seal is irreversible, so an invoice that could never
    // be exported (e.g. buyer without any address) must be fixed while it is still a draft.
    const issues = doc.validate();
    if (issues.length > 0) {
      throw new DomainError('einvoice_invalid', issues.map((i) => `${i.rule}: ${i.message}`).join(' | '), 422);
    }
    const totals = doc.totals();
    const expected = draftKey(inv);
    const data = {
      verify: (current: DraftKeyInput): boolean => draftKey(current) === expected,
      prefix: await this.repo.getPrefix(businessId, kind),
      kind,
      issuedAt,
      seller,
      buyer,
      ht: totals.taxExclusive,
      tva: totals.taxTotal,
      total: totals.taxInclusive,
      hashOf: (number: string, prev: string | null): string =>
        sealHash(prev, {
          number,
          kind,
          issuedAt,
          creditOfId: inv.creditOfId,
          currency: inv.currency,
          seller,
          buyer,
          lines: sortedLines(inv.lines),
          ht: totals.taxExclusive,
          tva: totals.taxTotal,
          total: totals.taxInclusive,
        }),
    };
    const result = await this.repo.issue(businessId, id, data);
    await this.audit.log({
      businessId,
      docType: 'invoice',
      docId: id,
      docNumber: result.number,
      action: 'issue',
      userId: actor.id,
      userName: result.issuedByName,
    });
    return result;
  }

  /** Draft credit note linked to an issued invoice (full copy by default); sealed through `issue`. */
  async createCreditNote(
    businessId: string,
    originalId: string,
    input: CreditNoteInput,
    actor: AuthUser,
  ): Promise<InvoiceDetail> {
    const original = await this.repo.findDetail(businessId, originalId);
    if (!original) throw new NotFoundError('Invoice', originalId);
    if (!original.issuedAt || original.kind !== 'invoice') {
      throw new DomainError('not_creditable', 'Only issued invoices can be credited', 422);
    }
    if (input.lines) {
      // Custom credit lines must correspond to invoiced lines (same product, price, VAT) and, together with the
      // credit notes already made, never exceed the invoiced quantity (lines of one product are pooled).
      const bad = creditLineViolation(original.lines, await this.repo.creditedLines(businessId, originalId), input.lines);
      if (bad) {
        throw new DomainError('credit_line_not_in_invoice', `Credit line "${bad}" does not match the invoice or exceeds its remaining quantity`, 422);
      }
    }
    const lines: InvoiceLineData[] = (input.lines ?? original.lines).map((l) => ({
      productId: l.productId,
      label: l.label,
      qty: l.qty,
      priceHt: l.priceHt,
      vat: l.vat,
      discount: round2(l.discount),
    }));
    // Same EN 16931 per-VAT-group rounding as the sealed original, so a full credit equals it to the cent.
    const t = computeInvoiceTotals(lines.map((l) => ({ ...l, id: '' })));
    const ht = t.taxExclusive;
    const tva = t.taxTotal;
    const total = t.taxInclusive;
    const already = await this.repo.sumCredited(businessId, originalId);
    if (already + total > original.total + 0.005) {
      throw new DomainError('credit_exceeds_invoice', 'Credit notes exceed the invoice total', 422);
    }
    const now = new Date();
    const result = await this.repo.create({
      businessId,
      number: `BROUILLON-${newId().slice(-8)}`,
      date: now,
      dueDate: now,
      customerId: original.customerId,
      issuedById: actor.id,
      status: 'draft',
      ht,
      tva,
      discount: 0,
      total,
      notes: null,
      terms: null,
      lines,
      kind: 'credit_note',
      creditOfId: originalId,
      creditReason: input.reason,
    });
    await this.audit.log({
      businessId,
      docType: 'invoice',
      docId: result.id,
      docNumber: original.number,
      action: 'credit_note',
      userId: actor.id,
      userName: result.issuedByName,
    });
    return result;
  }
}
