import { contrast, DEFAULT_STYLE, InvoiceTemplateSchema, presetCatalog, PRESET_IDS, PRESET_STYLES, PRESETS, readable, resolveTemplate, STYLE_RANGES } from './template.schema';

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

describe('style + named presets', () => {
  it('every preset id has colours, layout defaults and valid hex values', () => {
    for (const id of PRESET_IDS) {
      expect(PRESETS[id].bg).toMatch(/^#[0-9A-Fa-f]{6}$/);
      expect(PRESET_STYLES[id]).toBeDefined();
      expect(InvoiceTemplateSchema.safeParse({ preset: id, colors: PRESETS[id] }).success).toBe(true);
    }
  });
  it('accepts in-range style, rejects out-of-range / unknown keys', () => {
    expect(InvoiceTemplateSchema.safeParse({ style: { fontSize: 11, cellAlign: 'center' } }).success).toBe(true);
    for (const k of Object.keys(STYLE_RANGES) as (keyof typeof STYLE_RANGES)[]) {
      expect(InvoiceTemplateSchema.safeParse({ style: { [k]: STYLE_RANGES[k][1] + 1 } }).success).toBe(false);
      expect(InvoiceTemplateSchema.safeParse({ style: { [k]: STYLE_RANGES[k][0] - 1 } }).success).toBe(false);
    }
    expect(InvoiceTemplateSchema.safeParse({ style: { cellAlign: 'justify' } }).success).toBe(false);
    expect(InvoiceTemplateSchema.safeParse({ style: { hideBrand: 1 } }).success).toBe(false);
  });
  it('no row → default style; saved style overrides only its own key', () => {
    expect(resolveTemplate(undefined).style).toEqual(DEFAULT_STYLE);
    expect(resolveTemplate({ style: { cellPad: 12 } }).style).toEqual({ ...DEFAULT_STYLE, cellPad: 12 });
  });
});

describe('presetCatalog', () => {
  it('lists every preset with merged style; exactly 5 non-legacy named models', () => {
    const c = presetCatalog();
    expect(c.presets.map((p) => p.id)).toEqual([...PRESET_IDS]);
    expect(c.presets.filter((p) => !p.legacy).map((p) => p.label)).toEqual(['Corporate Classic', 'Modern Minimalist', 'Elegant Professional', 'Business Formal', 'Eco Friendly']);
    expect(c.presets.every((p) => InvoiceTemplateSchema.safeParse({ preset: p.id, colors: p.colors, style: p.style, font: p.font }).success)).toBe(true);
  });
});
