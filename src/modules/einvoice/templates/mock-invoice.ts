import type { BuyerSnapshot, InvoiceDetail, SellerSnapshot } from '../../invoices/domain/invoices.repository';

/** Sample data for the live template preview (digital-invoice/macompta `getDefaultMockInvoiceData` idea). */
export function mockInvoice(seller: SellerSnapshot, prefix = 'FA'): { invoice: InvoiceDetail; buyer: BuyerSnapshot } {
  const now = new Date();
  const due = new Date(now.getTime() + 30 * 864e5);
  const line = (id: string, label: string, qty: number, priceHt: number, vat: number, discount = 0) => ({ id, productId: 'p', label, qty, priceHt, vat, discount });
  return {
    buyer: { name: 'Société Exemple SARL', ice: '002345678000045', ifNum: '4567890', address: '12 Avenue Hassan II', city: 'Rabat', country: 'MA', email: 'achats@exemple.ma', phone: null },
    invoice: {
      id: 'preview', number: `${prefix}-0000-0001`, date: now, dueDate: due, customerId: 'c', customerName: 'Société Exemple SARL',
      status: 'sent', ht: 0, tva: 0, discount: 0, total: 0, paid: 0, kind: 'invoice', issuedAt: now, issuedDay: now.toISOString().slice(0, 10), creditOfId: null,
      issuedById: 'u', issuedByName: 'U', notes: 'Merci pour votre confiance.', terms: 'Paiement à 30 jours.', currency: 'MAD',
      sealHash: null, creditReason: null, sellerSnapshot: seller, buyerSnapshot: null,
      lines: [
        line('1', 'Huile d’olive extra vierge 5L', 12, 185, 20),
        line('2', 'Olives vertes 500g', 40, 11.5, 20, 20),
        line('3', 'Sac cabas (exonéré)', 5, 8, 0),
      ],
    },
  };
}
