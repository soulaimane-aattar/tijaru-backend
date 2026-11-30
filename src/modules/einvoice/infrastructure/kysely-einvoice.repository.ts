import { Injectable } from '@nestjs/common';

import { Db } from '../../../database';
import { newId } from '../../../database/ids';
import {
  EInvoiceRepository,
  type EInvoiceDocument,
  type EInvoiceFormatId,
  type EInvoiceStatus,
} from '../domain/einvoice.repository';

type Row = {
  id: string;
  invoice_id: string;
  format: string;
  storage_path: string;
  sha256: string;
  status: string;
  platform_ref: string | null;
  error: string | null;
  createdAt: Date;
  updatedAt: Date;
};

const toDoc = (r: Row): EInvoiceDocument => ({
  id: r.id,
  invoiceId: r.invoice_id,
  format: r.format as EInvoiceFormatId,
  storagePath: r.storage_path,
  sha256: r.sha256,
  status: r.status as EInvoiceStatus,
  platformRef: r.platform_ref,
  error: r.error,
  createdAt: r.createdAt,
  updatedAt: r.updatedAt,
});

@Injectable()
export class KyselyEInvoiceRepository extends EInvoiceRepository {
  constructor(private readonly db: Db) {
    super();
  }

  async find(businessId: string, invoiceId: string, format: EInvoiceFormatId): Promise<EInvoiceDocument | null> {
    const r = await this.db.q
      .selectFrom('app.einvoice_documents')
      .selectAll()
      .where('business_id', '=', businessId)
      .where('invoice_id', '=', invoiceId)
      .where('format', '=', format)
      .executeTakeFirst();
    return r ? toDoc(r as Row) : null;
  }

  async list(businessId: string, invoiceId: string): Promise<EInvoiceDocument[]> {
    const rows = await this.db.q
      .selectFrom('app.einvoice_documents')
      .selectAll()
      .where('business_id', '=', businessId)
      .where('invoice_id', '=', invoiceId)
      .orderBy('createdAt')
      .execute();
    return rows.map((r) => toDoc(r as Row));
  }

  async insert(
    businessId: string,
    d: Pick<EInvoiceDocument, 'invoiceId' | 'format' | 'storagePath' | 'sha256'>,
  ): Promise<EInvoiceDocument | null> {
    const r = await this.db.q
      .insertInto('app.einvoice_documents')
      .values({
        id: newId(),
        business_id: businessId,
        invoice_id: d.invoiceId,
        format: d.format,
        storage_path: d.storagePath,
        sha256: d.sha256,
      })
      .onConflict((oc) => oc.columns(['invoice_id', 'format']).doNothing())
      .returningAll()
      .executeTakeFirst();
    return r ? toDoc(r as Row) : null;
  }

  async setStatus(
    businessId: string,
    id: string,
    status: EInvoiceStatus,
    extra: { platformRef?: string | null; error?: string | null },
  ): Promise<void> {
    await this.db.q
      .updateTable('app.einvoice_documents')
      .set({
        status,
        ...(extra.platformRef !== undefined ? { platform_ref: extra.platformRef } : {}),
        ...(extra.error !== undefined ? { error: extra.error } : {}),
      })
      .where('business_id', '=', businessId)
      .where('id', '=', id)
      .execute();
  }
}
