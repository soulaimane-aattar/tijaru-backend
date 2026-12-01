import type { SellerSnapshot } from '../../invoices/domain/invoices.repository';

import { InvoicePdfService, money, type PdfInput } from './invoice-pdf.service';
import { mockInvoice } from './mock-invoice';
import { PRESET_IDS, PRESETS, resolveTemplate, STYLE_RANGES, type StyleNumKey } from './template.schema';

const seller: SellerSnapshot = { name: 'ACME SARL', ice: '001512345000078', ifNum: '12345678', rc: '55555', patente: '98765', cnss: null, address: '1 rue X', city: 'Casablanca', phone: '0522000000', country: 'MA' };
const URL = 'https://tijaru.com';

function input(over: Partial<PdfInput> = {}, tpl: Parameters<typeof resolveTemplate>[0] = undefined): PdfInput {
  const m = mockInvoice(seller);
  return { invoice: m.invoice, seller, buyer: m.buyer, template: resolveTemplate(tpl), logo: null, signature: null, tijaruUrl: URL, draft: false, ...over };
}
/** pdfkit serialises glyph runs as hex strings in TJ arrays: decode them to what a viewer would show. */
const extractText = (raw: string): string =>
  [...raw.matchAll(/<([0-9a-fA-F]+)>/g)].map((m) => Buffer.from(m[1] ?? '', 'hex').toString('latin1')).join('');
const render = async (i: PdfInput): Promise<string> => {
  const raw = (await new InvoicePdfService().render(i)).toString('latin1');
  return `${raw.slice(0, 8)}\n${extractText(raw)}\n/PAGES:${(raw.match(/\/Type \/Page\b/g) ?? []).length}`;
};
const pages = (pdf: string): number => Number(/\/PAGES:(\d+)/.exec(pdf)![1]);

describe('money', () => {
  it('formats with ASCII space and comma', () => {
    expect(money(1234.5)).toBe('1 234,50');
    expect(money(0)).toBe('0,00');
    expect(money(-1234567.891)).toBe('-1 234 567,89');
  });
});

describe('InvoicePdfService', () => {
  it('produces a PDF with number, seller legal ids, totals and the fixed Tijaru brand + URL', async () => {
    const pdf = await render(input());
    expect(pdf.startsWith('%PDF-')).toBe(true);
    for (const s of ['FA-0000-0001', 'ICE: 001512345000078', 'IF: 12345678', 'https://tijaru.com', 'Facture g']) expect(pdf).toContain(s);
  });

  it('show.ice=false hides the ICE from the body and footer but never the Tijaru brand', async () => {
    const pdf = await render(input({}, { show: { ice: false } }));
    expect(pdf).not.toContain('001512345000078');
    expect(pdf).toContain('tijaru.com');
  });

  it('draft: watermark text and no invoice number', async () => {
    const pdf = await render(input({ draft: true }));
    expect(pdf).toContain('BROUILLON');
    expect(pdf).not.toContain('FA-0000-0001');
  });

  it('credit note title and credited reference', async () => {
    const m = mockInvoice(seller);
    const pdf = await render(input({ invoice: { ...m.invoice, kind: 'credit_note', number: 'AV-2026-0001', creditReason: 'Retour' }, credited: { number: 'FA-2026-0009', day: '2026-11-01' } }));
    expect(pdf).toContain("FACTURE D'AVOIR");
    expect(pdf).toContain('FA-2026-0009');
    expect(pdf).toContain('Retour');
  });

  it('renders with logo/signature absent, unreadable images, Arabic, and English labels', async () => {
    await expect(render(input({ logo: Buffer.from('not an image'), signature: Buffer.from('nope') }))).resolves.toContain('%PDF-');
    const m = mockInvoice(seller);
    const ar = { ...m.invoice, lines: [{ ...m.invoice.lines[0]!, label: 'زيت الزيتون' }] };
    await expect(render(input({ invoice: ar }, { language: 'ar' }))).resolves.toContain('%PDF-');
    expect(await render(input({}, { language: 'en' }))).toContain('INVOICE');
  });

  it('paginates long invoices with the footer brand on every page', async () => {
    const m = mockInvoice(seller);
    const lines = Array.from({ length: 60 }, (_, i) => ({ ...m.invoice.lines[0]!, id: `l${i}`, label: `Article ${i}` }));
    const pdf = await render(input({ invoice: { ...m.invoice, lines } }));
    const n = pages(pdf);
    expect(n).toBeGreaterThan(1);
    expect(pdf.split('tijaru.com').length - 1).toBe(n);
  });

  it('survives colours that would be unreadable (contrast guard) and special characters', async () => {
    const m = mockInvoice(seller);
    const weird = { ...m.invoice, lines: [{ ...m.invoice.lines[0]!, label: 'A & B <"x"> (y) \\ z' }] };
    const pdf = await render(input({ invoice: weird }, { colors: { primary: '#FFFF00', headText: '#FFFFFF', tableHead: '#222222', tableHeadText: '#333333' } }));
    expect(pdf).toContain('%PDF-');
  });

  it.each([...PRESET_IDS])('renders with preset %s (page bg, info bg, borders, footer colours)', async (preset) => {
    const pdf = await render(input({}, { preset, colors: { ...PRESETS[preset], bg: '#FAF5E6', infoBg: '#EEEEEE', footerBg: '#222222', footerFg: '#333333' }, style: { borderWidth: 1 }, footer_text: 'Merci' } as never));
    expect(pdf).toContain('FA-0000-0001');
    expect(pdf).toContain('tijaru.com');
  });

  it('every style knob at both extremes still renders and keeps the brand + totals', async () => {
    for (const edge of [0, 1] as const) {
      const style = Object.fromEntries((Object.keys(STYLE_RANGES) as StyleNumKey[]).map((k) => [k, STYLE_RANGES[k][edge]]));
      for (const align of ['left', 'center', 'right'] as const) {
        const pdf = await render(input({}, { style: { ...style, cellAlign: align, headAlign: align } }));
        expect(pdf).toContain('tijaru.com');
        expect(pdf).toContain('Total TTC');
      }
    }
  });
});
