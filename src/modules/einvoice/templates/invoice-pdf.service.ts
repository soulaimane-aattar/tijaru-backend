import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { Injectable } from '@nestjs/common';
import PDFDocument from 'pdfkit';

import { fontFor, registerArabicFonts } from '../../../common/pdf/arabic-fonts';
import type { BuyerSnapshot, InvoiceDetail, SellerSnapshot } from '../../invoices/domain/invoices.repository';
import { localDay } from '../../invoices/domain/seal';
import { toEInvoice, type CreditedRef } from '../domain/mapper';

import { readable, type Align, type ResolvedTemplate } from './template.schema';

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
const COL0 = { desc: 40, qty: 255, pu: 305, disc: 375, vat: 430, total: 475, end: 555 };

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
      new PDFDocument({ size: 'A4', margins: { top: p.template.style.containerPad, left: p.template.style.containerPad, right: p.template.style.containerPad, bottom: 0 }, bufferPages: true, compress: false });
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
    const st = t.style;
    // Layout scales with the container padding: m = side margin, k = content width / default (515pt).
    const m = st.containerPad;
    const W = PAGE.w - 2 * m;
    const k = W / 515;
    const fx = (o: number): number => m + (o - 40) * k;
    const col = Object.fromEntries(Object.entries(COL0).map(([n, v]) => [n, fx(v)])) as typeof COL0;
    const hdy = st.headerPad - 20; // header band grows/shrinks by 2*hdy, content shifts by hdy
    const base = st.fontSize;
    const lang = L[t.language];
    const rtl = t.language === 'ar';
    const regular = t.font === 'times' ? 'Times-Roman' : 'Helvetica';
    const bold = t.font === 'times' ? 'Times-Bold' : 'Helvetica-Bold';
    const e = toEInvoice({ ...inv, issuedAt: inv.issuedAt }, seller, buyer, p.credited);
    const totals = e.totals();
    const credit = inv.kind === 'credit_note';
    const align = rtl ? 'right' : 'left';

    const text = (s: string, x: number, y: number, o: { w?: number; bold?: boolean | undefined; size?: number; color?: string; align?: 'left' | 'right' | 'center' } = {}): void => {
      doc.font(fontFor(s, o.bold ? bold : regular)).fontSize(o.size ?? base).fillColor(o.color ?? readable(c.bg, c.text));
      doc.text(s, x, y, { width: o.w ?? 250, align: o.align ?? align, lineBreak: false, ellipsis: true });
    };

    // Page background: painted on page 1 now and on every page added later (before any content).
    const paintBg = (): void => {
      if (c.bg.toUpperCase() !== '#FFFFFF') doc.rect(0, 0, PAGE.w, PAGE.h).fill(c.bg);
    };
    paintBg();
    doc.on('pageAdded', paintBg);

    // ── header band ──
    const headBg = c.primary;
    const headFg = readable(headBg, c.headText);
    doc.rect(0, 0, PAGE.w, 92 + 2 * hdy).fill(headBg);
    let nameX = m;
    if (p.logo) {
      try {
        doc.image(p.logo, m, 18 + hdy, { fit: [64, 56] });
        nameX = m + 76;
      } catch {
        /* unsupported image type (e.g. webp): skip the logo, keep the name */
      }
    }
    text(seller.name, nameX, 30 + hdy, { w: 260 * k, bold: true, size: 15, color: headFg, align: 'left' });
    text([seller.address, seller.city].filter(Boolean).join(', '), nameX, 52 + hdy, { w: 260 * k, size: 8.5, color: headFg, align: 'left' });
    text(credit ? lang.credit! : lang.invoice!, fx(330), 24 + hdy, { w: 225 * k, bold: true, size: 17, color: headFg, align: 'right' });
    const num = p.draft ? '—' : inv.number;
    text(`${lang.number} ${num}`, fx(330), 50 + hdy, { w: 225 * k, size: 10, color: headFg, align: 'right', bold: true });
    text(`${lang.date}: ${inv.issuedDay ?? localDay(inv.issuedAt ?? inv.date)}`, fx(330), 66 + hdy, { w: 225 * k, size: 8.5, color: headFg, align: 'right' });
    doc.rect(0, 92 + 2 * hdy, PAGE.w, 3).fill(c.accent);

    // ── parties ──
    let y = 112 + 2 * hdy;
    const partyBlock = (title: string, x: number, name: string, lines: string[]): number => {
      text(title.toUpperCase(), x, y, { w: 240 * k, bold: true, size: 8, color: readable(c.infoBg, c.infoTitle) });
      text(name, x, y + 13, { w: 240 * k, bold: true, size: base + 1.5, color: readable(c.infoBg, c.infoText) });
      let yy = y + 28;
      for (const l of lines) {
        text(l, x, yy, { w: 240 * k, size: base - 0.5, color: readable(c.infoBg, c.infoText) });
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
    if (c.infoBg.toUpperCase() !== c.bg.toUpperCase()) {
      doc.rect(m - 6, y - 6, W + 12, 28 + Math.max(sLines.length, bLines.length) * 12 + 8).fill(c.infoBg);
    }
    const y1 = partyBlock(lang.seller!, rtl ? fx(305) : m, seller.name, sLines);
    const y2 = partyBlock(lang.buyer!, rtl ? m : fx(305), buyer.name, bLines);
    y = Math.max(y1, y2) + st.infoSpacing - 7;

    if (credit && p.credited) {
      text(`${lang.ref} ${p.credited.number} — ${p.credited.day}`, m, y, { w: W, size: 9, bold: true });
      y += 13;
      if (inv.creditReason) {
        text(`${lang.reason}: ${inv.creditReason}`, m, y, { w: W, size: 9 });
        y += 13;
      }
    }
    if (t.show.dueDate && !credit) {
      text(`${lang.due}: ${localDay(inv.dueDate)}`, m, y, { w: W, size: 9 });
      y += 14;
    }
    y += st.tableMargin - 14;

    // ── lines table ──
    const headFgT = readable(c.tableHead, c.tableHeadText);
    const headH = 8 + 2 * st.headPad;
    const rowH = 8 + 2 * st.cellPad;
    // 'auto' keeps the legacy look: description left (right in Arabic), numbers right.
    const pick = (a: Align, legacy: 'left' | 'right'): 'left' | 'right' | 'center' => (a === 'auto' ? legacy : a);
    const bw = st.borderWidth;
    const tableHead = (): void => {
      doc.rect(m, y, W, headH).fill(c.tableHead);
      const h = (s: string, x: number, w: number, legacy: 'left' | 'right'): void => text(s, x + 3, y + st.headPad - 0.5, { w: w - 6, bold: true, size: base - 0.5, color: headFgT, align: pick(st.headAlign, legacy) });
      h(lang.desc!, col.desc, col.qty - col.desc, rtl ? 'right' : 'left');
      h(lang.qty!, col.qty, col.pu - col.qty, 'right');
      h(lang.pu!, col.pu, col.disc - col.pu, 'right');
      h(lang.disc!, col.disc, col.vat - col.disc, 'right');
      h(`${lang.vat} %`, col.vat, col.total - col.vat, 'right');
      h(lang.total!, col.total, col.end - col.total, 'right');
      y += headH;
    };
    tableHead();
    inv.lines.forEach((l, i) => {
      if (y + rowH > BODY_BOTTOM) {
        doc.addPage();
        y = m;
        tableHead();
      }
      if (i % 2 === 1) doc.rect(m, y, W, rowH).fill(c.zebra);
      else if (c.rowOdd.toUpperCase() !== c.bg.toUpperCase()) doc.rect(m, y, W, rowH).fill(c.rowOdd);
      const cell = (s: string, x: number, w: number, legacy: 'left' | 'right'): void => text(s, x + 3, y + st.cellPad - 0.5, { w: w - 6, size: base - 0.5, align: pick(st.cellAlign, legacy) });
      cell(l.label, col.desc, col.qty - col.desc, rtl ? 'right' : 'left');
      cell(qtyFmt(l.qty), col.qty, col.pu - col.qty, 'right');
      cell(money(l.priceHt), col.pu, col.disc - col.pu, 'right');
      cell(l.discount > 0 ? money(l.discount) : '', col.disc, col.vat - col.disc, 'right');
      cell(`${l.vat}`, col.vat, col.total - col.vat, 'right');
      cell(money(e.lines[i]?.net ?? 0), col.total, col.end - col.total, 'right');
      y += rowH;
      if (bw > 0) doc.moveTo(m, y).lineTo(m + W, y).strokeColor(c.border).lineWidth(bw).stroke();
    });
    doc.moveTo(m, y).lineTo(m + W, y).strokeColor(c.accent).lineWidth(0.7).stroke();
    y += st.tableMargin - 10;

    // ── totals ──
    const need = 30 + totals.breakdown.length * 13 + 60;
    if (y + need > BODY_BOTTOM) {
      doc.addPage();
      y = m;
    }
    const tx = fx(335);
    const row = (label: string, value: string, o: { bold?: boolean; fill?: boolean } = {}): void => {
      if (o.fill) doc.rect(tx - 5, y - 3, 225 * k, 18).fill(c.primary);
      const fg = o.fill ? readable(c.primary, c.headText) : c.text;
      text(label, tx, y, { w: 120 * k, size: o.bold ? base + 1 : base, bold: o.bold, color: fg, align: 'left' });
      text(`${value} ${inv.currency}`, tx + 100 * k, y, { w: 115 * k, size: o.bold ? base + 1 : base, bold: o.bold, color: fg, align: 'right' });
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
    const info = (title: string, body: string, titleColor: string = c.notesTitle): void => {
      if (!body) return;
      if (y + 40 > BODY_BOTTOM) {
        doc.addPage();
        y = m;
      }
      text(title.toUpperCase(), m, y, { w: 300, bold: true, size: 8, color: readable(c.bg, titleColor) });
      doc.font(fontFor(body, regular)).fontSize(base - 0.5).fillColor(readable(c.bg, c.notesText));
      doc.text(body, m, y + 12, { width: 300, align });
      y = doc.y + 8;
    };
    if (t.show.bank && (t.bankName || t.rib)) {
      info(lang.bank!, [t.bankName, t.rib ? `${lang.rib}: ${t.rib.replace(/(\d{4})(?=\d)/g, '$1 ')}` : ''].filter(Boolean).join('\n'), c.title);
    }
    if (t.show.notes && inv.notes) info(lang.notes!, inv.notes);
    if (t.show.terms && inv.terms) info(lang.terms!, inv.terms);

    // ── signature ──
    if (t.show.signature && p.signature) {
      const sy = Math.min(Math.max(y, 560), BODY_BOTTOM - 70);
      text(lang.sign!, fx(400), sy, { w: 155 * k, bold: true, size: 8, color: c.accent, align: 'right' });
      try {
        doc.image(p.signature, fx(435), sy + 12, { fit: [120, 50], align: 'right' });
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
      if (c.footerBg.toUpperCase() !== c.bg.toUpperCase()) doc.rect(0, fy - 4, PAGE.w, PAGE.h - fy + 4).fill(c.footerBg);
      doc.moveTo(m, fy).lineTo(m + W, fy).strokeColor(c.accent).lineWidth(0.5).stroke();
      const legal = [
        t.show.ice && seller.ice ? `ICE ${seller.ice}` : '',
        t.show.ifNum && seller.ifNum ? `IF ${seller.ifNum}` : '',
        t.show.rc && seller.rc ? `RC ${seller.rc}` : '',
        t.show.patente && seller.patente ? `Patente ${seller.patente}` : '',
      ].filter(Boolean).join('  ·  ');
      let fyy = fy + 6;
      if (t.footerText) {
        text(t.footerText, m, fyy, { w: W, size: st.footerSize, color: readable(c.footerBg, c.footerFg), align: 'center' });
        fyy += st.footerSize + 3;
      }
      if (legal) text(legal, m, fyy, { w: W, size: st.footerSize, color: readable(c.footerBg, c.footerFg), align: 'center' });
      // Fixed brand line — not configurable (no template key exists for it).
      const by = PAGE.h - 52;
      if (logoAsset) doc.image(logoAsset, m, by, { width: 14 });
      text(`${lang.brand} · ${p.tijaruUrl}`, m + 20, by + 3, { w: 380, size: 8, color: '#6B7280', align: 'left' });
      text(`${lang.page} ${i - range.start + 1} ${lang.on} ${range.count}`, fx(400), by + 3, { w: 155 * k, size: 8, color: '#6B7280', align: 'right' });
    }
  }
}
