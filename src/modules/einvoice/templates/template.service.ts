import { Injectable } from '@nestjs/common';

import { ValidationError } from '../../../common/errors';
import { LocalStorageService } from '../../../common/storage/local-storage.service';
import { Db } from '../../../database';

import { resolveTemplate, type InvoiceTemplateInput, type ResolvedTemplate } from './template.schema';

const MAX_SIGNATURE = 1024 * 1024;

@Injectable()
export class TemplateService {
  constructor(
    private readonly db: Db,
    private readonly storage: LocalStorageService,
  ) {}

  private row(businessId: string) {
    return this.db.q.selectFrom('app.invoice_templates').selectAll().where('business_id', '=', businessId).executeTakeFirst();
  }

  async get(businessId: string): Promise<ResolvedTemplate> {
    return resolveTemplate(await this.row(businessId));
  }

  /** Saved template with unsaved overrides on top (live preview) — nothing is written. */
  async preview(businessId: string, overrides: InvoiceTemplateInput): Promise<ResolvedTemplate> {
    const saved = await this.row(businessId);
    return resolveTemplate({
      ...saved,
      ...(overrides.preset !== undefined ? { preset: overrides.preset } : {}),
      ...(overrides.font !== undefined ? { font: overrides.font } : {}),
      ...(overrides.language !== undefined ? { language: overrides.language } : {}),
      ...(overrides.invoicePrefix !== undefined ? { invoice_prefix: overrides.invoicePrefix } : {}),
      ...(overrides.creditPrefix !== undefined ? { credit_prefix: overrides.creditPrefix } : {}),
      ...(overrides.footerText !== undefined ? { footer_text: overrides.footerText } : {}),
      ...(overrides.bankName !== undefined ? { bank_name: overrides.bankName } : {}),
      ...(overrides.rib !== undefined ? { rib: overrides.rib } : {}),
      colors: { ...((saved?.colors as object) ?? {}), ...(overrides.colors ?? {}) },
      show: { ...((saved?.show as object) ?? {}), ...(overrides.show ?? {}) },
      style: { ...((saved?.style as object) ?? {}), ...(overrides.style ?? {}) },
    });
  }

  async update(businessId: string, input: InvoiceTemplateInput): Promise<ResolvedTemplate> {
    const saved = await this.row(businessId);
    const next = {
      preset: input.preset ?? saved?.preset ?? 'classic',
      font: input.font ?? saved?.font ?? 'helvetica',
      language: input.language ?? saved?.language ?? 'fr',
      invoice_prefix: input.invoicePrefix ?? saved?.invoice_prefix ?? 'FA',
      credit_prefix: input.creditPrefix ?? saved?.credit_prefix ?? 'AV',
      footer_text: input.footerText !== undefined ? input.footerText : (saved?.footer_text ?? null),
      bank_name: input.bankName !== undefined ? input.bankName : (saved?.bank_name ?? null),
      rib: input.rib !== undefined ? input.rib : (saved?.rib ?? null),
      colors: JSON.stringify({ ...((saved?.colors as object) ?? {}), ...(input.colors ?? {}) }),
      show: JSON.stringify({ ...((saved?.show as object) ?? {}), ...(input.show ?? {}) }),
      style: JSON.stringify({ ...((saved?.style as object) ?? {}), ...(input.style ?? {}) }),
    };
    await this.db.q
      .insertInto('app.invoice_templates')
      .values({ business_id: businessId, ...next })
      .onConflict((oc) => oc.column('business_id').doUpdateSet({ ...next, updatedAt: new Date() }))
      .execute();
    return this.get(businessId);
  }

  async uploadSignature(businessId: string, buffer: Buffer): Promise<void> {
    if (buffer.length > MAX_SIGNATURE) throw new ValidationError('Signature image must be 1 MB or less');
    const ext = this.storage.sniffExtension(buffer);
    if (ext !== 'png' && ext !== 'jpg') throw new ValidationError('Signature must be a PNG or JPEG image');
    const previous = (await this.row(businessId))?.signature_path;
    const path = await this.storage.save('signatures', businessId, buffer, ext);
    await this.db.q
      .insertInto('app.invoice_templates')
      .values({ business_id: businessId, signature_path: path })
      .onConflict((oc) => oc.column('business_id').doUpdateSet({ signature_path: path, updatedAt: new Date() }))
      .execute();
    if (previous) await this.storage.remove(previous).catch(() => undefined);
  }

  async removeSignature(businessId: string): Promise<void> {
    const previous = (await this.row(businessId))?.signature_path;
    if (!previous) return;
    await this.db.q.updateTable('app.invoice_templates').set({ signature_path: null, updatedAt: new Date() }).where('business_id', '=', businessId).execute();
    await this.storage.remove(previous).catch(() => undefined);
  }

  async signature(businessId: string): Promise<Buffer | null> {
    const p = (await this.row(businessId))?.signature_path;
    return p ? this.storage.read(p).catch(() => null) : null;
  }
}

