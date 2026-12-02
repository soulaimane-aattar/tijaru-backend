import { describe, expect, it } from '@jest/globals';

import {
  CAPABILITIES,
  CAPABILITY_IDS,
  type CapabilityId,
  ROLE_IDS,
  type RoleId,
  ROLE_PERMS,
  effectiveCapabilities,
  assignedLevel,
  hasPermission,
  levelCaps,
  levelOverrides,
} from './permissions';

/**
 * Spec §6.2 default matrix. Keep this table in sync with the spec — it is the
 * canonical regression test for the role × capability grid.
 *   ✓ = allowed, '' = denied.
 */
const MATRIX: Record<CapabilityId, Record<RoleId, boolean>> = {
  'dashboard.view':            { owner: true, admin: true, manager: true, stockkeeper: true, cashier: true, viewer: true },
  'products.view':             { owner: true, admin: true, manager: true, stockkeeper: true, cashier: true, viewer: true },
  'products.create':           { owner: true, admin: true, manager: true, stockkeeper: false, cashier: false, viewer: false },
  'products.edit':             { owner: true, admin: true, manager: true, stockkeeper: false, cashier: false, viewer: false },
  'products.delete':           { owner: true, admin: true, manager: false, stockkeeper: false, cashier: false, viewer: false },
  'products.viewPurchasePrice':{ owner: true, admin: true, manager: true, stockkeeper: false, cashier: false, viewer: false },
  'stock.in':                  { owner: true, admin: true, manager: true, stockkeeper: true, cashier: false, viewer: false },
  'stock.out':                 { owner: true, admin: true, manager: true, stockkeeper: true, cashier: true, viewer: false },
  'stock.transfer':            { owner: true, admin: true, manager: true, stockkeeper: true, cashier: false, viewer: false },
  'inventory.count':           { owner: true, admin: true, manager: true, stockkeeper: true, cashier: false, viewer: false },
  'warehouses.manage':         { owner: true, admin: true, manager: false, stockkeeper: false, cashier: false, viewer: false },
  'users.manage':              { owner: true, admin: true, manager: false, stockkeeper: false, cashier: false, viewer: false },
  'suppliers.manage':          { owner: true, admin: true, manager: true, stockkeeper: false, cashier: false, viewer: false },
  'po.manage':                 { owner: true, admin: true, manager: true, stockkeeper: false, cashier: false, viewer: false },
  'expenses.view':             { owner: true, admin: true, manager: true, stockkeeper: false, cashier: false, viewer: true },
  'expenses.viewAll':          { owner: true, admin: true, manager: false, stockkeeper: false, cashier: false, viewer: false },
  'expenses.approve':          { owner: true, admin: false, manager: false, stockkeeper: false, cashier: false, viewer: false },
  'expenses.create':           { owner: true, admin: true, manager: true, stockkeeper: false, cashier: false, viewer: false },
  'expenses.edit':             { owner: true, admin: true, manager: true, stockkeeper: false, cashier: false, viewer: false },
  'expenses.delete':           { owner: true, admin: true, manager: false, stockkeeper: false, cashier: false, viewer: false },
  'reports.view':              { owner: true, admin: true, manager: true, stockkeeper: false, cashier: false, viewer: true },
  'activity.view':             { owner: true, admin: true, manager: false, stockkeeper: false, cashier: false, viewer: false },
  'billing.manage':            { owner: true, admin: false, manager: false, stockkeeper: false, cashier: false, viewer: false },
  'settings.manage':           { owner: true, admin: true, manager: false, stockkeeper: false, cashier: false, viewer: false },
  'hr.view':                   { owner: true, admin: true, manager: true, stockkeeper: true, cashier: true, viewer: true },
  'hr.manage':                 { owner: true, admin: true, manager: true, stockkeeper: false, cashier: false, viewer: false },
  'marketplace.manage':        { owner: true, admin: true, manager: true, stockkeeper: false, cashier: false, viewer: false },
  'marketplace.buy':           { owner: true, admin: true, manager: true, stockkeeper: false, cashier: false, viewer: false },
};

describe('permissions matrix (spec §6.2)', () => {
  it.each(CAPABILITY_IDS.flatMap((cap) => ROLE_IDS.map((role) => [role, cap] as const)))(
    '%s × %s matches spec',
    (role, cap) => {
      expect(hasPermission({ role }, cap)).toBe(MATRIX[cap][role]);
    },
  );

  it('owner has every capability', () => {
    expect(ROLE_PERMS.owner.size).toBe(CAPABILITY_IDS.length);
  });

  it('viewer is read-only: dashboard, products, expenses, reports, hr', () => {
    expect([...ROLE_PERMS.viewer].sort()).toEqual(
      ['dashboard.view', 'products.view', 'expenses.view', 'reports.view', 'hr.view'].sort(),
    );
  });
});

describe('hasPermission overrides (spec §6.3)', () => {
  it('override wins over role default — granting', () => {
    expect(hasPermission({ role: 'stockkeeper' }, 'reports.view')).toBe(false);
    expect(
      hasPermission({ role: 'stockkeeper', overrides: { 'reports.view': true } }, 'reports.view'),
    ).toBe(true);
  });

  it('override wins over role default — denying', () => {
    expect(hasPermission({ role: 'admin' }, 'reports.view')).toBe(true);
    expect(
      hasPermission({ role: 'admin', overrides: { 'reports.view': false } }, 'reports.view'),
    ).toBe(false);
  });

  it('missing override falls back to role default', () => {
    expect(
      hasPermission({ role: 'cashier', overrides: { 'products.edit': true } }, 'stock.out'),
    ).toBe(true);
  });

  it('null/undefined user returns false', () => {
    expect(hasPermission(null, 'dashboard.view')).toBe(false);
    expect(hasPermission(undefined, 'dashboard.view')).toBe(false);
  });
});

describe('effectiveCapabilities', () => {
  it('returns full set for owner', () => {
    expect(effectiveCapabilities({ role: 'owner' })).toEqual([...CAPABILITY_IDS]);
  });

  it('applies overrides additively', () => {
    const caps = effectiveCapabilities({
      role: 'cashier',
      overrides: { 'reports.view': true },
    });
    expect(caps).toContain('reports.view');
    expect(caps).toContain('stock.out');
    expect(caps).not.toContain('stock.in');
  });
});

describe('expenses capabilities', () => {
  const EXPENSE_CAPS = [
    'expenses.view',
    'expenses.viewAll',
    'expenses.create',
    'expenses.edit',
    'expenses.delete',
  ] as const;

  it('registers all four expense capability ids', () => {
    for (const cap of EXPENSE_CAPS) {
      expect(CAPABILITY_IDS).toContain(cap);
      expect(CAPABILITIES[cap]?.domain).toBe('expenses');
    }
  });

  it('grants owner and admin every expense capability', () => {
    for (const cap of EXPENSE_CAPS) {
      expect(ROLE_PERMS.owner.has(cap)).toBe(true);
      expect(ROLE_PERMS.admin.has(cap)).toBe(true);
    }
  });

  it('lets manager record expenses but not delete them', () => {
    expect(ROLE_PERMS.manager.has('expenses.create')).toBe(true);
    expect(ROLE_PERMS.manager.has('expenses.edit')).toBe(true);
    expect(ROLE_PERMS.manager.has('expenses.delete')).toBe(false);
  });

  it('gives viewer read-only access and stockkeeper/cashier none', () => {
    expect(ROLE_PERMS.viewer.has('expenses.view')).toBe(true);
    expect(ROLE_PERMS.viewer.has('expenses.create')).toBe(false);
    expect(ROLE_PERMS.stockkeeper.has('expenses.view')).toBe(false);
    expect(ROLE_PERMS.cashier.has('expenses.view')).toBe(false);
  });
});

describe('per-service levels (expenses)', () => {
  const apply = (role: RoleId, level: string) => ({
    role,
    overrides: Object.fromEntries(levelOverrides('expenses', level).map((o) => [o.capId, o.granted])),
  });

  it('employee: can capture own expenses but neither sees all nor approves — even on a viewer role', () => {
    const u = apply('viewer', 'employee');
    expect(hasPermission(u, 'expenses.create')).toBe(true);
    expect(hasPermission(u, 'expenses.viewAll')).toBe(false);
    expect(hasPermission(u, 'expenses.approve')).toBe(false);
    expect(assignedLevel('expenses', u.overrides)).toBe('employee');
  });

  it('employee level also removes viewAll from an admin (explicit deny wins over the role default)', () => {
    const u = apply('admin', 'employee');
    expect(hasPermission(u, 'expenses.viewAll')).toBe(false);
  });

  it('approver: sees all and approves, on any role', () => {
    const u = apply('cashier', 'approver');
    expect(hasPermission(u, 'expenses.viewAll')).toBe(true);
    expect(hasPermission(u, 'expenses.approve')).toBe(true);
    expect(assignedLevel('expenses', u.overrides)).toBe('approver');
  });

  it('the level is what was assigned (an exact override bundle), never a guess from role defaults', () => {
    expect(assignedLevel('expenses', {})).toBeNull();
    // role defaults are not a level: a manager/admin who was never assigned one shows none
    expect(assignedLevel('expenses', { 'expenses.create': true })).toBeNull();
    // a partial or tampered bundle is not a level either
    expect(assignedLevel('expenses', { 'expenses.approve': true })).toBeNull();
  });

  it('unknown level → no overrides', () => {
    expect(levelOverrides('expenses', 'god')).toEqual([]);
  });

  it('levelCaps lists every capability a level can touch (what "default" clears)', () => {
    expect(levelCaps('expenses').sort()).toEqual(
      ['expenses.approve', 'expenses.create', 'expenses.delete', 'expenses.edit', 'expenses.view', 'expenses.viewAll'].sort(),
    );
  });
});
