import { z } from 'zod';

const Prefix = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9]{1,8}$/, 'Prefix: 1-8 letters or digits')
  .transform((v) => v.toUpperCase());
const Hex = z.string().regex(/^#[0-9a-fA-F]{6}$/, 'Color must be #RRGGBB');

export const COLOR_KEYS = ['primary', 'headText', 'tableHead', 'tableHeadText', 'zebra', 'text', 'accent'] as const;
export const SHOW_KEYS = ['ice', 'ifNum', 'rc', 'patente', 'cnss', 'bank', 'signature', 'notes', 'terms', 'dueDate'] as const;
export type ColorKey = (typeof COLOR_KEYS)[number];
export type ShowKey = (typeof SHOW_KEYS)[number];
export type Colors = Record<ColorKey, string>;
export type Show = Record<ShowKey, boolean>;

/**
 * `.strict()` on purpose: there is no key to hide or move the Tijaru mark/URL, and an unknown key
 * (e.g. `hideBranding`) is a 422, not silently ignored.
 */
export const InvoiceTemplateSchema = z
  .object({
    preset: z.enum(['classic', 'modern', 'minimal']),
    colors: z.object(Object.fromEntries(COLOR_KEYS.map((k) => [k, Hex.optional()])) as Record<ColorKey, z.ZodOptional<typeof Hex>>).strict(),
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
  preset: 'classic' | 'modern' | 'minimal';
  colors: Colors;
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

export const PRESETS: Record<ResolvedTemplate['preset'], Colors> = {
  // Tijaru brand teal / orange (mark.svg).
  classic: { primary: '#0F766E', headText: '#FFFFFF', tableHead: '#0F766E', tableHeadText: '#FFFFFF', zebra: '#F3F4F6', text: '#111827', accent: '#F97316' },
  modern: { primary: '#1E293B', headText: '#FFFFFF', tableHead: '#F97316', tableHeadText: '#FFFFFF', zebra: '#FFF7ED', text: '#0F172A', accent: '#F97316' },
  minimal: { primary: '#FFFFFF', headText: '#111827', tableHead: '#E5E7EB', tableHeadText: '#111827', zebra: '#FFFFFF', text: '#111827', accent: '#6B7280' },
};

const DEFAULT_SHOW: Show = { ice: true, ifNum: true, rc: true, patente: true, cnss: false, bank: true, signature: true, notes: true, terms: true, dueDate: true };

export function resolveTemplate(row: Partial<{ preset: string; colors: unknown; font: string; language: string; invoice_prefix: string; credit_prefix: string; footer_text: string | null; bank_name: string | null; rib: string | null; show: unknown; signature_path: string | null }> | undefined): ResolvedTemplate {
  const preset = (row?.preset ?? 'classic') as ResolvedTemplate['preset'];
  const saved = (row?.colors ?? {}) as Partial<Colors>;
  const colors = { ...PRESETS[preset] };
  for (const k of COLOR_KEYS) if (typeof saved[k] === 'string') colors[k] = saved[k];
  return {
    preset,
    colors,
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
