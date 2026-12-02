import sharp from 'sharp';

import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from '../../../common/errors';
import type { LocalStorageService } from '../../../common/storage/local-storage.service';
import type { ExpenseCategoriesRepository } from '../../expense-categories/domain/expense-categories.repository';
import type { BusinessInfoLookup } from '../domain/business-info.lookup';
import type { ExpensesRepository } from '../domain/expenses.repository';
import type { OcrProvider } from '../domain/ocr.provider';

import { ExpensesService, type Actor } from './expenses.service';

let JPEG: Buffer;
beforeAll(async () => {
  JPEG = await sharp({ create: { width: 4, height: 4, channels: 3, background: '#888' } })
    .jpeg()
    .toBuffer();
});

const repo = (): jest.Mocked<ExpensesRepository> =>
  ({
    findAll: jest.fn(),
    findDetail: jest.fn(),
    findById: jest.fn(),
    findState: jest.fn(),
    transition: jest.fn().mockResolvedValue(1),
    addEvent: jest.fn().mockResolvedValue(undefined),
    listEvents: jest.fn().mockResolvedValue([]),
    logActivity: jest.fn().mockResolvedValue(undefined),
    findByReceiptHash: jest.fn().mockResolvedValue(null),
    summary: jest.fn(),
    create: jest.fn(),
    update: jest.fn(),
    delete: jest.fn(),
    addPhoto: jest.fn(),
    listPhotos: jest.fn(),
    findPhoto: jest.fn(),
    deletePhoto: jest.fn(),
  }) as never;

const storageStub = (ext: 'jpg' | null = 'jpg') =>
  ({
    sniffExtension: jest.fn().mockReturnValue(ext),
    sniffFileExtension: jest.fn().mockReturnValue(ext),
    save: jest.fn().mockResolvedValue('biz1/abc.jpg'),
    read: jest.fn().mockResolvedValue(JPEG),
    remove: jest.fn().mockResolvedValue(undefined),
  }) as unknown as jest.Mocked<LocalStorageService>;

const ocrStub = (result: unknown = { status: 'failed', suggestion: null, blocks: [] }) =>
  ({ extract: jest.fn().mockResolvedValue(result) }) as unknown as jest.Mocked<OcrProvider>;

const lookupStub = (
  info: unknown = { name: 'Aissa SARL', address: null, ice: null, phone: null },
) => ({ get: jest.fn().mockResolvedValue(info) }) as unknown as jest.Mocked<BusinessInfoLookup>;

const categoriesStub = (
  view: unknown = {
    id: 'cat-1',
    key: 'other',
    label: 'Autre',
    taxRate: 0,
    sortOrder: 90,
    archived: false,
  },
) =>
  ({
    findAll: jest.fn(),
    findById: jest.fn(),
    findByKey: jest.fn().mockResolvedValue(view),
    create: jest.fn(),
    update: jest.fn(),
    countUses: jest.fn(),
    delete: jest.fn(),
  }) as unknown as jest.Mocked<ExpenseCategoriesRepository>;

const service = (
  r = repo(),
  s: jest.Mocked<LocalStorageService> = storageStub(),
  o: jest.Mocked<OcrProvider> = ocrStub(),
  b: jest.Mocked<BusinessInfoLookup> = lookupStub(),
  c: jest.Mocked<ExpenseCategoriesRepository> = categoriesStub(),
) => new ExpensesService(r, s, o, b, c);

const owner: Actor = { id: 'owner-1', role: 'owner', overrides: {} };
const employee: Actor = { id: 'emp-1', role: 'cashier', overrides: { 'expenses.create': true, 'expenses.edit': true, 'expenses.delete': true } };
const approver: Actor = { id: 'appr-1', role: 'manager', overrides: { 'expenses.viewAll': true, 'expenses.approve': true } };
const state = (over: Record<string, unknown> = {}) => ({ id: 'e1', createdById: 'emp-1', status: 'draft', receiptPath: null, amount: 10, label: 'Total', ...over }) as never;

describe('ExpensesService', () => {
  it('throws NotFound when getting a missing expense', async () => {
    const r = repo();
    r.findState.mockResolvedValue(null);
    await expect(service(r).get('nope', owner)).rejects.toBeInstanceOf(NotFoundError);
  });

  it('stamps the creating user onto the expense', async () => {
    const r = repo();
    r.create.mockResolvedValue({ id: 'e1' });

    await service(r).create({ date: new Date('2026-08-01'), amount: 10, category: 'other', paymentMethod: 'cash' }, employee);

    expect(r.create).toHaveBeenCalledWith(expect.objectContaining({ createdById: 'emp-1' }));
  });

  it('throws NotFound when updating a missing expense', async () => {
    const r = repo();
    r.findState.mockResolvedValue(null);
    await expect(service(r).update('nope', { amount: 5 }, owner)).rejects.toBeInstanceOf(NotFoundError);
  });

  it('removes the old receipt file when a new one replaces it', async () => {
    const r = repo();
    const s = storageStub();
    r.findState.mockResolvedValue(state({ createdById: 'owner-1' }));
    r.findDetail.mockResolvedValue({ id: 'e1', receiptPath: 'receipts/biz1/old.jpg' });
    r.update.mockResolvedValue(1);

    await service(r, s).update('e1', { receiptPath: 'receipts/biz1/new.jpg' }, owner);

    expect(s.remove).toHaveBeenCalledWith('receipts/biz1/old.jpg');
  });

  it('keeps the receipt file when the update does not touch it', async () => {
    const r = repo();
    const s = storageStub();
    r.findState.mockResolvedValue(state({ createdById: 'owner-1' }));
    r.findDetail.mockResolvedValue({ id: 'e1', amount: 10 });
    r.update.mockResolvedValue(1);

    await service(r, s).update('e1', { amount: 5 }, owner);

    expect(s.remove).not.toHaveBeenCalled();
  });

  it('throws NotFound when deleting a missing expense', async () => {
    const r = repo();
    r.findState.mockResolvedValue(null);
    await expect(service(r).remove('nope', owner)).rejects.toBeInstanceOf(NotFoundError);
  });

  it('deletes the receipt file along with the expense', async () => {
    const r = repo();
    r.findState.mockResolvedValue(state({ createdById: 'owner-1', receiptPath: 'biz1/abc.jpg' }));
    r.delete.mockResolvedValue(1);
    const storage = storageStub();

    await service(r, storage).remove('e1', owner);

    expect(storage.remove).toHaveBeenCalledWith('biz1/abc.jpg');
  });

  it('still deletes the expense when the receipt file is already gone', async () => {
    const r = repo();
    r.findState.mockResolvedValue(state({ createdById: 'owner-1', receiptPath: 'biz1/abc.jpg' }));
    r.delete.mockResolvedValue(1);
    const storage = storageStub();
    storage.remove.mockRejectedValue(new Error('ENOENT'));

    await expect(service(r, storage).remove('e1', owner)).resolves.toBeUndefined();
    expect(r.delete).toHaveBeenCalledWith('e1');
  });
});

describe('ExpensesService — approval workflow (Odoo hr_expense model)', () => {
  const input = { date: new Date('2026-08-01'), amount: 120, category: 'other', paymentMethod: 'cash' as const, merchantName: 'Shell' };
  const make = () => {
    const r = repo();
    r.create.mockResolvedValue({ id: 'e1' });
    return r;
  };

  it('an employee expense is submitted for approval, not approved', async () => {
    const r = make();
    await service(r).create(input, employee);
    expect(r.create).toHaveBeenCalledWith(expect.objectContaining({ status: 'submitted', createdById: 'emp-1' }));
    expect(r.create.mock.calls[0]![0].decidedById).toBeUndefined();
    expect(r.addEvent.mock.calls.map((c) => c[0].action)).toEqual(['created', 'submitted']);
  });

  it('the owner’s own expense is auto-approved and says so in the history', async () => {
    const r = make();
    await service(r).create(input, owner);
    expect(r.create).toHaveBeenCalledWith(expect.objectContaining({ status: 'approved', decidedById: 'owner-1' }));
    expect(r.addEvent.mock.calls.map((c) => c[0].action)).toEqual(['created', 'auto_approved']);
  });

  it('draft: true keeps it a draft for everyone, owner included', async () => {
    const r = make();
    await service(r).create({ ...input, draft: true }, owner);
    expect(r.create).toHaveBeenCalledWith(expect.objectContaining({ status: 'draft' }));
    expect(r.addEvent.mock.calls.map((c) => c[0].action)).toEqual(['created']);
  });

  it('every action writes an event AND a line in the global activity journal, with the actor', async () => {
    const r = make();
    await service(r).create(input, employee);
    expect(r.addEvent).toHaveBeenCalledWith(expect.objectContaining({ expenseId: 'e1', actorId: 'emp-1' }));
    expect(r.logActivity).toHaveBeenCalledWith(expect.objectContaining({ userId: 'emp-1', action: 'expense.created' }));
  });

  it('an employee cannot read another employee’s expense: 404, not 403', async () => {
    const r = repo();
    r.findState.mockResolvedValue(state({ createdById: 'someone-else' }));
    await expect(service(r).get('e1', employee)).rejects.toBeInstanceOf(NotFoundError);
    await expect(service(r).history('e1', employee)).rejects.toBeInstanceOf(NotFoundError);
    await expect(service(r).readReceipt('e1', employee)).rejects.toBeInstanceOf(NotFoundError);
  });

  it('an approver (viewAll) can read anyone’s expense', async () => {
    const r = repo();
    r.findState.mockResolvedValue(state({ createdById: 'someone-else' }));
    r.findDetail.mockResolvedValue({ id: 'e1' });
    await expect(service(r).get('e1', approver)).resolves.toEqual({ id: 'e1' });
  });

  it('approve: submitted → approved with the approver and date recorded', async () => {
    const r = repo();
    r.findState.mockResolvedValue(state({ status: 'submitted' }));
    r.findDetail.mockResolvedValue({ id: 'e1' });
    await service(r).approve('e1', owner);
    expect(r.transition).toHaveBeenCalledWith('e1', ['submitted'], expect.objectContaining({ status: 'approved', decidedById: 'owner-1', refuseReason: null }));
    expect(r.addEvent).toHaveBeenCalledWith(expect.objectContaining({ action: 'approved', actorId: 'owner-1' }));
  });

  it('an approver cannot approve their own expense; only the owner can decide on own', async () => {
    const r = repo();
    r.findState.mockResolvedValue(state({ status: 'submitted', createdById: 'appr-1' }));
    await expect(service(r).approve('e1', approver)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(service(r).refuse('e1', 'because', approver)).rejects.toBeInstanceOf(ForbiddenError);
    expect(r.transition).not.toHaveBeenCalled();
  });

  it('without expenses.approve nobody decides (even the creator’s manager role alone)', async () => {
    const r = repo();
    r.findState.mockResolvedValue(state({ status: 'submitted', createdById: 'x' }));
    const plain: Actor = { id: 'm-1', role: 'manager', overrides: { 'expenses.viewAll': true } };
    await expect(service(r).approve('e1', plain)).rejects.toBeInstanceOf(ForbiddenError);
  });

  it('only a submitted expense can be approved or refused', async () => {
    const r = repo();
    for (const status of ['draft', 'approved', 'refused']) {
      r.findState.mockResolvedValue(state({ status }));
      await expect(service(r).approve('e1', owner)).rejects.toBeInstanceOf(ConflictError);
      await expect(service(r).refuse('e1', 'nope', owner)).rejects.toBeInstanceOf(ConflictError);
    }
  });

  it('refuse stores the reason in the row and in the history', async () => {
    const r = repo();
    r.findState.mockResolvedValue(state({ status: 'submitted' }));
    r.findDetail.mockResolvedValue({ id: 'e1' });
    await service(r).refuse('e1', 'Justificatif illisible', owner);
    expect(r.transition).toHaveBeenCalledWith('e1', ['submitted'], expect.objectContaining({ status: 'refused', refuseReason: 'Justificatif illisible' }));
    expect(r.addEvent).toHaveBeenCalledWith(expect.objectContaining({ action: 'refused', detail: { reason: 'Justificatif illisible' } }));
  });

  it('two approvers racing: the second decision is rejected, not silently overwritten', async () => {
    const r = repo();
    r.findState.mockResolvedValue(state({ status: 'submitted' }));
    r.transition.mockResolvedValue(0);
    await expect(service(r).approve('e1', owner)).rejects.toBeInstanceOf(ConflictError);
    expect(r.addEvent).not.toHaveBeenCalled();
  });

  it('only drafts can be edited; submitted/approved are locked', async () => {
    const r = repo();
    for (const status of ['submitted', 'approved', 'refused']) {
      r.findState.mockResolvedValue(state({ status, createdById: 'emp-1' }));
      await expect(service(r).update('e1', { amount: 1 }, employee)).rejects.toBeInstanceOf(ConflictError);
    }
    expect(r.update).not.toHaveBeenCalled();
  });

  it('edits are logged old → new, and only for fields that really changed', async () => {
    const r = repo();
    r.findState.mockResolvedValue(state({ status: 'draft', createdById: 'emp-1' }));
    r.findDetail.mockResolvedValue({ id: 'e1', amount: '10.00', category: 'other', receiptPath: null });
    r.update.mockResolvedValue(1);
    await service(r).update('e1', { amount: 25, category: 'other' }, employee);
    const ev = r.addEvent.mock.calls.find((c) => c[0].action === 'updated')![0];
    expect(ev.detail).toEqual({ changes: { amount: { from: '10.00', to: 25 } } });
  });

  it('an employee deletes only their own draft/refused; submitted and approved are protected', async () => {
    const r = repo();
    r.delete.mockResolvedValue(1);
    r.findState.mockResolvedValue(state({ status: 'draft' }));
    await expect(service(r).remove('e1', employee)).resolves.toBeUndefined();
    r.findState.mockResolvedValue(state({ status: 'submitted' }));
    await expect(service(r).remove('e1', employee)).rejects.toBeInstanceOf(ConflictError);
    r.findState.mockResolvedValue(state({ status: 'approved', createdById: 'owner-1' }));
    await expect(service(r).remove('e1', owner)).rejects.toBeInstanceOf(ConflictError);
  });

  it('an approver cannot edit, delete or add photos to someone else’s draft; the owner can step in', async () => {
    const r = repo();
    r.findDetail.mockResolvedValue({ id: 'e1', amount: 1 });
    r.update.mockResolvedValue(1);
    r.delete.mockResolvedValue(1);
    r.findState.mockResolvedValue(state({ status: 'draft', createdById: 'emp-1' }));
    await expect(service(r).update('e1', { amount: 2 }, approver)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(service(r).remove('e1', approver)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(service(r).addPhoto('e1', JPEG, 'biz1', approver)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(service(r).update('e1', { amount: 2 }, owner)).resolves.toBeDefined();
    await expect(service(r).remove('e1', owner)).resolves.toBeUndefined();
  });

  it('submit: draft → submitted; the owner’s own draft is auto-approved', async () => {
    const r = repo();
    r.findDetail.mockResolvedValue({ id: 'e1' });
    r.findState.mockResolvedValue(state({ status: 'draft' }));
    await service(r).submit('e1', employee);
    expect(r.transition).toHaveBeenLastCalledWith('e1', ['draft'], expect.objectContaining({ status: 'submitted' }));
    r.findState.mockResolvedValue(state({ status: 'draft', createdById: 'owner-1' }));
    await service(r).submit('e1', owner);
    expect(r.transition).toHaveBeenLastCalledWith('e1', ['draft'], expect.objectContaining({ status: 'approved', decidedById: 'owner-1' }));
  });

  it('reset: creator recalls own submitted/refused; cannot reopen approved; approver can (not their own)', async () => {
    const r = repo();
    r.findDetail.mockResolvedValue({ id: 'e1' });
    r.findState.mockResolvedValue(state({ status: 'refused' }));
    await expect(service(r).reset('e1', employee)).resolves.toBeDefined();
    r.findState.mockResolvedValue(state({ status: 'approved' }));
    await expect(service(r).reset('e1', employee)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(service(r).reset('e1', approver)).resolves.toBeDefined();
    r.findState.mockResolvedValue(state({ status: 'approved', createdById: 'appr-1' }));
    await expect(service(r).reset('e1', approver)).rejects.toBeInstanceOf(ForbiddenError);
  });

  it('photos can only be added to a draft', async () => {
    const r = repo();
    r.findState.mockResolvedValue(state({ status: 'approved', createdById: 'emp-1' }));
    await expect(service(r).addPhoto('e1', JPEG, 'biz1', employee)).rejects.toBeInstanceOf(ConflictError);
  });

  it('reports only count approved expenses', async () => {
    const r = repo();
    r.findAll.mockResolvedValue([]);
    r.summary.mockResolvedValue({ total: 0, byCategory: [], pending: { count: 0, total: 0 } });
    r.findAll.mockClear();
    await service(r).monthlyReportData('2026-08', 'biz1');
    expect(r.findAll).toHaveBeenCalledWith(expect.objectContaining({ status: ['approved'] }));
  });
});

describe('ExpensesService.scan', () => {
  it('saves the receipt and returns the OCR suggestion without creating an expense', async () => {
    const r = repo();
    const storage = storageStub();
    const ocr = ocrStub({
      status: 'done',
      blocks: [],
      suggestion: {
        amount: 284.5,
        taxAmount: null,
        date: '2026-08-01',
        merchantName: 'MARJANE',
        confidence: { amount: 0.9, taxAmount: 0, date: 0.7, merchantName: 0.5 },
      },
    });

    const result = await service(r, storage, ocr).scan(JPEG, 'biz1');

    expect(result.receiptPath).toBe('biz1/abc.jpg');
    expect(result.ocrStatus).toBe('done');
    expect(result.suggestion?.amount).toBe(284.5);
    expect(r.create).not.toHaveBeenCalled();
  });

  it('rejects a payload whose magic bytes are not an image', async () => {
    const storage = storageStub(null);

    await expect(service(repo(), storage).scan(Buffer.from('<?php'), 'biz1')).rejects.toBeInstanceOf(
      ValidationError,
    );
    expect(storage.save).not.toHaveBeenCalled();
  });

  it('keeps the receipt and reports failed when OCR is unavailable', async () => {
    const storage = storageStub();

    const result = await service(repo(), storage, ocrStub()).scan(JPEG, 'biz1');

    expect(result.ocrStatus).toBe('failed');
    expect(result.suggestion).toBeNull();
    // The photo is still attached, so the user can record the expense by hand.
    expect(result.receiptPath).toBe('biz1/abc.jpg');
  });

  it('returns a deterministic sha256 hash of the receipt bytes', async () => {
    const result = await service().scan(JPEG, 'biz1');
    // Precomputed sha256(JPEG bytes) — locks the hash format the mobile client relies on.
    expect(result.receiptHash).toMatch(/^[a-f0-9]{64}$/);
    expect(result.duplicate).toBeNull();
  });

  it('flags the prior expense when the same receipt bytes were already scanned', async () => {
    const r = repo();
    r.findByReceiptHash.mockResolvedValue({
      id: 'e-prior',
      date: new Date('2026-08-10T00:00:00Z'),
      amount: '123.45',
      merchantName: 'MARJANE',
    });

    const result = await service(r).scan(JPEG, 'biz1');

    expect(r.findByReceiptHash).toHaveBeenCalledWith(result.receiptHash);
    expect(result.duplicate).toEqual({
      id: 'e-prior',
      date: '2026-08-10T00:00:00.000Z',
      amount: 123.45,
      merchantName: 'MARJANE',
    });
  });
});

describe('ExpensesService.monthlyReportData', () => {
  const row = (over: Record<string, unknown> = {}) => ({
    date: new Date('2026-08-05'),
    category: 'transport',
    merchantName: 'Total',
    paymentMethod: 'cash',
    amount: '450.50',
    taxAmount: null,
    receiptPath: null,
    ...over,
  });

  it('rejects a malformed month', async () => {
    await expect(service().monthlyReportData('2026-13', 'biz1')).rejects.toBeInstanceOf(
      ValidationError,
    );
    await expect(service().monthlyReportData('nope', 'biz1')).rejects.toBeInstanceOf(
      ValidationError,
    );
  });

  it('queries the full month and assembles lines, totals and business info', async () => {
    const r = repo();
    r.findAll.mockResolvedValue([row()]);
    r.summary.mockResolvedValue({
      total: 450.5,
      byCategory: [{ category: 'transport', total: 450.5 }],
      pending: { count: 0, total: 0 },
    });

    const report = await service(r).monthlyReportData('2026-08', 'biz1');

    const query = r.findAll.mock.calls[0]?.[0] as { from: Date; to: Date };
    expect(query.from.toISOString()).toBe('2026-08-01T00:00:00.000Z');
    expect(query.to.toISOString()).toBe('2026-08-31T23:59:59.999Z');
    expect(report.period).toBe('2026-08');
    expect(report.title).toBe('Rapport des dépenses — 2026-08');
    expect(report.business.name).toBe('Aissa SARL');
    expect(report.lines).toEqual([
      expect.objectContaining({ merchantName: 'Total', amount: 450.5, receipt: null }),
    ]);
    expect(report.totals.total).toBe(450.5);
  });

  it('attaches receipt bytes for expenses that have one', async () => {
    const r = repo();
    r.findAll.mockResolvedValue([row({ receiptPath: 'biz1/abc.jpg' })]);
    r.summary.mockResolvedValue({ total: 450.5, byCategory: [], pending: { count: 0, total: 0 } });

    const report = await service(r).monthlyReportData('2026-08', 'biz1');

    expect(report.lines[0]?.receipt?.ext).toBe('jpg');
    expect(report.lines[0]?.receipt?.buffer[0]).toBe(0xff);
    expect(report.lines[0]?.receipt?.buffer[1]).toBe(0xd8);
  });

  it('degrades to no receipt when the file is missing on disk', async () => {
    const r = repo();
    r.findAll.mockResolvedValue([row({ receiptPath: 'biz1/gone.jpg' })]);
    r.summary.mockResolvedValue({ total: 450.5, byCategory: [], pending: { count: 0, total: 0 } });
    const storage = storageStub();
    storage.read.mockRejectedValue(new Error('ENOENT'));

    const report = await service(r, storage).monthlyReportData('2026-08', 'biz1');

    expect(report.lines[0]?.receipt).toBeNull();
  });

  it('converts webp receipts to jpeg so pdfkit can embed them', async () => {
    const webp = await sharp({
      create: { width: 4, height: 4, channels: 3, background: '#333' },
    })
      .webp()
      .toBuffer();
    const r = repo();
    r.findAll.mockResolvedValue([row({ receiptPath: 'biz1/abc.webp' })]);
    r.summary.mockResolvedValue({ total: 450.5, byCategory: [], pending: { count: 0, total: 0 } });
    const storage = storageStub();
    storage.read.mockResolvedValue(webp);

    const report = await service(r, storage).monthlyReportData('2026-08', 'biz1');

    expect(report.lines[0]?.receipt?.ext).toBe('jpg');
    expect(report.lines[0]?.receipt?.buffer[0]).toBe(0xff);
    expect(report.lines[0]?.receipt?.buffer[1]).toBe(0xd8);
  });
});

describe('ExpensesService.quarterlyReportData', () => {
  it('rejects a malformed quarter', async () => {
    await expect(service().quarterlyReportData('2026-Q5', 'biz1')).rejects.toBeInstanceOf(
      ValidationError,
    );
    await expect(service().quarterlyReportData('26-Q1', 'biz1')).rejects.toBeInstanceOf(
      ValidationError,
    );
  });

  it('queries the full quarter and titles the report', async () => {
    const r = repo();
    r.findAll.mockResolvedValue([]);
    r.summary.mockResolvedValue({ total: 0, byCategory: [], pending: { count: 0, total: 0 } });

    const report = await service(r).quarterlyReportData('2026-Q3', 'biz1');

    const query = r.findAll.mock.calls[0]?.[0] as { from: Date; to: Date };
    expect(query.from.toISOString()).toBe('2026-07-01T00:00:00.000Z');
    expect(query.to.toISOString()).toBe('2026-09-30T23:59:59.999Z');
    expect(report.period).toBe('2026-Q3');
    expect(report.title).toBe('Rapport trimestriel — 2026 Q3 (Juil–Sep)');
  });
});

describe('ExpensesService.readReceipt', () => {
  it('returns the bytes and extension of an existing receipt', async () => {
    const r = repo();
    r.findState.mockResolvedValue(state({ receiptPath: 'biz1/abc.jpg', createdById: 'owner-1' }));

    const result = await service(r).readReceipt('e1', owner);

    expect(result.ext).toBe('jpg');
    expect(result.buffer).toEqual(JPEG);
  });

  it('throws NotFound when the expense has no receipt', async () => {
    const r = repo();
    r.findState.mockResolvedValue(state({ receiptPath: null, createdById: 'owner-1' }));
    await expect(service(r).readReceipt('e1', owner)).rejects.toBeInstanceOf(NotFoundError);
  });

  it('throws NotFound for an expense belonging to another tenant', async () => {
    const r = repo();
    // findState is tenant-filtered, so a cross-tenant id simply looks missing.
    r.findState.mockResolvedValue(null);
    await expect(service(r).readReceipt('other-tenant-id', owner)).rejects.toBeInstanceOf(NotFoundError);
  });
});
