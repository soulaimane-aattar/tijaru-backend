import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { Injectable } from '@nestjs/common';
import PDFDocument from 'pdfkit';

import { fontFor, registerArabicFonts } from '../../../common/pdf/arabic-fonts';
import type { BuyerSnapshot, InvoiceDetail, SellerSnapshot } from '../../invoices/domain/invoices.repository';
import { localDay } from '../../invoices/domain/seal';
import { toEInvoice, type CreditedRef } from '../domain/mapper';

import { readable, type ResolvedTemplate } from './template.schema';

export interface PdfInput {
  invoice: Pick<InvoiceDetail, 'number' | 'date' | 'issuedAt' | 'issuedDay' | 'dueDate' | 'currency' | 'kind' | 'lines' | 'notes' | 'terms' | 'creditReason' | 'paid'>;
  seller: SellerSnapshot;
  buyer: BuyerSnapshot;
  credited?: CreditedRef | undefined;
  template: ResolvedTemplate;
  logo: Buffer | null;
  signature: Buffer | null;
  tijaruUrl: string;
  draft: boolean;
}

type Lang = ResolvedTemplate['language'];
const L: Record<Lang, Record<string, string>> = {
  fr: { invoice: 'FACTURE', credit: "FACTURE D'AVOIR", number: 'N°', date: 'Date', due: 'Échéance', seller: 'Émetteur', buyer: 'Client', desc: 'Désignation', qty: 'Qté', pu: 'PU HT', disc: 'Remise', vat: 'TVA', total: 'Total HT', ht: 'Total HT', tva: 'Total TVA', ttc: 'Total TTC', paid: 'Déjà réglé', due2: 'Reste à payer', notes: 'Notes', terms: 'Conditions', bank: 'Banque', rib: 'RIB', sign: 'Signature', ref: 'Avoir sur la facture', reason: 'Motif', draft: 'BROUILLON', brand: 'Facture générée avec Tijaru', page: 'Page', on: 'sur', phone: 'Tél' },
  en: { invoice: 'INVOICE', credit: 'CREDIT NOTE', number: 'No.', date: 'Date', due: 'Due date', seller: 'From', buyer: 'Bill to', desc: 'Description', qty: 'Qty', pu: 'Unit price', disc: 'Discount', vat: 'VAT', total: 'Net', ht: 'Total excl. VAT', tva: 'Total VAT', ttc: 'Total incl. VAT', paid: 'Paid', due2: 'Amount due', notes: 'Notes', terms: 'Terms', bank: 'Bank', rib: 'Account', sign: 'Signature', ref: 'Credit note for invoice', reason: 'Reason', draft: 'DRAFT', brand: 'Invoice generated with Tijaru', page: 'Page', on: 'of', phone: 'Tel' },
  ar: { invoice: 'فاتورة', credit: 'إشعار دائن', number: 'رقم', date: 'التاريخ', due: 'تاريخ الاستحقاق', seller: 'المُصدِر', buyer: 'العميل', desc: 'البيان', qty: 'الكمية', pu: 'السعر', disc: 'خصم', vat: 'ض.ق.م', total: 'الصافي', ht: 'المجموع دون ضريبة', tva: 'مجموع الضريبة', ttc: 'المجموع بالضريبة', paid: 'المدفوع', due2: 'المتبقي', notes: 'ملاحظات', terms: 'الشروط', bank: 'البنك', rib: 'الحساب', sign: 'التوقيع', ref: 'إشعار دائن عن الفاتورة', reason: 'السبب', draft: 'مسودة', brand: 'أُنشئت الفاتورة عبر Tijaru', page: 'صفحة', on: 'من', phone: 'هاتف' },
};

const PAGE = { w: 595.28, h: 841.89, m: 40 };
const BODY_BOTTOM = PAGE.h - 95;
const COL = { desc: 40, qty: 255, pu: 305, disc: 375, vat: 430, total: 475, end: 555 };

/** 1234.5 → "1 234,50" (plain ASCII space: Helvetica/WinAnsi has no narrow no-break space). */
export const money = (n: number): string => {
  const [i, d] = Math.abs(n).toFixed(2).split('.') as [string, string];
  return `${n < 0 ? '-' : ''}${i.replace(/\B(?=(\d{3})+(?!\d))/g, ' ')},${d}`;
};
const qtyFmt = (n: number): string => String(Number(n.toFixed(3)));
const logoAsset = (() => {
  try {
    return readFileSync(join(__dirname, '..', '..', '..', 'common', 'pdf', 'assets', 'tijaru-mark.png'));
  } catch {
    return null;
  }
})();

@Injectable()
export class InvoicePdfService {
  render(p: PdfInput): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const doc = // Bottom margin 0: pagination is manual (BODY_BOTTOM); a non-zero margin makes pdfkit add a page for footer text.
      new PDFDocument({ size: 'A4', margins: { top: PAGE.m, left: PAGE.m, right: PAGE.m, bottom: 0 }, bufferPages: true, compress: false });
      registerArabicFonts(doc);
      const chunks: Buffer[] = [];
      doc.on('data', (c: Buffer) => chunks.push(c));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);
      try {
        this.draw(doc, p);
        doc.end();
      } catch (e) {
        reject(e as Error);
      }
    });
  }

  private draw(doc: PDFKit.PDFDocument, p: PdfInput): void {
    const { template: t, invoice: inv, seller, buyer } = p;
    const c = t.colors;
    const lang = L[t.language];
    const rtl = t.language === 'ar';
    const regular = t.font === 'times' ? 'Times-Roman' : 'Helvetica';
    const bold = t.font === 'times' ? 'Times-Bold' : 'Helvetica-Bold';
    const e = toEInvoice({ ...inv, issuedAt: inv.issuedAt }, seller, buyer, p.credited);
    const totals = e.totals();
    const credit = inv.kind === 'credit_note';
    const align = rtl ? 'right' : 'left';

    const text = (s: string, x: number, y: number, o: { w?: number; bold?: boolean | undefined; size?: number; color?: string; align?: 'left' | 'right' | 'center' } = {}): void => {
      doc.font(fontFor(s, o.bold ? bold : regular)).fontSize(o.size ?? 9).fillColor(o.color ?? c.text);
      doc.text(s, x, y, { width: o.w ?? 250, align: o.align ?? align, lineBreak: false, ellipsis: true });
    };

    // ── header band ──
    const headBg = c.primary;
    const headFg = readable(headBg, c.headText);
    doc.rect(0, 0, PAGE.w, 92).fill(headBg);
    let nameX = PAGE.m;
    if (p.logo) {
      try {
        doc.image(p.logo, PAGE.m, 18, { fit: [64, 56] });
        nameX = PAGE.m + 76;
      } catch {
        /* unsupported image type (e.g. webp): skip the logo, keep the name */
      }
    }
    text(seller.name, nameX, 30, { w: 260, bold: true, size: 15, color: headFg, align: 'left' });
    text([seller.address, seller.city].filter(Boolean).join(', '), nameX, 52, { w: 260, size: 8.5, color: headFg, align: 'left' });
    text(credit ? lang.credit! : lang.invoice!, 330, 24, { w: 225, bold: true, size: 17, color: headFg, align: 'right' });
    const num = p.draft ? '—' : inv.number;
    text(`${lang.number} ${num}`, 330, 50, { w: 225, size: 10, color: headFg, align: 'right', bold: true });
    text(`${lang.date}: ${inv.issuedDay ?? localDay(inv.issuedAt ?? inv.date)}`, 330, 66, { w: 225, size: 8.5, color: headFg, align: 'right' });
    doc.rect(0, 92, PAGE.w, 3).fill(c.accent);

    // ── parties ──
    let y = 112;
    const partyBlock = (title: string, x: number, name: string, lines: string[]): number => {
      text(title.toUpperCase(), x, y, { w: 240, bold: true, size: 8, color: c.accent });
      text(name, x, y + 13, { w: 240, bold: true, size: 10.5 });
      let yy = y + 28;
      for (const l of lines) {
        text(l, x, yy, { w: 240, size: 8.5 });
        yy += 12;
      }
      return yy;
    };
    const sLines = [
      [seller.address, seller.city].filter(Boolean).join(', '),
      seller.phone ? `${lang.phone}: ${seller.phone}` : '',
      t.show.ice && seller.ice ? `ICE: ${seller.ice}` : '',
      t.show.ifNum && seller.ifNum ? `IF: ${seller.ifNum}` : '',
      t.show.rc && seller.rc ? `RC: ${seller.rc}` : '',
      t.show.patente && seller.patente ? `Patente: ${seller.patente}` : '',
      t.show.cnss && seller.cnss ? `CNSS: ${seller.cnss}` : '',
    ].filter(Boolean);
    const bLines = [
      [buyer.address, buyer.city].filter(Boolean).join(', '),
      buyer.ice ? `ICE: ${buyer.ice}` : '',
      buyer.ifNum ? `IF: ${buyer.ifNum}` : '',
      buyer.email ?? '',
      buyer.phone ? `${lang.phone}: ${buyer.phone}` : '',
    ].filter(Boolean);
    const y1 = partyBlock(lang.seller!, rtl ? 305 : PAGE.m, seller.name, sLines);
    const y2 = partyBlock(lang.buyer!, rtl ? PAGE.m : 305, buyer.name, bLines);
    y = Math.max(y1, y2) + 8;

    if (credit && p.credited) {
      text(`${lang.ref} ${p.credited.number} — ${p.credited.day}`, PAGE.m, y, { w: 515, size: 9, bold: true });
      y += 13;
      if (inv.creditReason) {
        text(`${lang.reason}: ${inv.creditReason}`, PAGE.m, y, { w: 515, size: 9 });
        y += 13;
      }
    }
    if (t.show.dueDate && !credit) {
      text(`${lang.due}: ${localDay(inv.dueDate)}`, PAGE.m, y, { w: 515, size: 9 });
      y += 14;
    }
    y += 6;

    // ── lines table ──
    const headFgT = readable(c.tableHead, c.tableHeadText);
    const tableHead = (): void => {
      doc.rect(PAGE.m, y, 515, 20).fill(c.tableHead);
      const h = (s: string, x: number, w: number, a: 'left' | 'right'): void => text(s, x + 3, y + 6, { w: w - 6, bold: true, size: 8.5, color: headFgT, align: a });
      h(lang.desc!, COL.desc, COL.qty - COL.desc, rtl ? 'right' : 'left');
      h(lang.qty!, COL.qty, COL.pu - COL.qty, 'right');
      h(lang.pu!, COL.pu, COL.disc - COL.pu, 'right');
      h(lang.disc!, COL.disc, COL.vat - COL.disc, 'right');
      h(`${lang.vat} %`, COL.vat, COL.total - COL.vat, 'right');
      h(lang.total!, COL.total, COL.end - COL.total, 'right');
      y += 20;
    };
    tableHead();
    inv.lines.forEach((l, i) => {
      if (y + 20 > BODY_BOTTOM) {
        doc.addPage();
        y = PAGE.m;
        tableHead();
      }
      if (i % 2 === 1) doc.rect(PAGE.m, y, 515, 20).fill(c.zebra);
      const cell = (s: string, x: number, w: number, a: 'left' | 'right'): void => text(s, x + 3, y + 6, { w: w - 6, size: 8.5, align: a });
      cell(l.label, COL.desc, COL.qty - COL.desc, rtl ? 'right' : 'left');
      cell(qtyFmt(l.qty), COL.qty, COL.pu - COL.qty, 'right');
      cell(money(l.priceHt), COL.pu, COL.disc - COL.pu, 'right');
      cell(l.discount > 0 ? money(l.discount) : '', COL.disc, COL.vat - COL.disc, 'right');
      cell(`${l.vat}`, COL.vat, COL.total - COL.vat, 'right');
      cell(money(e.lines[i]?.net ?? 0), COL.total, COL.end - COL.total, 'right');
      y += 20;
    });
    doc.moveTo(PAGE.m, y).lineTo(PAGE.m + 515, y).strokeColor(c.accent).lineWidth(0.7).stroke();
    y += 10;

    // ── totals ──
    const need = 30 + totals.breakdown.length * 13 + 60;
    if (y + need > BODY_BOTTOM) {
      doc.addPage();
      y = PAGE.m;
    }
    const tx = 335;
    const row = (label: string, value: string, o: { bold?: boolean; fill?: boolean } = {}): void => {
      if (o.fill) doc.rect(tx - 5, y - 3, 225, 18).fill(c.primary);
      const fg = o.fill ? readable(c.primary, c.headText) : c.text;
      text(label, tx, y, { w: 120, size: o.bold ? 10 : 9, bold: o.bold, color: fg, align: 'left' });
      text(`${value} ${inv.currency}`, tx + 100, y, { w: 115, size: o.bold ? 10 : 9, bold: o.bold, color: fg, align: 'right' });
      y += o.fill ? 20 : 15;
    };
    row(lang.ht!, money(totals.taxExclusive));
    for (const b of totals.breakdown) row(`${lang.vat} ${b.rate}%`, money(b.tax));
    row(lang.ttc!, money(totals.taxInclusive), { bold: true, fill: true });
    if (!credit && inv.paid > 0) {
      row(lang.paid!, money(inv.paid));
      row(lang.due2!, money(Math.max(0, totals.taxInclusive - inv.paid)), { bold: true });
    }
    y += 8;

    // ── bank / notes / terms ──
    const info = (title: string, body: string): void => {
      if (!body) return;
      if (y + 40 > BODY_BOTTOM) {
        doc.addPage();
        y = PAGE.m;
      }
      text(title.toUpperCase(), PAGE.m, y, { w: 300, bold: true, size: 8, color: c.accent });
      doc.font(fontFor(body, regular)).fontSize(8.5).fillColor(c.text);
      doc.text(body, PAGE.m, y + 12, { width: 300, align });
      y = doc.y + 8;
    };
    if (t.show.bank && (t.bankName || t.rib)) {
      info(lang.bank!, [t.bankName, t.rib ? `${lang.rib}: ${t.rib.replace(/(\d{4})(?=\d)/g, '$1 ')}` : ''].filter(Boolean).join('\n'));
    }
    if (t.show.notes && inv.notes) info(lang.notes!, inv.notes);
    if (t.show.terms && inv.terms) info(lang.terms!, inv.terms);

    // ── signature ──
    if (t.show.signature && p.signature) {
      const sy = Math.min(Math.max(y, 560), BODY_BOTTOM - 70);
      text(lang.sign!, 400, sy, { w: 155, bold: true, size: 8, color: c.accent, align: 'right' });
      try {
        doc.image(p.signature, 435, sy + 12, { fit: [120, 50], align: 'right' });
      } catch {
        /* unreadable signature: ignore */
      }
    }

    // ── every page: watermark + footer with the fixed Tijaru brand ──
    const range = doc.bufferedPageRange();
    for (let i = range.start; i < range.start + range.count; i++) {
      doc.switchToPage(i);
      if (p.draft) {
        doc.save().rotate(-35, { origin: [PAGE.w / 2, PAGE.h / 2] }).font(bold).fontSize(60).fillColor('#9CA3AF').opacity(0.14);
        doc.text(lang.draft!, 60, PAGE.h / 2 - 40, { width: PAGE.w - 120, align: 'center', lineBreak: false });
        doc.restore();
      }
      const fy = PAGE.h - 82;
      doc.moveTo(PAGE.m, fy).lineTo(PAGE.m + 515, fy).strokeColor(c.accent).lineWidth(0.5).stroke();
      const legal = [
        t.show.ice && seller.ice ? `ICE ${seller.ice}` : '',
        t.show.ifNum && seller.ifNum ? `IF ${seller.ifNum}` : '',
        t.show.rc && seller.rc ? `RC ${seller.rc}` : '',
        t.show.patente && seller.patente ? `Patente ${seller.patente}` : '',
      ].filter(Boolean).join('  ·  ');
      let fyy = fy + 6;
      if (t.footerText) {
        text(t.footerText, PAGE.m, fyy, { w: 515, size: 8, align: 'center' });
        fyy += 11;
      }
      if (legal) text(legal, PAGE.m, fyy, { w: 515, size: 8, align: 'center' });
      // Fixed brand line — not configurable (no template key exists for it).
      const by = PAGE.h - 52;
      if (logoAsset) doc.image(logoAsset, PAGE.m, by, { width: 14 });
      text(`${lang.brand} · ${p.tijaruUrl}`, PAGE.m + 20, by + 3, { w: 380, size: 8, color: '#6B7280', align: 'left' });
      text(`${lang.page} ${i - range.start + 1} ${lang.on} ${range.count}`, 400, by + 3, { w: 155, size: 8, color: '#6B7280', align: 'right' });
    }
  }
}
