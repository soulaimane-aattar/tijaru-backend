import type { Env } from '../../../config/env';
import { levelOverrides } from '../../../domain/permissions';
import type { UsersRepository } from '../domain/users.repository';

import { UsersService } from './users.service';

const repo = () =>
  ({
    emailInUse: jest.fn().mockResolvedValue(false),
    exists: jest.fn().mockResolvedValue(true),
    findRole: jest.fn().mockResolvedValue('cashier'),
    activeModuleIds: jest.fn().mockResolvedValue(['pos', 'expenses', 'stock']),
    create: jest.fn().mockResolvedValue({ id: 'u1' }),
    update: jest.fn().mockResolvedValue({ id: 'u1' }),
  }) as unknown as jest.Mocked<UsersRepository>;

const svc = (r: jest.Mocked<UsersRepository>) =>
  new UsersService(r, { BCRYPT_COST: 4 } as unknown as Env);

const base = { name: 'A', email: 'a@x.ma', password: 'password1', role: 'cashier' as const, warehouseIds: [] };

describe('UsersService module access', () => {
  it('creates an unrestricted user by default', async () => {
    const r = repo();
    await svc(r).create(base);
    expect(r.create).toHaveBeenCalledWith(
      expect.objectContaining({ restrictModules: false, moduleAccess: [] }),
    );
  });

  it('stores an allow-list (deduplicated) when modules are given', async () => {
    const r = repo();
    await svc(r).create({ ...base, modules: ['pos', 'pos'] });
    expect(r.create).toHaveBeenCalledWith(
      expect.objectContaining({ restrictModules: true, moduleAccess: ['pos'] }),
    );
  });

  it('rejects a module the business does not have active', async () => {
    const r = repo();
    await expect(svc(r).create({ ...base, modules: ['pos', 'hr'] })).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'module_not_available' }),
    });
    expect(r.create).not.toHaveBeenCalled();
  });

  it('rejects restricting an owner', async () => {
    const r = repo();
    await expect(svc(r).create({ ...base, role: 'owner', modules: ['pos'] })).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'owner_unrestricted' }),
    });
  });

  it('update: modules=null lifts the restriction', async () => {
    const r = repo();
    await svc(r).update('u1', { modules: null });
    expect(r.update).toHaveBeenCalledWith(
      'u1',
      expect.objectContaining({ restrictModules: false, moduleAccess: [] }),
      undefined,
    );
  });

  it('update: omitting modules leaves access untouched', async () => {
    const r = repo();
    await svc(r).update('u1', { name: 'B' });
    const data = r.update.mock.calls[0]![1];
    expect(data).not.toHaveProperty('restrictModules');
    expect(data).not.toHaveProperty('moduleAccess');
  });

  it('update: rejects restricting a user who is an owner', async () => {
    const r = repo();
    r.findRole.mockResolvedValue('owner');
    await expect(svc(r).update('u1', { modules: ['pos'] })).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'owner_unrestricted' }),
    });
  });

  it('update: promoting to owner clears any restriction', async () => {
    const r = repo();
    await svc(r).update('u1', { role: 'owner' });
    expect(r.update).toHaveBeenCalledWith(
      'u1',
      expect.objectContaining({ restrictModules: false, moduleAccess: [] }),
      undefined,
    );
  });
});

describe('UsersService per-service levels (expenses)', () => {
  const caps = (r: jest.Mocked<UsersRepository>, call: 'create' | 'update') =>
    Object.fromEntries(((r[call].mock.calls[0]![call === 'create' ? 0 : 1] as { capOverrides?: { capId: string; granted: boolean }[] }).capOverrides ?? []).map((o) => [o.capId, o.granted]));

  it('invite as employee: capture own expenses, no viewAll, no approve', async () => {
    const r = repo();
    await svc(r).create({ ...base, moduleLevels: { expenses: 'employee' } });
    expect(caps(r, 'create')).toMatchObject({ 'expenses.create': true, 'expenses.viewAll': false, 'expenses.approve': false });
  });

  it('invite as approver: sees all and approves', async () => {
    const r = repo();
    await svc(r).create({ ...base, moduleLevels: { expenses: 'approver' } });
    expect(caps(r, 'create')).toMatchObject({ 'expenses.viewAll': true, 'expenses.approve': true });
  });

  it('no level chosen → no overrides written (role defaults apply)', async () => {
    const r = repo();
    await svc(r).create(base);
    expect((r.create.mock.calls[0]![0] as { capOverrides?: unknown }).capOverrides).toBeUndefined();
  });

  it('an owner cannot be given a level (owners always have everything)', async () => {
    const r = repo();
    await expect(svc(r).create({ ...base, role: 'owner', moduleLevels: { expenses: 'employee' } })).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'owner_unrestricted' }),
    });
    expect(r.create).not.toHaveBeenCalled();
  });

  it('update: changes the level of an existing user', async () => {
    const r = repo();
    await svc(r).update('u1', { moduleLevels: { expenses: 'approver' } });
    expect(caps(r, 'update')).toMatchObject({ 'expenses.approve': true });
  });

  it('update: level "default" removes the overrides so the role defaults apply again', async () => {
    const r = repo();
    await svc(r).update('u1', { moduleLevels: { expenses: 'default' } });
    const data = r.update.mock.calls[0]![1] as { capOverrides?: unknown; clearCaps?: string[] };
    expect(data.capOverrides).toBeUndefined();
    expect(data.clearCaps).toEqual(expect.arrayContaining(['expenses.approve', 'expenses.viewAll', 'expenses.create']));
  });

  it('get: exposes the derived level so the edit form can pre-select it', async () => {
    const r = repo();
    (r as unknown as { findDetail: jest.Mock }).findDetail = jest.fn().mockResolvedValue({
      id: 'u1', role: 'cashier', overrides: levelOverrides('expenses', 'approver'),
    });
    await expect(svc(r).get('u1')).resolves.toMatchObject({ moduleLevels: { expenses: 'approver' } });
  });

  it('get: a role default is not shown as a level (manager never assigned one → null)', async () => {
    const r = repo();
    (r as unknown as { findDetail: jest.Mock }).findDetail = jest.fn().mockResolvedValue({ id: 'u1', role: 'manager', overrides: [] });
    await expect(svc(r).get('u1')).resolves.toMatchObject({ moduleLevels: { expenses: null } });
  });

  it('promoting a levelled user to owner clears every override (a leftover deny would beat the owner role)', async () => {
    const r = repo();
    await svc(r).update('u1', { role: 'owner' });
    expect(r.update.mock.calls[0]![1]).toMatchObject({ restrictModules: false, clearAllOverrides: true });
  });

  it('a non-owner role change leaves overrides alone', async () => {
    const r = repo();
    await svc(r).update('u1', { role: 'manager' });
    expect((r.update.mock.calls[0]![1] as { clearAllOverrides?: boolean }).clearAllOverrides).toBeUndefined();
  });
});

