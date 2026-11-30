import { createHash } from 'node:crypto';

import type { LocalStorageService } from '../../../common/storage/local-storage.service';
import type { InvoicesService } from '../../invoices/application/invoices.service';
import type { InvoiceDetail } from '../../invoices/domain/invoices.repository';
import type { EInvoiceTransport } from '../domain/einvoice-transport';
import type { EInvoiceDocument, EInvoiceRepository } from '../domain/einvoice.repository';

import { EInvoiceService } from './einvoice.service';

const BID = 'biz1';
const seller = { name: 'ACME', ice: '001234567000089', ifNum: '12345678', rc: null, patente: null, cnss: null, address: '1 rue X', city: 'Casablanca', phone: null, country: 'MA' as const };
const buyer = { name: 'A & B <Client>', ice: null, ifNum: null, address: null, city: 'Rabat', country: 'MA', email: null, phone: null };

const inv = (over: Partial<InvoiceDetail> = {}): InvoiceDetail => ({
  id: 'inv1',
  number: 'FA-2026-0001',
  date: new Date('2026-11-29T10:00:00Z'),
  dueDate: new Date('2026-12-29T10:00:00Z'),
  customerId: 'c1',
  customerName: 'Client',
  status: 'sent',
  ht: 200,
  tva: 40,
  discount: 0,
  total: 240,
  paid: 0,
  kind: 'invoice',
  issuedAt: new Date('2026-11-29T10:00:00Z'),
  issuedDay: '2026-11-29',
  creditOfId: null,
  issuedById: 'u1',
  issuedByName: 'U',
  notes: null,
  terms: null,
  currency: 'MAD',
  sealHash: 'h',
  creditReason: null,
  sellerSnapshot: seller,
  buyerSnapshot: buyer,
  lines: [
    { id: 'l1', productId: 'p', label: 'Huile 5L', qty: 2, priceHt: 100, vat: 20, discount: 0 },
    { id: 'l2', productId: 'p', label: 'Sac', qty: 1, priceHt: 0, vat: 0, discount: 0 },
  ],
  ...over,
});

function setup(invoice: InvoiceDetail = inv()) {
  const store = new Map<string, Buffer>();
  const rows: EInvoiceDocument[] = [];
  const repo = {
    find: jest.fn((_b: string, invoiceId: string, format: string) =>
      Promise.resolve(rows.find((r) => r.invoiceId === invoiceId && r.format === format) ?? null)),
    list: jest.fn(() => Promise.resolve(rows)),
    insert: jest.fn((_b: string, d: Pick<EInvoiceDocument, 'invoiceId' | 'format' | 'storagePath' | 'sha256'>) => {
      const row: EInvoiceDocument = { id: `d${rows.length}`, status: 'generated', platformRef: null, error: null, createdAt: new Date(), updatedAt: new Date(), ...d };
      rows.push(row);
      return Promise.resolve(row);
    }),
    setStatus: jest.fn((_b: string, id: string, status: EInvoiceDocument['status'], extra: { platformRef?: string | null; error?: string | null }) => {
      const r = rows.find((x) => x.id === id)!;
      r.status = status;
      if (extra.platformRef !== undefined) r.platformRef = extra.platformRef;
      if (extra.error !== undefined) r.error = extra.error;
      return Promise.resolve();
    }),
  } as unknown as jest.Mocked<EInvoiceRepository>;
  const invoices = { get: jest.fn().mockResolvedValue(invoice) } as unknown as jest.Mocked<InvoicesService>;
  let n = 0;
  const storage = {
    save: jest.fn((_s: string, _b: string, buf: Buffer) => {
      const p = `einvoices/${BID}/f${n++}.xml`;
      store.set(p, buf);
      return Promise.resolve(p);
    }),
    read: jest.fn((p: string) => Promise.resolve(store.get(p)!)),
    remove: jest.fn().mockResolvedValue(undefined),
  } as unknown as jest.Mocked<LocalStorageService>;
  const transport = { simulated: true, submit: jest.fn().mockResolvedValue({ platformRef: 'STUB-1', status: 'accepted' }) } as unknown as jest.Mocked<EInvoiceTransport>;
  return { svc: new EInvoiceService(repo, invoices, storage, transport), repo, invoices, storage, transport, rows, store };
}

describe('EInvoiceService.generate', () => {
  it('renders UBL from the sealed snapshots, validates, stores and hashes the file', async () => {
    const { svc, storage, rows } = setup();
    const f = await svc.generate(BID, 'inv1', 'ubl');
    const xml = f.buffer.toString('utf8');
    expect(xml).toContain('<cbc:ID>FA-2026-0001</cbc:ID>');
    expect(xml).toContain('<cbc:PayableAmount currencyID="MAD">240.00</cbc:PayableAmount>');
    expect(xml).toContain('A &amp; B &lt;Client&gt;');
    expect(xml).toContain('<cbc:TaxExemptionReason>Exonéré</cbc:TaxExemptionReason>');
    expect(f.sha256).toBe(createHash('sha256').update(f.buffer).digest('hex'));
    expect(f.filename).toBe('FA-2026-0001.xml');
    expect(storage.save).toHaveBeenCalledTimes(1);
    expect(rows).toHaveLength(1);
  });

  it('is idempotent: second call returns the stored bytes even if the live data changed', async () => {
    const { svc, invoices, storage } = setup();
    const a = await svc.generate(BID, 'inv1', 'ubl');
    invoices.get.mockResolvedValue(inv({ number: 'CHANGED' }));
    const b = await svc.generate(BID, 'inv1', 'ubl');
    expect(b.buffer.equals(a.buffer)).toBe(true);
    expect(storage.save).toHaveBeenCalledTimes(1);
  });

  it('detects a tampered stored file', async () => {
    const { svc, store } = setup();
    await svc.generate(BID, 'inv1', 'ubl');
    store.set([...store.keys()][0]!, Buffer.from('<tampered/>'));
    await expect(svc.generate(BID, 'inv1', 'ubl')).rejects.toMatchObject({ response: { code: 'einvoice_corrupted' } });
  });

  it('refuses drafts and unsupported formats', async () => {
    const { svc, invoices } = setup();
    invoices.get.mockResolvedValue(inv({ issuedAt: null, sellerSnapshot: null, buyerSnapshot: null, status: 'draft' }));
    await expect(svc.generate(BID, 'inv1', 'ubl')).rejects.toMatchObject({ response: { code: 'invoice_not_issued' } });
    await expect(svc.generate(BID, 'inv1', 'facturx')).rejects.toMatchObject({ response: { code: 'format_not_supported' } });
  });

  it('walk-in buyer with no address/city: valid country-only postal address, no empty elements', async () => {
    const { svc } = setup(inv({ buyerSnapshot: { ...buyer, address: null, city: null } }));
    const xml = (await svc.generate(BID, 'inv1', 'ubl')).buffer.toString('utf8');
    const block = xml.slice(xml.indexOf('<cac:AccountingCustomerParty>'), xml.indexOf('</cac:AccountingCustomerParty>'));
    expect(block).toContain('<cbc:IdentificationCode>MA</cbc:IdentificationCode>');
    expect(block).not.toMatch(/StreetName|CityName/);
  });

  it('reports spec issues instead of producing an invalid file (seller without address)', async () => {
    const { svc, storage } = setup(inv({ sellerSnapshot: { ...seller, address: null, city: null } }));
    await expect(svc.generate(BID, 'inv1', 'ubl')).rejects.toMatchObject({ response: { code: 'einvoice_invalid' } });
    expect(storage.save).not.toHaveBeenCalled();
  });

  it('buyer without ICE: no buyer registration element', async () => {
    const { svc } = setup();
    const xml = (await svc.generate(BID, 'inv1', 'ubl')).buffer.toString('utf8');
    const block = xml.slice(xml.indexOf('<cac:AccountingCustomerParty>'), xml.indexOf('</cac:AccountingCustomerParty>'));
    expect(block).not.toContain('CompanyID');
  });

  it('credit note: 381 + reference to the credited invoice', async () => {
    const { svc, invoices } = setup();
    const cn = inv({ id: 'cn1', number: 'AV-2026-0001', kind: 'credit_note', creditOfId: 'inv1', creditReason: 'Retour' });
    invoices.get.mockImplementation((_b, id) => Promise.resolve(id === 'cn1' ? cn : inv()));
    const xml = (await svc.generate(BID, 'cn1', 'ubl')).buffer.toString('utf8');
    expect(xml).toContain('<CreditNote ');
    expect(xml).toContain('<cbc:CreditNoteTypeCode>381</cbc:CreditNoteTypeCode>');
    expect(xml).toContain('<cbc:ID>FA-2026-0001</cbc:ID>');
  });

  it('CII renders too', async () => {
    const { svc } = setup();
    const xml = (await svc.generate(BID, 'inv1', 'cii')).buffer.toString('utf8');
    expect(xml).toContain('rsm:CrossIndustryInvoice');
    expect(xml).toContain('<ram:GrandTotalAmount>240.00</ram:GrandTotalAmount>');
  });
});

describe('EInvoiceService.submit', () => {
  it('stores the transport outcome; accepted is terminal', async () => {
    const { svc, rows } = setup();
    const d = await svc.submit(BID, 'inv1', 'ubl');
    expect(d.status).toBe('accepted');
    expect(rows[0]!.platformRef).toBe('STUB-1');
    await expect(svc.submit(BID, 'inv1', 'ubl')).rejects.toMatchObject({ response: { code: 'already_accepted' } });
  });

  it('transport failure → status error with message, retry works', async () => {
    const { svc, transport } = setup();
    transport.submit.mockRejectedValueOnce(new Error('timeout'));
    expect((await svc.submit(BID, 'inv1', 'ubl')).status).toBe('error');
    expect((await svc.submit(BID, 'inv1', 'ubl')).status).toBe('accepted');
  });

  it('status exposes the simulation flag', async () => {
    const { svc } = setup();
    expect((await svc.status(BID, 'inv1')).simulated).toBe(true);
  });
});
