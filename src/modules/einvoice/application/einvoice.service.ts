import { createHash } from 'node:crypto';

import { Injectable } from '@nestjs/common';

import { DomainError, NotFoundError } from '../../../common/errors';
import { LocalStorageService } from '../../../common/storage/local-storage.service';
import { InvoicesService } from '../../invoices/application/invoices.service';
import { localDay } from '../../invoices/domain/seal';
import { EInvoiceTransport } from '../domain/einvoice-transport';
import {
  EInvoiceRepository,
  type EInvoiceDocument,
  type EInvoiceFormatId,
} from '../domain/einvoice.repository';
import { toEInvoice } from '../domain/mapper';

export interface GeneratedFile {
  buffer: Buffer;
  sha256: string;
  mime: string;
  filename: string;
}

const SUPPORTED: readonly EInvoiceFormatId[] = ['ubl', 'cii'];
const sha = (b: Buffer): string => createHash('sha256').update(b).digest('hex');

@Injectable()
export class EInvoiceService {
  constructor(
    private readonly repo: EInvoiceRepository,
    private readonly invoices: InvoicesService,
    private readonly storage: LocalStorageService,
    private readonly transport: EInvoiceTransport,
  ) {}

  /**
   * First call renders from the sealed snapshots and stores the file; later calls return the stored
   * bytes (never re-rendered, so the file always matches what was submitted/archived).
   */
  async generate(businessId: string, invoiceId: string, format: EInvoiceFormatId): Promise<GeneratedFile> {
    if (!SUPPORTED.includes(format)) {
      throw new DomainError('format_not_supported', `Format ${format} is not available yet`, 422);
    }
    const inv = await this.invoices.get(businessId, invoiceId);
    if (!inv.issuedAt || !inv.sellerSnapshot || !inv.buyerSnapshot) {
      throw new DomainError('invoice_not_issued', 'Issue the invoice before exporting it', 422);
    }
    const filename = `${inv.number}.xml`;
    const meta = { mime: 'application/xml', filename };

    const existing = await this.repo.find(businessId, invoiceId, format);
    if (existing) return this.read(existing, meta);

    let credited: { number: string; day: string } | undefined;
    if (inv.creditOfId) {
      const original = await this.invoices.get(businessId, inv.creditOfId);
      credited = { number: original.number, day: original.issuedDay ?? localDay(original.date) };
    }
    const doc = toEInvoice(inv, inv.sellerSnapshot, inv.buyerSnapshot, credited);
    const issues = doc.validate();
    if (issues.length > 0) {
      throw new DomainError('einvoice_invalid', issues.map((i) => `${i.rule}: ${i.message}`).join(' | '), 422);
    }
    const buffer = Buffer.from(format === 'ubl' ? doc.toUbl() : doc.toCii(), 'utf8');
    const path = await this.storage.save('einvoices', businessId, buffer, 'xml');
    let row: EInvoiceDocument | null;
    try {
      row = await this.repo.insert(businessId, { invoiceId, format, storagePath: path, sha256: sha(buffer) });
    } catch (e) {
      await this.storage.remove(path).catch(() => undefined); // do not orphan the file when the row was not written
      throw e;
    }
    if (!row) {
      // Lost the race: another request stored its copy first. Serve theirs, drop ours.
      await this.storage.remove(path).catch(() => undefined); // a failed delete must not mask the winner's file
      const winner = await this.repo.find(businessId, invoiceId, format);
      if (!winner) throw new NotFoundError('E-invoice document');
      return this.read(winner, meta);
    }
    return { buffer, sha256: row.sha256, ...meta };
  }

  private async read(d: EInvoiceDocument, meta: { mime: string; filename: string }): Promise<GeneratedFile> {
    const buffer = await this.storage.read(d.storagePath);
    if (sha(buffer) !== d.sha256) {
      throw new DomainError('einvoice_corrupted', 'Stored e-invoice does not match its recorded hash', 500);
    }
    return { buffer, sha256: d.sha256, ...meta };
  }

  status(businessId: string, invoiceId: string): Promise<{ simulated: boolean; documents: EInvoiceDocument[] }> {
    return this.repo.list(businessId, invoiceId).then((documents) => ({ simulated: this.transport.simulated, documents }));
  }

  async submit(businessId: string, invoiceId: string, format: EInvoiceFormatId): Promise<EInvoiceDocument> {
    const file = await this.generate(businessId, invoiceId, format);
    const doc = await this.repo.find(businessId, invoiceId, format);
    if (!doc) throw new NotFoundError('E-invoice document');
    if (doc.status === 'accepted') {
      throw new DomainError('already_accepted', 'This e-invoice was already accepted', 422);
    }
    const inv = await this.invoices.get(businessId, invoiceId);
    try {
      const r = await this.transport.submit({ buffer: file.buffer, sha256: file.sha256, number: inv.number, format });
      await this.repo.setStatus(businessId, doc.id, r.status, { platformRef: r.platformRef, error: r.error ?? null });
    } catch (e) {
      const message = (e instanceof Error ? e.message : String(e)).slice(0, 500);
      await this.repo.setStatus(businessId, doc.id, 'error', { error: message });
    }
    return (await this.repo.find(businessId, invoiceId, format))!;
  }
}
