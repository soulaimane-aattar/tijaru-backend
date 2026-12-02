/**
 * Stock — role × capability matrix.
 *
 * Source of truth for backend, web, mobile.
 * Spec §6.1 (capability catalog), §6.2 (default matrix), §6.3 (hasPermission).
 *
 * Clients fetch the matrix at runtime via GET /auth/permissions.
 * Do not duplicate this file in web/mobile — they receive it from the API.
 */

export const ROLE_IDS = ['owner', 'admin', 'manager', 'stockkeeper', 'cashier', 'viewer'] as const;
export type RoleId = (typeof ROLE_IDS)[number];

export type RoleMeta = {
  id: RoleId;
  level: number;
  tone: string;
  labelFr: string;
  labelAr: string;
};

export const ROLES: Record<RoleId, RoleMeta> = {
  owner: { id: 'owner', level: 6, tone: 'brand', labelFr: 'Propriétaire', labelAr: 'مالك' },
  admin: { id: 'admin', level: 5, tone: 'purple', labelFr: 'Administrateur', labelAr: 'مدير' },
  manager: { id: 'manager', level: 4, tone: 'blue', labelFr: 'Gestionnaire', labelAr: 'مسؤول' },
  stockkeeper: { id: 'stockkeeper', level: 3, tone: 'amber', labelFr: 'Magasinier', labelAr: 'أمين المخزن' },
  cashier: { id: 'cashier', level: 2, tone: 'pink', labelFr: 'Caissier', labelAr: 'محاسب' },
  viewer: { id: 'viewer', level: 1, tone: 'gray', labelFr: 'Lecture seule', labelAr: 'قارئ فقط' },
};

export const CAPABILITY_IDS = [
  'dashboard.view',
  'products.view',
  'products.create',
  'products.edit',
  'products.delete',
  'products.viewPurchasePrice',
  'stock.in',
  'stock.out',
  'stock.transfer',
  'inventory.count',
  'warehouses.manage',
  'users.manage',
  'suppliers.manage',
  'po.manage',
  'expenses.view',
  'expenses.viewAll',
  'expenses.approve',
  'expenses.create',
  'expenses.edit',
  'expenses.delete',
  'reports.view',
  'activity.view',
  'billing.manage',
  'settings.manage',
  'hr.view',
  'hr.manage',
  'marketplace.manage',
  'marketplace.buy',
] as const;
export type CapabilityId = (typeof CAPABILITY_IDS)[number];

export type CapabilityMeta = {
  id: CapabilityId;
  domain:
    | 'dashboard'
    | 'products'
    | 'stock'
    | 'inventory'
    | 'warehouses'
    | 'users'
    | 'suppliers'
    | 'achats'
    | 'expenses'
    | 'reports'
    | 'journal'
    | 'billing'
    | 'settings'
    | 'hr'
    | 'marketplace';
  labelFr: string;
};

export const CAPABILITIES: Record<CapabilityId, CapabilityMeta> = {
  'dashboard.view': { id: 'dashboard.view', domain: 'dashboard', labelFr: 'Tableau de bord' },
  'products.view': { id: 'products.view', domain: 'products', labelFr: 'Voir produits' },
  'products.create': { id: 'products.create', domain: 'products', labelFr: 'Créer produits' },
  'products.edit': { id: 'products.edit', domain: 'products', labelFr: 'Modifier produits' },
  'products.delete': { id: 'products.delete', domain: 'products', labelFr: 'Supprimer produits' },
  'products.viewPurchasePrice': {
    id: 'products.viewPurchasePrice',
    domain: 'products',
    labelFr: "Voir prix d'achat",
  },
  'stock.in': { id: 'stock.in', domain: 'stock', labelFr: 'Entrées stock' },
  'stock.out': { id: 'stock.out', domain: 'stock', labelFr: 'Sorties stock' },
  'stock.transfer': { id: 'stock.transfer', domain: 'stock', labelFr: 'Transferts' },
  'inventory.count': { id: 'inventory.count', domain: 'inventory', labelFr: 'Inventaire physique' },
  'warehouses.manage': { id: 'warehouses.manage', domain: 'warehouses', labelFr: 'Gérer entrepôts' },
  'users.manage': { id: 'users.manage', domain: 'users', labelFr: 'Gérer utilisateurs' },
  'suppliers.manage': { id: 'suppliers.manage', domain: 'suppliers', labelFr: 'Gérer fournisseurs' },
  'po.manage': { id: 'po.manage', domain: 'achats', labelFr: 'Bons de commande' },
  'expenses.view': { id: 'expenses.view', domain: 'expenses', labelFr: 'Voir ses dépenses' },
  'expenses.viewAll': { id: 'expenses.viewAll', domain: 'expenses', labelFr: 'Voir toutes les dépenses' },
  'expenses.approve': { id: 'expenses.approve', domain: 'expenses', labelFr: 'Valider / rejeter les dépenses' },
  'expenses.create': { id: 'expenses.create', domain: 'expenses', labelFr: 'Créer dépenses' },
  'expenses.edit': { id: 'expenses.edit', domain: 'expenses', labelFr: 'Modifier dépenses' },
  'expenses.delete': { id: 'expenses.delete', domain: 'expenses', labelFr: 'Supprimer dépenses' },
  'reports.view': { id: 'reports.view', domain: 'reports', labelFr: 'Rapports' },
  'activity.view': { id: 'activity.view', domain: 'journal', labelFr: "Journal d'activité" },
  'billing.manage': { id: 'billing.manage', domain: 'billing', labelFr: 'Facturation' },
  'settings.manage': { id: 'settings.manage', domain: 'settings', labelFr: 'Paramètres' },
  'hr.view': { id: 'hr.view', domain: 'hr', labelFr: 'Voir pointage' },
  'hr.manage': { id: 'hr.manage', domain: 'hr', labelFr: 'Gérer pointage' },
  'marketplace.manage': {
    id: 'marketplace.manage',
    domain: 'marketplace',
    labelFr: 'Gérer la vitrine et les commandes reçues',
  },
  'marketplace.buy': {
    id: 'marketplace.buy',
    domain: 'marketplace',
    labelFr: 'Acheter sur la marketplace',
  },
};

/**
 * Default role → capability matrix (spec §6.2).
 * Keep insertion order = display order in admin role editor.
 */
export const ROLE_PERMS: Record<RoleId, ReadonlySet<CapabilityId>> = {
  owner: new Set<CapabilityId>(CAPABILITY_IDS),
  admin: new Set<CapabilityId>([
    'dashboard.view',
    'products.view',
    'products.create',
    'products.edit',
    'products.delete',
    'products.viewPurchasePrice',
    'stock.in',
    'stock.out',
    'stock.transfer',
    'inventory.count',
    'warehouses.manage',
    'users.manage',
    'suppliers.manage',
    'po.manage',
    'expenses.view',
    'expenses.viewAll',
    'expenses.create',
    'expenses.edit',
    'expenses.delete',
    'reports.view',
    'activity.view',
    'settings.manage',
    'hr.view',
    'hr.manage',
    'marketplace.manage',
    'marketplace.buy',
  ]),
  manager: new Set<CapabilityId>([
    'dashboard.view',
    'products.view',
    'products.create',
    'products.edit',
    'products.viewPurchasePrice',
    'stock.in',
    'stock.out',
    'stock.transfer',
    'inventory.count',
    'suppliers.manage',
    'po.manage',
    'expenses.view',
    'expenses.create',
    'expenses.edit',
    'reports.view',
    'hr.view',
    'hr.manage',
    'marketplace.manage',
    'marketplace.buy',
  ]),
  stockkeeper: new Set<CapabilityId>([
    'dashboard.view',
    'products.view',
    'stock.in',
    'stock.out',
    'stock.transfer',
    'inventory.count',
    'hr.view',
  ]),
  cashier: new Set<CapabilityId>(['dashboard.view', 'products.view', 'stock.out', 'hr.view']),
  viewer: new Set<CapabilityId>([
    'dashboard.view',
    'products.view',
    'expenses.view',
    'reports.view',
    'hr.view',
  ]),
};

export type PermissionSubject = {
  role: RoleId;
  overrides?: Partial<Record<CapabilityId, boolean>>;
};

/**
 * hasPermission — spec §6.3.
 * Per-user override (if present for the cap) wins over the role default.
 */
export function hasPermission(user: PermissionSubject | null | undefined, cap: CapabilityId): boolean {
  if (!user) return false;
  const override = user.overrides?.[cap];
  if (override !== undefined) return override;
  return ROLE_PERMS[user.role]?.has(cap) ?? false;
}

/** Effective capability set for a user (role + overrides applied). */
export function effectiveCapabilities(user: PermissionSubject): CapabilityId[] {
  return CAPABILITY_IDS.filter((cap) => hasPermission(user, cap));
}

// ─── Per-service access levels ──────────────────────────────────────────────
// A level is a bundle of capability overrides applied to one user (stored in
// `app_auth.user_overrides`), not a second permission model. Modelled on Odoo's
// hr_expense groups: Employee (own records only) vs Approver (sees all, validates).

export const MODULE_LEVEL_DEFS = {
  expenses: {
    employee: {
      grant: ['expenses.view', 'expenses.create', 'expenses.edit', 'expenses.delete'],
      deny: ['expenses.viewAll', 'expenses.approve'],
    },
    approver: {
      grant: ['expenses.view', 'expenses.viewAll', 'expenses.create', 'expenses.edit', 'expenses.delete', 'expenses.approve'],
      deny: [],
    },
  },
} as const satisfies Record<string, Record<string, { grant: readonly CapabilityId[]; deny: readonly CapabilityId[] }>>;

export type LeveledModule = keyof typeof MODULE_LEVEL_DEFS;
export const LEVELED_MODULES = Object.keys(MODULE_LEVEL_DEFS) as LeveledModule[];
export const EXPENSE_LEVELS = ['employee', 'approver'] as const;
export type ExpenseLevel = (typeof EXPENSE_LEVELS)[number];
/** `default` = remove the level: the role's own defaults apply again. */
export const EXPENSE_LEVEL_INPUTS = [...EXPENSE_LEVELS, 'default'] as const;
export type ModuleLevels = { expenses?: ExpenseLevel | 'default' | undefined };

/** Capabilities a level may override: clearing the level deletes exactly these overrides. */
export function levelCaps(module: LeveledModule): CapabilityId[] {
  const defs = Object.values(MODULE_LEVEL_DEFS[module]) as { grant: readonly CapabilityId[]; deny: readonly CapabilityId[] }[];
  return [...new Set(defs.flatMap((d) => [...d.grant, ...d.deny]))];
}

/** Capability overrides that realise `level` of `module` for a user. */
export function levelOverrides(module: LeveledModule, level: string): { capId: CapabilityId; granted: boolean }[] {
  const def = (MODULE_LEVEL_DEFS[module] as Record<string, { grant: readonly CapabilityId[]; deny: readonly CapabilityId[] }>)[level];
  if (!def) return [];
  return [
    ...def.grant.map((capId) => ({ capId, granted: true })),
    ...def.deny.map((capId) => ({ capId, granted: false })),
  ];
}

/**
 * The level the owner assigned to this user: their overrides match a level's bundle exactly. Role defaults are not a
 * "level" (a manager who was never assigned one shows none), so the edit form never invents a choice.
 */
export function assignedLevel(module: LeveledModule, overrides: Partial<Record<CapabilityId, boolean>>): string | null {
  for (const level of Object.keys(MODULE_LEVEL_DEFS[module])) {
    const bundle = levelOverrides(module, level);
    if (bundle.length && bundle.every((o) => overrides[o.capId] === o.granted)) return level;
  }
  return null;
}
