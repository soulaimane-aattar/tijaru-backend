import type { DocumentAuditService } from '../../../common/audit/document-audit.service';
import type { AuthUser } from '../../../common/auth/auth-user.type';
import { DomainError, NotFoundError } from '../../../common/errors';
import type {
  InvoiceDetail,
  InvoicesRepository,
} from '../domain/invoices.repository';
import type { CreateInvoiceInput } from '../dto/invoices.dto';

import { InvoicesService, computeLineTotals } from './invoices.service';

const mockAudit = () => ({ log: jest.fn() }) as unknown as DocumentAuditService;

const cuid = (i: number) => `c${'l'.repeat(23)}${i}`;
const BID = 'biz1';
const CUSTOMER = cuid(1);
const PROD_A = cuid(2);
const actor: AuthUser = {
  id: 'user1',
  businessId: BID,
  roleId: 'admin',
  roleCaps: ['billing.manage'],
} as unknown as AuthUser;

const detail = (over: Partial<InvoiceDetail> = {}): InvoiceDetail => ({
  id: 'inv1',
  number: 'FA-2026-0001',
  date: new Date('2026-08-10'),
  dueDate: new Date('2026-09-10'),
  customerId: CUSTOMER,
  customerName: 'Client',
  issuedById: 'user1',
  issuedByName: 'Youssef',
  status: 'draft',
  ht: 100,
  tva: 20,
  discount: 0,
  total: 120,
  paid: 0,
  notes: null,
  terms: null,
  lines: [],
  kind: 'invoice',
  issuedAt: null,
  issuedDay: null,
  creditOfId: null,
  currency: 'MAD',
  sealHash: null,
  creditReason: null,
  sellerSnapshot: null,
  buyerSnapshot: null,
  ...over,
});

const seller = { name: 'ACME', ice: '001234567000089', ifNum: '12345678', rc: null, patente: null, cnss: null, address: '1 rue X', city: 'Casablanca', phone: null, country: 'MA' as const };
const buyer = { name: 'Client', ice: null, ifNum: null, address: null, city: 'Rabat', country: 'MA', email: null, phone: null };
const draftWithLines = (over: Partial<InvoiceDetail> = {}): InvoiceDetail =>
  detail({ lines: [{ id: 'l1', productId: PROD_A, label: 'Huile', qty: 2, priceHt: 100, vat: 20, discount: 0 }], ...over });

const repo = (): jest.Mocked<InvoicesRepository> =>
  ({
    create: jest.fn().mockImplementation((d) => Promise.resolve(detail({ ...d, id: 'inv1' }))),
    findDetail: jest.fn(),
    list: jest.fn(),
    updateStatus: jest.fn().mockResolvedValue(undefined),
    addPayment: jest.fn(),
    getPrefix: jest.fn().mockResolvedValue('FA'),
    getSeller: jest.fn().mockResolvedValue(seller),
    getBuyer: jest.fn().mockResolvedValue(buyer),
    sumCredited: jest.fn().mockResolvedValue(0),
    creditedLines: jest.fn().mockResolvedValue([]),
    issue: jest.fn().mockImplementation((_b, id, d) => Promise.resolve(detail({ id, number: 'FA-2026-0001', issuedAt: d.issuedAt, status: 'sent', ht: d.ht, tva: d.tva, total: d.total }))),
  }) as unknown as jest.Mocked<InvoicesRepository>;

const baseInput = (over: Partial<CreateInvoiceInput> = {}): CreateInvoiceInput => ({
  customerId: CUSTOMER,
  date: new Date('2026-01-15'),
  dueDate: new Date('2026-02-15'),
  lines: [
    { productId: PROD_A, label: 'Huile Lesieur 5L', qty: 2, priceHt: 100, vat: 20, discount: 0 },
  ],
  discount: 0,
  status: 'draft',
  ...over,
});

describe('computeLineTotals', () => {
  it('applies per-line discount then VAT', () => {
    expect(computeLineTotals({ productId: 'p', label: 'x', qty: 4, priceHt: 25, vat: 20, discount: 10 })).toEqual({
      lineHt: 90,
      lineTva: 18,
      lineTtc: 108,
    });
  });

  it('clamps line HT at 0 when discount exceeds gross', () => {
    const t = computeLineTotals({ productId: 'p', label: 'x', qty: 1, priceHt: 10, vat: 20, discount: 999 });
    expect(t.lineHt).toBe(0);
    expect(t.lineTva).toBe(0);
  });
});

describe('InvoicesService.create', () => {
  it('computes HT + TVA + total from lines and gives the draft a placeholder number', async () => {
    const r = repo();
    await new InvoicesService(r, mockAudit()).create(baseInput(), actor);

    const [data] = r.create.mock.calls[0]!;
    // 2 × 100 = 200 HT, 20% VAT = 40 TVA, total 240.
    expect(data.ht).toBe(200);
    expect(data.tva).toBe(40);
    expect(data.total).toBe(240);
    expect(data.number).toMatch(/^BROUILLON-/);
  });

  it('subtracts global discount from total', async () => {
    const r = repo();
    await new InvoicesService(r, mockAudit()).create(baseInput({ discount: 40 }), actor);
    expect(r.create.mock.calls[0]![0].total).toBe(200);
  });

  it('rejects when global discount exceeds gross total', async () => {
    const r = repo();
    await expect(
      new InvoicesService(r, mockAudit()).create(baseInput({ discount: 9999 }), actor),
    ).rejects.toMatchObject({ response: { code: 'invalid_discount' } });
  });

  it('rejects when dueDate is before invoice date', async () => {
    const r = repo();
    await expect(
      new InvoicesService(r, mockAudit()).create(
        baseInput({ date: new Date('2026-09-10'), dueDate: new Date('2026-08-10') }),
        actor,
      ),
    ).rejects.toMatchObject({ response: { code: 'invalid_due_date' } });
  });

  it('refuses to create a non-draft invoice (only issue leaves draft)', async () => {
    await expect(
      new InvoicesService(repo(), mockAudit()).create(baseInput({ status: 'sent' }), actor),
    ).rejects.toMatchObject({ response: { code: 'must_issue' } });
  });

  it('stamps issuedById from the acting user', async () => {
    const r = repo();
    await new InvoicesService(r, mockAudit()).create(baseInput(), actor);
    expect(r.create.mock.calls[0]![0].issuedById).toBe(actor.id);
  });
});

describe('InvoicesService.get', () => {
  it('throws NotFoundError when the invoice does not exist', async () => {
    const r = repo();
    r.findDetail.mockResolvedValue(null);
    await expect(new InvoicesService(r, mockAudit()).get(BID, 'nope')).rejects.toBeInstanceOf(NotFoundError);
  });

  it('returns the detail when found', async () => {
    const r = repo();
    r.findDetail.mockResolvedValue(detail());
    await expect(new InvoicesService(r, mockAudit()).get(BID, 'inv1')).resolves.toMatchObject({ id: 'inv1' });
  });
});

describe('InvoicesService.recordPayment', () => {
  it('moves status to partial when payment is less than total', async () => {
    const r = repo();
    r.findDetail.mockResolvedValue(detail({ total: 120, paid: 0, status: 'sent', issuedAt: new Date() }));
    r.addPayment.mockResolvedValue(detail({ total: 120, paid: 50, status: 'draft' }));
    const out = await new InvoicesService(r, mockAudit()).recordPayment(BID, 'inv1', { amount: 50 });
    expect(r.updateStatus).toHaveBeenCalledWith('inv1', 'partial');
    expect(out.status).toBe('partial');
  });

  it('moves status to paid when payment matches remaining', async () => {
    const r = repo();
    r.findDetail.mockResolvedValue(detail({ total: 120, paid: 50, status: 'partial', issuedAt: new Date() }));
    r.addPayment.mockResolvedValue(detail({ total: 120, paid: 120, status: 'partial' }));
    const out = await new InvoicesService(r, mockAudit()).recordPayment(BID, 'inv1', { amount: 70 });
    expect(r.updateStatus).toHaveBeenCalledWith('inv1', 'paid');
    expect(out.status).toBe('paid');
  });

  it('rejects overpayment', async () => {
    const r = repo();
    r.findDetail.mockResolvedValue(detail({ total: 120, paid: 100, status: 'partial', issuedAt: new Date() }));
    await expect(
      new InvoicesService(r, mockAudit()).recordPayment(BID, 'inv1', { amount: 999 }),
    ).rejects.toMatchObject({ response: { code: 'overpayment' } });
  });

  it('rejects payment on a cancelled invoice', async () => {
    const r = repo();
    r.findDetail.mockResolvedValue(detail({ status: 'cancelled' }));
    await expect(
      new InvoicesService(r, mockAudit()).recordPayment(BID, 'inv1', { amount: 10 }),
    ).rejects.toMatchObject({ response: { code: 'cancelled_invoice' } });
  });

  it('throws NotFoundError when invoice is missing', async () => {
    const r = repo();
    r.findDetail.mockResolvedValue(null);
    await expect(
      new InvoicesService(r, mockAudit()).recordPayment(BID, 'x', { amount: 1 }),
    ).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe('InvoicesService.cancel', () => {
  it('cancels a draft invoice', async () => {
    const r = repo();
    r.findDetail.mockResolvedValue(detail({ status: 'draft', paid: 0 }));
    await new InvoicesService(r, mockAudit()).cancel(BID, 'inv1', actor);
    expect(r.updateStatus).toHaveBeenCalledWith('inv1', 'cancelled');
  });

  it('refuses to cancel a paid invoice', async () => {
    const r = repo();
    r.findDetail.mockResolvedValue(detail({ status: 'paid' }));
    await expect(new InvoicesService(r, mockAudit()).cancel(BID, 'inv1', actor)).rejects.toBeInstanceOf(DomainError);
  });

  it('refuses to cancel when a partial payment exists', async () => {
    const r = repo();
    r.findDetail.mockResolvedValue(detail({ status: 'partial', paid: 10 }));
    await expect(new InvoicesService(r, mockAudit()).cancel(BID, 'inv1', actor)).rejects.toMatchObject({
      response: { code: 'cannot_cancel_with_payments' },
    });
  });

  it('throws NotFoundError when invoice is missing', async () => {
    const r = repo();
    r.findDetail.mockResolvedValue(null);
    await expect(new InvoicesService(r, mockAudit()).cancel(BID, 'x', actor)).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe('InvoicesService.issue', () => {
  it('seals the draft: totals from EN16931 rules, snapshots and a hash chain link', async () => {
    const r = repo();
    r.findDetail.mockResolvedValue(draftWithLines());
    await new InvoicesService(r, mockAudit()).issue(BID, 'inv1', actor);
    const [, , data] = r.issue.mock.calls[0]!;
    expect(data).toMatchObject({ kind: 'invoice', ht: 200, tva: 40, total: 240, seller, buyer });
    const h1 = data.hashOf('FA-2026-0001', null);
    expect(h1).toMatch(/^[0-9a-f]{64}$/);
    expect(data.hashOf('FA-2026-0001', 'prev')).not.toBe(h1);
    expect(data.hashOf('FA-2026-0002', null)).not.toBe(h1);
  });

  it.each([
    ['already issued', draftWithLines({ issuedAt: new Date(), status: 'sent' }), 'already_issued'],
    ['header discount', draftWithLines({ discount: 10 }), 'einvoice_header_discount_unsupported'],
    ['no lines', detail(), 'no_lines'],
  ])('rejects %s', async (_n, inv, code) => {
    const r = repo();
    r.findDetail.mockResolvedValue(inv);
    await expect(new InvoicesService(r, mockAudit()).issue(BID, 'inv1', actor)).rejects.toMatchObject({ response: { code } });
    expect(r.issue).not.toHaveBeenCalled();
  });

  it('rejects when the business has no ICE / IF', async () => {
    const r = repo();
    r.findDetail.mockResolvedValue(draftWithLines());
    r.getSeller.mockResolvedValue({ ...seller, ice: null });
    await expect(new InvoicesService(r, mockAudit()).issue(BID, 'inv1', actor)).rejects.toMatchObject({
      response: { code: 'seller_fiscal_ids_missing' },
    });
  });

  it('draft with only line discounts: net is after discount, VAT on the net', async () => {
    const r = repo();
    r.findDetail.mockResolvedValue(
      draftWithLines({ lines: [{ id: 'l1', productId: PROD_A, label: 'x', qty: 4, priceHt: 25, vat: 20, discount: 10 }] }),
    );
    await new InvoicesService(r, mockAudit()).issue(BID, 'inv1', actor);
    expect(r.issue.mock.calls[0]![2]).toMatchObject({ ht: 90, tva: 18, total: 108 });
  });
});

describe('InvoicesService.issue — configurable prefix', () => {
  it('uses the business prefix for the kind (invoice vs credit note)', async () => {
    const r = repo();
    r.findDetail.mockResolvedValue(draftWithLines());
    r.getPrefix.mockResolvedValue('INV');
    await new InvoicesService(r, mockAudit()).issue(BID, 'inv1', actor);
    expect(r.getPrefix).toHaveBeenCalledWith(BID, 'invoice');
    expect(r.issue.mock.calls[0]![2]).toMatchObject({ prefix: 'INV', kind: 'invoice' });

    r.findDetail.mockResolvedValue(draftWithLines({ kind: 'credit_note', creditOfId: 'orig' }));
    r.getPrefix.mockResolvedValue('CN');
    r.findDetail.mockResolvedValueOnce(draftWithLines({ kind: 'credit_note', creditOfId: 'orig' })).mockResolvedValueOnce(detail({ issuedAt: new Date(), status: 'sent' }));
    await new InvoicesService(r, mockAudit()).issue(BID, 'cn1', actor);
    expect(r.issue.mock.calls[1]![2]).toMatchObject({ prefix: 'CN', kind: 'credit_note' });
  });
});

describe('InvoicesService.issue — audit fixes', () => {
  it('validates the e-invoice BEFORE consuming a number (seller without any address)', async () => {
    const r = repo();
    r.findDetail.mockResolvedValue(draftWithLines());
    r.getSeller.mockResolvedValue({ ...seller, address: null, city: null });
    await expect(new InvoicesService(r, mockAudit()).issue(BID, 'inv1', actor)).rejects.toMatchObject({
      response: { code: 'einvoice_invalid', title: expect.stringContaining('BR-08') },
    });
    expect(r.issue).not.toHaveBeenCalled();
  });

  it('a walk-in buyer without address or city can be invoiced', async () => {
    const r = repo();
    r.findDetail.mockResolvedValue(draftWithLines());
    r.getBuyer.mockResolvedValue({ ...buyer, address: null, city: null });
    await new InvoicesService(r, mockAudit()).issue(BID, 'inv1', actor);
    expect(r.issue).toHaveBeenCalled();
  });

  it('passes a fingerprint check that detects a draft edited between read and seal', async () => {
    const r = repo();
    const d = draftWithLines();
    r.findDetail.mockResolvedValue(d);
    await new InvoicesService(r, mockAudit()).issue(BID, 'inv1', actor);
    const { verify } = r.issue.mock.calls[0]![2];
    const same = { customerId: d.customerId, discount: 0, dueDate: d.dueDate, notes: d.notes, terms: d.terms, lines: [...d.lines].reverse().map(({ id: _id, ...l }) => l) };
    expect(verify(same)).toBe(true); // line order does not matter
    expect(verify({ ...same, lines: same.lines.map((l) => ({ ...l, qty: l.qty + 1 })) })).toBe(false);
    expect(verify({ ...same, customerId: 'other' })).toBe(false);
    expect(verify({ ...same, discount: 5 })).toBe(false);
    expect(verify({ ...same, notes: 'changed' })).toBe(false);
    expect(verify({ ...same, terms: 'changed' })).toBe(false);
    expect(verify({ ...same, dueDate: new Date('2030-01-01') })).toBe(false);
  });
});

describe('InvoicesService.createCreditNote — rounding parity with the sealed original', () => {
  it('a full-copy credit note of a multi-line invoice equals the original to the cent', async () => {
    // 3 × 0.14 @20%: per-line VAT rounds to 0.03 each (0.09) but per-rate-group VAT is 0.084 → 0.08, so total 0.50.
    const lines = [1, 2, 3].map((i) => ({ id: `l${i}`, productId: PROD_A, label: `x${i}`, qty: 1, priceHt: 0.14, vat: 20, discount: 0 }));
    const r = repo();
    r.findDetail.mockResolvedValue(draftWithLines({ lines, issuedAt: new Date(), status: 'sent', total: 0.5, ht: 0.42, tva: 0.08 }));
    await new InvoicesService(r, mockAudit()).createCreditNote(BID, 'inv1', { reason: 'Retour' }, actor);
    expect(r.create.mock.calls[0]![0]).toMatchObject({ total: 0.5, ht: 0.42, tva: 0.08 });
  });
});

describe('InvoicesService.createCreditNote — custom lines must match the invoice', () => {
  const orig = () =>
    draftWithLines({ issuedAt: new Date(), status: 'sent', total: 240, ht: 200, tva: 40 }); // 2 × 100 @20% of PROD_A
  const line = (over: Record<string, unknown> = {}) => ({ productId: PROD_A, label: 'Huile', qty: 1, priceHt: 100, vat: 20, discount: 0, ...over });

  it('accepts a partial credit of an existing line', async () => {
    const r = repo();
    r.findDetail.mockResolvedValue(orig());
    await new InvoicesService(r, mockAudit()).createCreditNote(BID, 'inv1', { reason: 'x', lines: [line({ qty: 1 })] }, actor);
    expect(r.create.mock.calls[0]![0]).toMatchObject({ total: 120 });
  });

  it('pools several original lines of the same product; counts quantities already credited', async () => {
    const two = [
      { id: 'a', productId: PROD_A, label: 'Huile', qty: 1, priceHt: 100, vat: 20, discount: 0 },
      { id: 'b', productId: PROD_A, label: 'Huile', qty: 5, priceHt: 100, vat: 20, discount: 0 },
    ];
    const r = repo();
    r.findDetail.mockResolvedValue(draftWithLines({ lines: two, issuedAt: new Date(), status: 'sent', total: 720, ht: 600, tva: 120 }));
    await new InvoicesService(r, mockAudit()).createCreditNote(BID, 'inv1', { reason: 'x', lines: [line({ qty: 3 })] }, actor);
    expect(r.create).toHaveBeenCalled();

    r.create.mockClear();
    r.creditedLines.mockResolvedValue([{ productId: PROD_A, label: 'Huile', qty: 4, priceHt: 100, vat: 20, discount: 0 }]);
    await expect(new InvoicesService(r, mockAudit()).createCreditNote(BID, 'inv1', { reason: 'x', lines: [line({ qty: 3 })] }, actor)).rejects.toMatchObject({
      response: { code: 'credit_line_not_in_invoice' },
    });
    expect(r.create).not.toHaveBeenCalled();
  });

  it.each([
    ['unknown product', { productId: cuid(77) }],
    ['different price', { priceHt: 1 }],
    ['different VAT', { vat: 10 }],
    ['more than invoiced', { qty: 3 }],
  ])('rejects %s', async (_n, over) => {
    const r = repo();
    r.findDetail.mockResolvedValue(orig());
    await expect(new InvoicesService(r, mockAudit()).createCreditNote(BID, 'inv1', { reason: 'x', lines: [line(over)] }, actor)).rejects.toMatchObject({
      response: { code: 'credit_line_not_in_invoice' },
    });
  });
});

describe('InvoicesService.update — credit note customer', () => {
  it('a credit note keeps the customer of its invoice', async () => {
    const r = repo();
    r.findDetail.mockResolvedValue(draftWithLines({ kind: 'credit_note', creditOfId: 'orig' }));
    await expect(new InvoicesService(r, mockAudit()).update(BID, 'inv1', { customerId: cuid(99) }, actor)).rejects.toMatchObject({
      response: { code: 'credit_note_customer_locked' },
    });
  });
});

describe('InvoicesService immutability rules', () => {
  const issued = (over: Partial<InvoiceDetail> = {}): InvoiceDetail =>
    draftWithLines({ issuedAt: new Date(), status: 'sent', ...over });

  it('update is refused once issued', async () => {
    const r = repo();
    r.findDetail.mockResolvedValue(issued());
    await expect(new InvoicesService(r, mockAudit()).update(BID, 'inv1', { notes: 'x' }, actor)).rejects.toMatchObject({
      response: { code: 'cannot_edit' },
    });
  });

  it('cancel is draft-only: issued invoices need a credit note', async () => {
    const r = repo();
    r.findDetail.mockResolvedValue(issued());
    await expect(new InvoicesService(r, mockAudit()).cancel(BID, 'inv1', actor)).rejects.toMatchObject({
      response: { code: 'use_credit_note' },
    });
  });

  it.each([
    ['sent', 'draft'],
    ['sent', 'paid'],
    ['sent', 'cancelled'],
    ['draft', 'sent'],
    ['paid', 'overdue'],
  ] as const)('setStatus %s → %s is refused', async (from, to) => {
    const r = repo();
    r.findDetail.mockResolvedValue(issued({ status: from }));
    await expect(new InvoicesService(r, mockAudit()).setStatus(BID, 'inv1', to)).rejects.toMatchObject({
      response: { code: 'invalid_transition' },
    });
  });

  it('setStatus sent ↔ overdue is allowed', async () => {
    const r = repo();
    r.findDetail.mockResolvedValue(issued());
    await new InvoicesService(r, mockAudit()).setStatus(BID, 'inv1', 'overdue');
    expect(r.updateStatus).toHaveBeenCalledWith('inv1', 'overdue');
  });

  it('payment on a draft or on a credit note is refused', async () => {
    const r = repo();
    r.findDetail.mockResolvedValue(draftWithLines());
    await expect(new InvoicesService(r, mockAudit()).recordPayment(BID, 'inv1', { amount: 1 })).rejects.toMatchObject({ response: { code: 'not_issued' } });
    r.findDetail.mockResolvedValue(issued({ kind: 'credit_note' }));
    await expect(new InvoicesService(r, mockAudit()).recordPayment(BID, 'inv1', { amount: 1 })).rejects.toMatchObject({ response: { code: 'credit_note_not_payable' } });
  });
});

describe('InvoicesService.createCreditNote', () => {
  const original = (over: Partial<InvoiceDetail> = {}): InvoiceDetail =>
    draftWithLines({ issuedAt: new Date(), status: 'sent', total: 240, ht: 200, tva: 40, ...over });

  it('defaults to a full copy of the original, linked to it, as a draft', async () => {
    const r = repo();
    r.findDetail.mockResolvedValue(original());
    await new InvoicesService(r, mockAudit()).createCreditNote(BID, 'inv1', { reason: 'Retour' }, actor);
    expect(r.create.mock.calls[0]![0]).toMatchObject({ kind: 'credit_note', creditOfId: 'inv1', creditReason: 'Retour', status: 'draft', total: 240 });
  });

  it('refuses to exceed the original total (already credited counts)', async () => {
    const r = repo();
    r.findDetail.mockResolvedValue(original());
    r.sumCredited.mockResolvedValue(100);
    await expect(new InvoicesService(r, mockAudit()).createCreditNote(BID, 'inv1', { reason: 'x' }, actor)).rejects.toMatchObject({
      response: { code: 'credit_exceeds_invoice' },
    });
  });

  it.each([
    ['a draft', draftWithLines()],
    ['a credit note', original({ kind: 'credit_note' })],
  ])('refuses to credit %s', async (_n, inv) => {
    const r = repo();
    r.findDetail.mockResolvedValue(inv);
    await expect(new InvoicesService(r, mockAudit()).createCreditNote(BID, 'inv1', { reason: 'x' }, actor)).rejects.toMatchObject({
      response: { code: 'not_creditable' },
    });
  });
});
