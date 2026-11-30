import type { InvoiceStatus } from '../dto/invoices.dto';

import type { DraftKeyInput, InvoiceKind } from './seal';

export interface InvoiceLineData {
  productId: string;
  label: string;
  qty: number;
  priceHt: number;
  vat: number;
  discount: number;
}

export interface InvoiceCreateData {
  businessId: string;
  number: string;
  date: Date;
  dueDate: Date;
  customerId: string;
  issuedById: string;
  status: InvoiceStatus;
  ht: number;
  tva: number;
  discount: number;
  total: number;
  notes: string | null;
  terms: string | null;
  lines: InvoiceLineData[];
  kind?: InvoiceKind;
  creditOfId?: string | null;
  creditReason?: string | null;
}

export interface SellerSnapshot {
  name: string;
  ice: string | null;
  ifNum: string | null;
  rc: string | null;
  patente: string | null;
  cnss: string | null;
  address: string | null;
  city: string | null;
  phone: string | null;
  country: 'MA';
  /** true when the snapshot was rebuilt from current data by the legacy backfill. */
  backfilled?: boolean;
}

export interface BuyerSnapshot {
  name: string;
  ice: string | null;
  ifNum: string | null;
  address: string | null;
  city: string | null;
  country: string;
  email: string | null;
  phone: string | null;
  backfilled?: boolean;
}

export interface IssueData {
  /** Number prefix chosen by the business (template), e.g. `FA` → `FA-2026-0008`. */
  prefix: string;
  kind: InvoiceKind;
  /** The moment of sealing. Series year and numbering day are derived from it IN POSTGRES (single tz source). */
  issuedAt: Date;
  seller: SellerSnapshot;
  buyer: BuyerSnapshot;
  ht: number;
  tva: number;
  total: number;
  /** Computes the seal from the final number and the previous link of the chain. */
  hashOf: (number: string, prevHash: string | null) => string;
  /**
   * Called under the row lock with the draft as it is NOW: false = it changed since the service read it,
   * so the seal would not match the stored lines → `invoice_changed` (409).
   */
  verify: (current: DraftKeyInput) => boolean;
}

export interface InvoiceRow {
  id: string;
  number: string;
  date: Date;
  dueDate: Date;
  customerId: string;
  customerName: string;
  status: InvoiceStatus;
  ht: number;
  tva: number;
  discount: number;
  total: number;
  paid: number;
  kind: InvoiceKind;
  issuedAt: Date | null;
  /** Casablanca calendar day of `issuedAt` (YYYY-MM-DD), computed by Postgres so it matches the numbering series. */
  issuedDay: string | null;
  creditOfId: string | null;
}

export interface InvoiceDetail extends InvoiceRow {
  issuedById: string;
  issuedByName: string;
  notes: string | null;
  terms: string | null;
  currency: string;
  sealHash: string | null;
  creditReason: string | null;
  sellerSnapshot: SellerSnapshot | null;
  buyerSnapshot: BuyerSnapshot | null;
  lines: (InvoiceLineData & { id: string })[];
}

export interface ListParams {
  businessId: string;
  status?: InvoiceStatus;
  customerId?: string;
  search?: string;
  page: number;
  pageSize: number;
}

export interface ListResult {
  items: InvoiceRow[];
  total: number;
  page: number;
  pageSize: number;
}

export type InvoiceUpdateData = Partial<Omit<InvoiceCreateData, 'businessId' | 'number' | 'issuedById'>> & {
  status?: InvoiceStatus;
};

export abstract class InvoicesRepository {
  /** Business-configured number prefix for this kind (template), default FA / AV. */
  abstract getPrefix(businessId: string, kind: InvoiceKind): Promise<string>;
  abstract getSeller(businessId: string): Promise<SellerSnapshot>;
  abstract getBuyer(businessId: string, customerId: string): Promise<BuyerSnapshot>;
  /** Sum of non-cancelled credit notes (draft + issued) of an invoice. */
  abstract sumCredited(businessId: string, originalId: string): Promise<number>;
  /** Lines of the non-cancelled credit notes (draft + issued) of an invoice, for the per-line quantity rule. */
  abstract creditedLines(businessId: string, originalId: string): Promise<InvoiceLineData[]>;
  /**
   * One transaction: lock the draft, re-check it is still a draft, take the next gapless number
   * (counter row), chain the seal hash, write snapshots + totals, status `sent`.
   * When `creditOfId` is set the original is locked first and the credited sum re-checked.
   */
  abstract issue(businessId: string, id: string, data: IssueData): Promise<InvoiceDetail>;
  abstract create(data: InvoiceCreateData): Promise<InvoiceDetail>;
  abstract update(id: string, data: InvoiceUpdateData): Promise<InvoiceDetail>;
  abstract findDetail(businessId: string, id: string): Promise<InvoiceDetail | null>;
  abstract list(params: ListParams): Promise<ListResult>;
  abstract updateStatus(id: string, status: InvoiceStatus): Promise<void>;
  abstract addPayment(id: string, amount: number): Promise<InvoiceDetail>;
}
