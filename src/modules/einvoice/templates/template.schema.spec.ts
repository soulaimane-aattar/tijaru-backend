import { contrast, InvoiceTemplateSchema, PRESETS, readable, resolveTemplate } from './template.schema';

describe('InvoiceTemplateSchema', () => {
  it('accepts a partial valid template', () => {
    expect(InvoiceTemplateSchema.safeParse({ preset: 'modern', colors: { primary: '#112233' }, show: { ice: false } }).success).toBe(true);
    expect(InvoiceTemplateSchema.safeParse({}).success).toBe(true);
  });

  it.each([['red'], ['#12345'], ['#1234567'], ['url(x)'], ['javascript:alert(1)'], ['#GGGGGG']])('rejects colour %s', (primary) => {
    expect(InvoiceTemplateSchema.safeParse({ colors: { primary } }).success).toBe(false);
  });

  it('has no key to hide the Tijaru branding: unknown keys are rejected, not ignored', () => {
    expect(InvoiceTemplateSchema.safeParse({ hideBranding: true }).success).toBe(false);
    expect(InvoiceTemplateSchema.safeParse({ show: { brand: false } }).success).toBe(false);
    expect(InvoiceTemplateSchema.safeParse({ colors: { brand: '#000000' } }).success).toBe(false);
  });

  it('validates rib (24 digits), language, font, footer length', () => {
    expect(InvoiceTemplateSchema.safeParse({ rib: '1'.repeat(24) }).success).toBe(true);
    expect(InvoiceTemplateSchema.safeParse({ rib: '123' }).success).toBe(false);
    expect(InvoiceTemplateSchema.safeParse({ language: 'de' }).success).toBe(false);
    expect(InvoiceTemplateSchema.safeParse({ font: 'comic' }).success).toBe(false);
    expect(InvoiceTemplateSchema.safeParse({ footerText: 'x'.repeat(301) }).success).toBe(false);
  });
});

describe('resolveTemplate', () => {
  it('no row → classic defaults', () => {
    const t = resolveTemplate(undefined);
    expect(t).toMatchObject({ preset: 'classic', font: 'helvetica', language: 'fr', hasSignature: false });
    expect(t.colors).toEqual(PRESETS.classic);
    expect(t.show.ice).toBe(true);
  });
  it('a saved colour overrides only its own key, on top of the preset', () => {
    const t = resolveTemplate({ preset: 'modern', colors: { primary: '#ABCDEF' } });
    expect(t.colors.primary).toBe('#ABCDEF');
    expect(t.colors.accent).toBe(PRESETS.modern.accent);
  });
});

describe('readable (contrast guard)', () => {
  it('keeps a readable pair and fixes an unreadable one', () => {
    expect(readable('#0F766E', '#FFFFFF')).toBe('#FFFFFF');
    expect(readable('#FFFF00', '#FFFFFF')).toBe('#000000');
    expect(readable('#111111', '#222222')).toBe('#FFFFFF');
    expect(contrast('#000000', '#FFFFFF')).toBeCloseTo(21, 0);
  });
});

describe('number prefixes', () => {
  it('accepts 1-8 alphanumerics and uppercases them', () => {
    expect(InvoiceTemplateSchema.parse({ invoicePrefix: 'inv', creditPrefix: ' cn2 ' })).toEqual({ invoicePrefix: 'INV', creditPrefix: 'CN2' });
  });
  it.each([[''], ['A-B'], ['FA 1'], ['é'], ['123456789'], ['FA/2026']])('rejects %j', (v) => {
    expect(InvoiceTemplateSchema.safeParse({ invoicePrefix: v }).success).toBe(false);
    expect(InvoiceTemplateSchema.safeParse({ creditPrefix: v }).success).toBe(false);
  });
  it('defaults to FA / AV', () => {
    expect(resolveTemplate(undefined)).toMatchObject({ invoicePrefix: 'FA', creditPrefix: 'AV' });
    expect(resolveTemplate({ invoice_prefix: 'INV', credit_prefix: 'CN' })).toMatchObject({ invoicePrefix: 'INV', creditPrefix: 'CN' });
  });
});
