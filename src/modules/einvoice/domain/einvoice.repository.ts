export type EInvoiceFormatId = 'ubl' | 'cii' | 'facturx';
export type EInvoiceStatus = 'generated' | 'submitted' | 'accepted' | 'rejected' | 'error';

export interface EInvoiceDocument {
  id: string;
  invoiceId: string;
  format: EInvoiceFormatId;
  storagePath: string;
  sha256: string;
  status: EInvoiceStatus;
  platformRef: string | null;
  error: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export abstract class EInvoiceRepository {
  abstract find(businessId: string, invoiceId: string, format: EInvoiceFormatId): Promise<EInvoiceDocument | null>;
  abstract list(businessId: string, invoiceId: string): Promise<EInvoiceDocument[]>;
  /** Insert-if-absent (UNIQUE invoice+format). Returns null when another request won the race. */
  abstract insert(businessId: string, d: Pick<EInvoiceDocument, 'invoiceId' | 'format' | 'storagePath' | 'sha256'>): Promise<EInvoiceDocument | null>;
  abstract setStatus(
    businessId: string,
    id: string,
    status: EInvoiceStatus,
    extra: { platformRef?: string | null; error?: string | null },
  ): Promise<void>;
}
