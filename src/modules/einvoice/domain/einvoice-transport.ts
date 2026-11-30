import type { EInvoiceFormatId } from './einvoice.repository';

export interface TransportDocument {
  buffer: Buffer;
  sha256: string;
  number: string;
  format: EInvoiceFormatId;
}

export interface TransportResult {
  platformRef: string;
  status: 'submitted' | 'accepted' | 'rejected';
  error?: string;
}

/** Port to the tax-authority / PDP platform. The Moroccan DGI API is not published yet, only a stub exists. */
export abstract class EInvoiceTransport {
  abstract readonly simulated: boolean;
  abstract submit(doc: TransportDocument): Promise<TransportResult>;
}
