import { createHash } from 'node:crypto';

/** Deterministic JSON: object keys sorted recursively, no whitespace. Dates become ISO strings. */
export function canonicalJson(v: unknown): string {
  return JSON.stringify(v, (_k, val: unknown) => {
    if (val instanceof Date) return val.toISOString();
    if (val && typeof val === 'object' && !Array.isArray(val)) {
      return Object.fromEntries(Object.entries(val as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1)));
    }
    return val;
  });
}

/** Hash chain link: sha256(prevHash | canonical payload). First invoice of a series has prevHash null. */
export function sealHash(prevHash: string | null, payload: unknown): string {
  return createHash('sha256')
    .update(prevHash ?? '')
    .update('|')
    .update(canonicalJson(payload))
    .digest('hex');
}

const CASABLANCA = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Casablanca', year: 'numeric', month: '2-digit', day: '2-digit' });

/** YYYY-MM-DD calendar day in Casablanca (used for chronological-order checks and e-invoice dates). */
export function localDay(date: Date): string {
  return CASABLANCA.format(date);
}

export type InvoiceKind = 'invoice' | 'credit_note';

/** Defaults; each business can override them in its invoice template (`invoice_prefix`, `credit_prefix`). */
export const DEFAULT_PREFIX: Record<InvoiceKind, string> = { invoice: 'FA', credit_note: 'AV' };

/** `FA`, 2026, 8 → `FA-2026-0008` (grows past 4 digits instead of wrapping). */
export const formatNumber = (prefix: string, year: number, seq: number): string =>
  `${prefix}-${year}-${String(seq).padStart(4, '0')}`;

type SealLine = { productId: string; label: string; qty: number; priceHt: number; vat: number; discount: number };

/** Lines in a deterministic order, keeping only the sealed fields (DB row order is not guaranteed). */
export function sortedLines(lines: readonly SealLine[]): SealLine[] {
  return lines
    .map(({ productId, label, qty, priceHt, vat, discount }) => ({ productId, label, qty, priceHt, vat, discount }))
    .sort((a, b) => canonicalJson(a).localeCompare(canonicalJson(b)));
}

export interface DraftKeyInput {
  customerId: string;
  discount: number;
  dueDate: Date;
  notes: string | null;
  terms: string | null;
  lines: readonly SealLine[];
}

/**
 * Order-independent fingerprint of what gets sealed from a draft (customer, header discount, due date,
 * notes, terms, lines). Compared under the row lock so a concurrent edit between read and seal is
 * detected, not frozen.
 */
export function draftKey(d: DraftKeyInput): string {
  return canonicalJson({
    customerId: d.customerId,
    discount: d.discount,
    dueDate: d.dueDate,
    notes: d.notes ?? null,
    terms: d.terms ?? null,
    lines: sortedLines(d.lines),
  });
}

type CreditLine = { productId: string; label: string; qty: number; priceHt: number; vat: number };
const creditKey = (l: Pick<CreditLine, 'productId' | 'priceHt' | 'vat'>): string => `${l.productId}|${l.priceHt}|${l.vat}`;
const q3 = (n: number): number => Math.round(n * 1000) / 1000;

/**
 * Per-line credit rule: a credit line must match an invoiced line (same product, price, VAT) and the
 * quantity credited so far (other credit notes + this one) must not exceed the quantity invoiced.
 * Lines with the same key are pooled (an invoice may list the same product on several lines).
 * Returns the label of the first offending proposed line, or null.
 */
export function creditLineViolation(
  original: readonly CreditLine[],
  alreadyCredited: readonly CreditLine[],
  proposed: readonly CreditLine[],
): string | null {
  const invoiced = new Map<string, number>();
  for (const l of original) invoiced.set(creditKey(l), q3((invoiced.get(creditKey(l)) ?? 0) + l.qty));
  const used = new Map<string, number>();
  for (const l of alreadyCredited) used.set(creditKey(l), q3((used.get(creditKey(l)) ?? 0) + l.qty));
  for (const l of proposed) {
    const k = creditKey(l);
    const next = q3((used.get(k) ?? 0) + l.qty);
    if (!invoiced.has(k) || next > (invoiced.get(k) ?? 0)) return l.label;
    used.set(k, next);
  }
  return null;
}
