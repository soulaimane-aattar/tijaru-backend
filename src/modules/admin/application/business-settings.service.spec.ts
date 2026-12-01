import { ConflictError, DomainError } from '../../../common/errors';
import type { LocalStorageService } from '../../../common/storage/local-storage.service';
import type { TenantContext } from '../../../common/tenant/tenant-context';
import { fakeDb } from '../../../common/testing/db-fake';

import { BusinessSettingsService } from './business-settings.service';

const BID = 'biz1';

const tenant = (): TenantContext => ({ getBusinessId: () => BID }) as unknown as TenantContext;
const storage = () => ({}) as unknown as LocalStorageService;

const makeDb = (opts: {
  multiWarehouse?: boolean;
  enabledVatRates?: number[];
  businessMissing?: boolean;
}) =>
  fakeDb({
    'select:app.businesses': opts.businessMissing
      ? undefined
      : {
          multi_warehouse: opts.multiWarehouse ?? true,
          enabled_vat_rates: opts.enabledVatRates ?? [0, 7, 10, 14, 20],
        },
  }).db;

describe('BusinessSettingsService (read-only; writes moved to platform admin)', () => {
  it('getMultiWarehouse returns current flag', async () => {
    const p = makeDb({ multiWarehouse: false });
    const svc = new BusinessSettingsService(p, tenant(), storage());
    await expect(svc.getMultiWarehouse()).resolves.toEqual({ multiWarehouse: false });
  });

  it('getMultiWarehouse throws 404 when business missing', async () => {
    const p = makeDb({ businessMissing: true });
    const svc = new BusinessSettingsService(p, tenant(), storage());
    await expect(svc.getMultiWarehouse()).rejects.toBeInstanceOf(DomainError);
  });

  it('getVatRates returns current + allowed', async () => {
    const p = makeDb({ enabledVatRates: [0, 20] });
    const svc = new BusinessSettingsService(p, tenant(), storage());
    await expect(svc.getVatRates()).resolves.toEqual({
      enabledVatRates: [0, 20],
      allowed: [0, 7, 10, 14, 20],
    });
  });

  it('getVatRates throws 404 when business missing', async () => {
    const p = makeDb({ businessMissing: true });
    const svc = new BusinessSettingsService(p, tenant(), storage());
    await expect(svc.getVatRates()).rejects.toBeInstanceOf(DomainError);
  });
});

describe('BusinessSettingsService profile', () => {
  const row = { name: 'Eurastech', address: 'Rue X', city: 'Casa', phone: '0522', ice: '001512345000078', if_num: '12345678', rc: '55', patente: '98', cnss: null };
  it('getProfile maps if_num → ifNum', async () => {
    const svc = new BusinessSettingsService(fakeDb({ 'select:app.businesses': row }).db, tenant(), storage());
    await expect(svc.getProfile()).resolves.toMatchObject({ name: 'Eurastech', ice: '001512345000078', ifNum: '12345678', cnss: null });
  });
  it('updateProfile maps ifNum → if_num and returns the fresh profile', async () => {
    const f = fakeDb({ 'select:app.businesses': row });
    const svc = new BusinessSettingsService(f.db, tenant(), storage());
    await svc.updateProfile({ ifNum: '1234567', ice: null });
    const upd = f.calls.find((c) => c.op === 'update')!;
    expect(upd.set).toEqual({ ice: null, if_num: '1234567' });
  });
  it('updateProfile: duplicate ICE (unique violation 23505) → 409 ConflictError, not a 500', async () => {
    const f = fakeDb({
      'update:app.businesses': () => {
        throw Object.assign(new Error('duplicate key value violates unique constraint "businesses_ice_key"'), { code: '23505' });
      },
    });
    const svc = new BusinessSettingsService(f.db, tenant(), storage());
    await expect(svc.updateProfile({ ice: '001512345000078' })).rejects.toBeInstanceOf(ConflictError);
  });
  it('updateProfile: other database errors are not swallowed', async () => {
    const f = fakeDb({ 'update:app.businesses': () => { throw Object.assign(new Error('boom'), { code: '08006' }); } });
    const svc = new BusinessSettingsService(f.db, tenant(), storage());
    await expect(svc.updateProfile({ rc: 'x' })).rejects.toThrow('boom');
  });
  it('getProfile 404s when the business is missing', async () => {
    const svc = new BusinessSettingsService(fakeDb({ 'select:app.businesses': undefined }).db, tenant(), storage());
    await expect(svc.getProfile()).rejects.toBeInstanceOf(DomainError);
  });
});
