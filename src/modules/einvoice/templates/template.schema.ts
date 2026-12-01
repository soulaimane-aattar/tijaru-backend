import { z } from 'zod';

const Prefix = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9]{1,8}$/, 'Prefix: 1-8 letters or digits')
  .transform((v) => v.toUpperCase());
const Hex = z.string().regex(/^#[0-9a-fA-F]{6}$/, 'Color must be #RRGGBB');

export const COLOR_KEYS = [
  'primary', 'headText', 'tableHead', 'tableHeadText', 'zebra', 'text', 'accent',
  // Per-zone colours (web template editor): page, headings, notes/terms/bank, party blocks, table, footer.
  'bg', 'title', 'notesTitle', 'notesText', 'infoBg', 'infoText', 'infoTitle', 'border', 'rowOdd', 'footerBg', 'footerFg',
] as const;
export const PRESET_IDS = [
  'classic', 'modern', 'minimal',
  'corporate_classic', 'modern_minimalist', 'elegant_professional', 'business_formal', 'eco_friendly',
] as const;
/** Numeric / enum layout knobs. Ranges are enforced here AND by the editor sliders. */
export const STYLE_RANGES = {
  fontSize: [8, 14],
  containerPad: [20, 60],
  // min 4: the 56pt logo must stay inside the band (band = 52 + 2*(headerPad-20) >= 56 only from 2).
  headerPad: [4, 40],
  infoSpacing: [0, 40],
  borderWidth: [0, 3],
  cellPad: [4, 20],
  headPad: [4, 20],
  tableMargin: [0, 40],
  footerSize: [6, 14],
} as const;
export type StyleNumKey = keyof typeof STYLE_RANGES;
export const ALIGNS = ['auto', 'left', 'center', 'right'] as const;
export type Align = (typeof ALIGNS)[number];
export interface Style extends Record<StyleNumKey, number> {
  cellAlign: Align;
  headAlign: Align;
}
export const DEFAULT_STYLE: Style = {
  fontSize: 9, containerPad: 40, headerPad: 20, infoSpacing: 15, borderWidth: 0, cellPad: 6, headPad: 6, tableMargin: 20, footerSize: 8,
  cellAlign: 'auto', headAlign: 'auto',
};
export const SHOW_KEYS = ['ice', 'ifNum', 'rc', 'patente', 'cnss', 'bank', 'signature', 'notes', 'terms', 'dueDate'] as const;
export type ColorKey = (typeof COLOR_KEYS)[number];
export type ShowKey = (typeof SHOW_KEYS)[number];
export type Colors = Record<ColorKey, string>;
export type Show = Record<ShowKey, boolean>;
export type PresetId = (typeof PRESET_IDS)[number];

/**
 * `.strict()` on purpose: there is no key to hide or move the Tijaru mark/URL, and an unknown key
 * (e.g. `hideBranding`) is a 422, not silently ignored.
 */
export const InvoiceTemplateSchema = z
  .object({
    preset: z.enum(PRESET_IDS),
    colors: z.object(Object.fromEntries(COLOR_KEYS.map((k) => [k, Hex.optional()])) as Record<ColorKey, z.ZodOptional<typeof Hex>>).strict(),
    style: z
      .object({
        ...(Object.fromEntries(
          (Object.keys(STYLE_RANGES) as StyleNumKey[]).map((k) => [k, z.number().min(STYLE_RANGES[k][0]).max(STYLE_RANGES[k][1]).optional()]),
        ) as Record<StyleNumKey, z.ZodOptional<z.ZodNumber>>),
        cellAlign: z.enum(ALIGNS).optional(),
        headAlign: z.enum(ALIGNS).optional(),
      })
      .strict(),
    font: z.enum(['helvetica', 'times']),
    language: z.enum(['fr', 'en', 'ar']),
    // Number prefixes: FA → FA-2026-0001. Uppercased; letters/digits only so numbers stay filename/URL safe.
    invoicePrefix: Prefix,
    creditPrefix: Prefix,
    footerText: z.string().trim().max(300).nullable(),
    bankName: z.string().trim().max(80).nullable(),
    rib: z.string().regex(/^\d{24}$/, 'RIB must be 24 digits').nullable(),
    show: z.object(Object.fromEntries(SHOW_KEYS.map((k) => [k, z.boolean().optional()])) as Record<ShowKey, z.ZodOptional<z.ZodBoolean>>).strict(),
  })
  .partial()
  .strict();
export type InvoiceTemplateInput = z.infer<typeof InvoiceTemplateSchema>;

export interface ResolvedTemplate {
  preset: PresetId;
  colors: Colors;
  style: Style;
  font: 'helvetica' | 'times';
  language: 'fr' | 'en' | 'ar';
  invoicePrefix: string;
  creditPrefix: string;
  footerText: string | null;
  bankName: string | null;
  rib: string | null;
  show: Show;
  hasSignature: boolean;
}

const BASE_ZONES = { bg: '#FFFFFF', rowOdd: '#FFFFFF', border: '#E5E7EB', infoBg: '#FFFFFF', footerBg: '#FFFFFF' };
const zones = (text: string, title: string, o: Partial<Colors> = {}): Partial<Colors> => ({
  ...BASE_ZONES, title, notesTitle: title, infoTitle: title, notesText: text, infoText: text, footerFg: text, ...o,
});

export const PRESETS: Record<PresetId, Colors> = {
  // Tijaru brand teal / orange (mark.svg).
  classic: { primary: '#0F766E', headText: '#FFFFFF', tableHead: '#0F766E', tableHeadText: '#FFFFFF', zebra: '#F3F4F6', text: '#111827', accent: '#F97316', ...zones('#111827', '#F97316') } as Colors,
  modern: { primary: '#1E293B', headText: '#FFFFFF', tableHead: '#F97316', tableHeadText: '#FFFFFF', zebra: '#FFF7ED', text: '#0F172A', accent: '#F97316', ...zones('#0F172A', '#F97316') } as Colors,
  minimal: { primary: '#FFFFFF', headText: '#111827', tableHead: '#E5E7EB', tableHeadText: '#111827', zebra: '#FFFFFF', text: '#111827', accent: '#6B7280', ...zones('#111827', '#6B7280') } as Colors,
  corporate_classic: { primary: '#1F2A44', headText: '#FFFFFF', tableHead: '#1F2A44', tableHeadText: '#FFFFFF', zebra: '#EEF1F7', text: '#1F2937', accent: '#B8860B', ...zones('#1F2937', '#1F2A44', { border: '#C7CEDD' }) } as Colors,
  modern_minimalist: { primary: '#FFFFFF', headText: '#111827', tableHead: '#111827', tableHeadText: '#FFFFFF', zebra: '#F9FAFB', text: '#111827', accent: '#111827', ...zones('#374151', '#111827', { border: '#E5E7EB' }) } as Colors,
  elegant_professional: { primary: '#3B2F4A', headText: '#FFFFFF', tableHead: '#6B5B7B', tableHeadText: '#FFFFFF', zebra: '#F6F2F9', text: '#2B2233', accent: '#9D7CB5', ...zones('#2B2233', '#3B2F4A', { border: '#D9CCE3', bg: '#FFFFFF' }) } as Colors,
  business_formal: { primary: '#000000', headText: '#FFFFFF', tableHead: '#000000', tableHeadText: '#FFFFFF', zebra: '#F3F4F6', text: '#000000', accent: '#000000', ...zones('#000000', '#000000', { border: '#000000' }) } as Colors,
  eco_friendly: { primary: '#166534', headText: '#FFFFFF', tableHead: '#15803D', tableHeadText: '#FFFFFF', zebra: '#F0FDF4', text: '#14532D', accent: '#84CC16', ...zones('#14532D', '#166534', { border: '#BBF7D0', bg: '#FFFFFF' }) } as Colors,
};

/** Layout defaults a preset applies on top of DEFAULT_STYLE (the editor copies these when a model is picked). */
export const PRESET_STYLES: Record<PresetId, Partial<Style>> = {
  classic: {}, modern: {}, minimal: {},
  corporate_classic: { borderWidth: 0.5, cellPad: 8, headPad: 8 },
  modern_minimalist: { borderWidth: 0.5, cellPad: 8, tableMargin: 28, headerPad: 28 },
  elegant_professional: { borderWidth: 0.5, cellPad: 9, headPad: 9, infoSpacing: 20 },
  business_formal: { borderWidth: 1, cellPad: 6, headPad: 6 },
  eco_friendly: { borderWidth: 0.5, cellPad: 8, headPad: 8 },
};

export const PRESET_FONTS: Record<PresetId, 'helvetica' | 'times'> = {
  classic: 'helvetica', modern: 'helvetica', minimal: 'helvetica',
  corporate_classic: 'times', modern_minimalist: 'helvetica', elegant_professional: 'times', business_formal: 'times', eco_friendly: 'helvetica',
};

const DEFAULT_SHOW: Show = { ice: true, ifNum: true, rc: true, patente: true, cnss: false, bank: true, signature: true, notes: true, terms: true, dueDate: true };

export function resolveTemplate(row: Partial<{ preset: string; colors: unknown; font: string; language: string; invoice_prefix: string; credit_prefix: string; footer_text: string | null; bank_name: string | null; rib: string | null; show: unknown; signature_path: string | null; style: unknown }> | undefined): ResolvedTemplate {
  const preset = (row?.preset ?? 'classic') as PresetId;
  const saved = (row?.colors ?? {}) as Partial<Colors>;
  const colors = { ...PRESETS[preset] };
  for (const k of COLOR_KEYS) if (typeof saved[k] === 'string') colors[k] = saved[k];
  return {
    preset,
    colors,
    style: { ...DEFAULT_STYLE, ...((row?.style ?? {}) as Partial<Style>) },
    font: (row?.font ?? 'helvetica') as ResolvedTemplate['font'],
    language: (row?.language ?? 'fr') as ResolvedTemplate['language'],
    invoicePrefix: row?.invoice_prefix ?? 'FA',
    creditPrefix: row?.credit_prefix ?? 'AV',
    footerText: row?.footer_text ?? null,
    bankName: row?.bank_name ?? null,
    rib: row?.rib ?? null,
    show: { ...DEFAULT_SHOW, ...((row?.show ?? {}) as Partial<Show>) },
    hasSignature: !!row?.signature_path,
  };
}

function luminance(hex: string): number {
  const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * c[0]! + 0.7152 * c[1]! + 0.0722 * c[2]!;
}

export function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

/** A legal document must stay readable: if the text colour has < 3:1 contrast on its background, use black/white. */
export function readable(bg: string, fg: string): string {
  if (contrast(bg, fg) >= 3) return fg;
  return contrast(bg, '#000000') >= contrast(bg, '#FFFFFF') ? '#000000' : '#FFFFFF';
}

const PRESET_LABELS: Record<PresetId, string> = {
  classic: 'Classique', modern: 'Moderne', minimal: 'Minimal',
  corporate_classic: 'Corporate Classic', modern_minimalist: 'Modern Minimalist', elegant_professional: 'Elegant Professional',
  business_formal: 'Business Formal', eco_friendly: 'Eco Friendly',
};

/** What editors (web, mobile) need to apply a model: one source of truth, no palette copies in the clients. */
export function presetCatalog(): { defaultStyle: Style; presets: { id: PresetId; label: string; legacy: boolean; font: 'helvetica' | 'times'; colors: Colors; style: Style }[] } {
  return {
    defaultStyle: DEFAULT_STYLE,
    presets: PRESET_IDS.map((id) => ({
      id,
      label: PRESET_LABELS[id],
      legacy: id === 'classic' || id === 'modern' || id === 'minimal',
      font: PRESET_FONTS[id],
      colors: PRESETS[id],
      style: { ...DEFAULT_STYLE, ...PRESET_STYLES[id] },
    })),
  };
}
