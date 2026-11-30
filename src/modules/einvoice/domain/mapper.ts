import { Invoice, type Address, type Party } from '@euras-tech/einvoice';

import type { BuyerSnapshot, InvoiceDetail, SellerSnapshot } from '../../invoices/domain/invoices.repository';
import { localDay } from '../../invoices/domain/seal';

/** Morocco: 0 % lines are "exonéré" (category E) and need a stated reason (BR-E-10). */
export const MA_EXEMPTION_REASON = 'Exonéré';

type Parts = { address: string | null; city: string | null; country: string };

/**
 * Street/city are optional in EN 16931; only the country is mandatory. A buyer without any address
 * (walk-in / B2C customer) therefore still gets a valid country-only postal address. The SELLER keeps
 * the requirement (legal identity of the issuer) → BR-08 when it has no address.
 */
function address(p: Parts, requireDetail: boolean): Address | undefined {
  if (!p.address && !p.city) return requireDetail ? undefined : { country: p.country };
  return { ...(p.address ? { line1: p.address } : {}), ...(p.city ? { city: p.city } : {}), country: p.country };
}

function party(s: SellerSnapshot | BuyerSnapshot, requireDetail: boolean): Party {
  const addr = address({ address: s.address, city: s.city, country: s.country }, requireDetail);
  return {
    name: s.name,
    ...(s.ice ? { legalId: { id: s.ice } } : {}),
    ...(s.ifNum ? { taxId: { id: s.ifNum } } : {}),
    ...(addr ? { address: addr } : {}),
    ...(s.phone || ('email' in s && s.email)
      ? { contact: { ...(s.phone ? { phone: s.phone } : {}), ...('email' in s && s.email ? { email: s.email } : {}) } }
      : {}),
  };
}

export interface CreditedRef {
  number: string;
  /** Casablanca calendar day (YYYY-MM-DD) of the credited invoice's issue. */
  day: string;
}

/**
 * Sealed invoice (or the data about to be sealed) → `@euras-tech/einvoice` document.
 * The package computes the EN 16931 totals, so PDF, XML and DB all come from one code path.
 */
export function toEInvoice(
  inv: Pick<InvoiceDetail, 'number' | 'date' | 'issuedAt' | 'issuedDay' | 'dueDate' | 'currency' | 'kind' | 'lines' | 'notes' | 'terms' | 'creditReason'>,
  seller: SellerSnapshot,
  buyer: BuyerSnapshot,
  credited?: CreditedRef,
): Invoice {
  const credit = inv.kind === 'credit_note';
  const doc = new Invoice({
    id: inv.number,
    // issuedDay comes from Postgres (same tz source as the numbering series); Node's localDay only for drafts.
    issueDate: inv.issuedDay ?? localDay(inv.issuedAt ?? inv.date),
    currency: inv.currency,
    type: credit ? '381' : '380',
    zeroRateCategory: 'E',
    exemptionReasons: { E: MA_EXEMPTION_REASON },
    ...(credit ? {} : { dueDate: localDay(inv.dueDate) }),
  });
  doc.setSeller(party({ ...seller }, true) as Party).setBuyer(party(buyer, false));
  for (const l of inv.lines) {
    doc.addItem({ name: l.label, price: l.priceHt, quantity: l.qty, vatRate: l.vat, ...(l.discount > 0 ? { discount: l.discount } : {}) });
  }
  if (inv.terms) doc.setPaymentTerms(localDay(inv.dueDate), inv.terms);
  if (inv.notes) doc.addNote(inv.notes);
  if (credit && inv.creditReason) doc.addNote(inv.creditReason);
  if (credited) doc.addPrecedingInvoice(credited.number, credited.day);
  return doc;
}

/**
 * EN 16931 totals (per-VAT-group rounding, BR-CO-17) for a set of lines. Single source for sealed
 * totals AND credit-note pre-checks, so a full credit note always equals its original to the cent.
 */
export function computeInvoiceTotals(lines: InvoiceDetail['lines']) {
  const doc = new Invoice({ id: 'totals', issueDate: '2000-01-01', zeroRateCategory: 'E', exemptionReasons: { E: MA_EXEMPTION_REASON } });
  for (const l of lines) {
    doc.addItem({ name: l.label || '-', price: l.priceHt, quantity: l.qty, vatRate: l.vat, ...(l.discount > 0 ? { discount: l.discount } : {}) });
  }
  return doc.totals();
}
