import { canonicalJson, creditLineViolation, formatNumber, sealHash } from './seal';

describe('seal', () => {
  it('canonicalJson is key-order independent and handles nesting + dates', () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: new Date('2026-01-01T00:00:00Z') } })).toBe(
      canonicalJson({ a: { c: new Date('2026-01-01T00:00:00Z'), d: 2 }, b: 1 }),
    );
  });

  it('sealHash changes with any payload change and with the previous hash', () => {
    const base = sealHash(null, { n: 'FA-2026-0001', total: 120 });
    expect(sealHash(null, { n: 'FA-2026-0001', total: 120.01 })).not.toBe(base);
    expect(sealHash('abc', { n: 'FA-2026-0001', total: 120 })).not.toBe(base);
    expect(sealHash(null, { total: 120, n: 'FA-2026-0001' })).toBe(base);
    expect(base).toMatch(/^[0-9a-f]{64}$/);
  });

  it('formats numbers per series, growing past 4 digits', () => {
    expect(formatNumber('FA', 2026, 8)).toBe('FA-2026-0008');
    expect(formatNumber('AV', 2026, 1)).toBe('AV-2026-0001');
    expect(formatNumber('INV', 2026, 12345)).toBe('INV-2026-12345');
  });
});

describe('creditLineViolation (per-line credit quantities)', () => {
  const L = (qty: number, over: Record<string, unknown> = {}) => ({ productId: 'p', label: 'Huile', qty, priceHt: 100, vat: 20, ...over });

  it('pools several invoiced lines of the same product (1 + 5 allows a credit of 3)', () => {
    expect(creditLineViolation([L(1), L(5)], [], [L(3)])).toBeNull();
    expect(creditLineViolation([L(1), L(5)], [], [L(6)])).toBeNull();
    expect(creditLineViolation([L(1), L(5)], [], [L(6.001)])).toBe('Huile');
  });

  it('counts what earlier credit notes already took (cumulative)', () => {
    expect(creditLineViolation([L(4)], [L(3)], [L(1)])).toBeNull();
    expect(creditLineViolation([L(4)], [L(3)], [L(2)])).toBe('Huile');
  });

  it('counts the same product twice within one credit note', () => {
    expect(creditLineViolation([L(4)], [], [L(3), L(2)])).toBe('Huile');
  });

  it('rejects unknown product, other price, other VAT', () => {
    for (const over of [{ productId: 'x' }, { priceHt: 99 }, { vat: 10 }]) {
      expect(creditLineViolation([L(4)], [], [L(1, over)])).toBe('Huile');
    }
  });

  it('is exact for decimal quantities (0.1 + 0.2 vs 0.3)', () => {
    expect(creditLineViolation([L(0.3)], [L(0.1)], [L(0.2)])).toBeNull();
  });
});
