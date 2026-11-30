import { readFileSync } from 'node:fs';

import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import type { INestApplication } from '@nestjs/common';
import { sql } from 'kysely';

import { closeTestDb, testDb } from './helpers/db';
import { createTenant } from './helpers/tenant';
import { api, bearer, bootTestApp, login, seedFresh } from './helpers/test-app';

/** Sealing, gapless numbering, immutability, credit notes and e-invoice export through the real stack. */
const binary: Parameters<ReturnType<ReturnType<typeof api>['get']>['parse']>[0] = (r, cb) => {
  const chunks: Buffer[] = [];
  r.on('data', (c: Buffer) => chunks.push(c));
  r.on('end', () => cb(null, Buffer.concat(chunks)));
};
/** pdfkit writes glyph runs as hex strings inside TJ arrays — decode to what a viewer shows. */
const textOf = (b: Buffer): string =>
  [...b.toString('latin1').matchAll(/<([0-9a-fA-F]+)>/g)].map((m) => Buffer.from(m[1] ?? '', 'hex').toString('latin1')).join('');

describe('Invoices: issue / credit note / e-invoice (e2e)', () => {
  let app: INestApplication;
  let token: string;
  let otherToken: string;
  let customerId: string;
  let productId: string;

  const draft = async (qty = 2, price = 100, vat = 20, discount = 0): Promise<string> => {
    const res = await api(app)
      .post('/api/v1/invoices')
      .set(bearer(token))
      .send({
        customerId,
        dueDate: new Date(Date.now() + 30 * 864e5).toISOString(),
        lines: [{ productId, label: 'Huile & Co <5L>', qty, priceHt: price, vat, discount }],
      })
      .expect(201);
    return res.body.id as string;
  };
  const issue = (id: string) => api(app).post(`/api/v1/invoices/${id}/issue`).set(bearer(token));
  const seq = (n: string): number => Number(/(\d+)$/.exec(n)![1]);

  beforeAll(async () => {
    await seedFresh();
    app = await bootTestApp();
    token = (await login(app, 'owner')).accessToken;
    customerId = (await testDb.selectFrom('app.customers').select('id').executeTakeFirstOrThrow()).id;
    productId = (await testDb.selectFrom('app.products').select('id').executeTakeFirstOrThrow()).id;
    await createTenant({ name: 'Other', ice: '009999999000011', moduleId: 'invoices', email: 'other@einv.test' });
    otherToken = (await login(app, 'other@einv.test')).accessToken;
  });
  afterAll(async () => {
    await app.close();
    await closeTestDb();
  });

  it('drafts get a placeholder number; issue assigns the next gapless FA number and seals totals', async () => {
    const id = await draft();
    const before = await api(app).get(`/api/v1/invoices/${id}`).set(bearer(token)).expect(200);
    expect(before.body.number).toMatch(/^BROUILLON-/);

    const res = await issue(id).expect(200);
    expect(res.body.number).toMatch(/^FA-\d{4}-\d{4,}$/);
    expect(res.body).toMatchObject({ status: 'sent', ht: 200, tva: 40, total: 240, kind: 'invoice' });
    expect(res.body.sealHash).toMatch(/^[0-9a-f]{64}$/);
    expect(res.body.sellerSnapshot).toMatchObject({ ice: '001512345000078', ifNum: '12345678' });
  });

  it('concurrent issues get distinct consecutive numbers; double-issue of one draft succeeds once', async () => {
    const [a, b, c] = [await draft(), await draft(), await draft()];
    const rs = await Promise.all([issue(a), issue(b)]);
    expect(rs.map((r) => r.status)).toEqual([200, 200]);
    const nums = rs.map((r) => seq(r.body.number)).sort((x, y) => x - y);
    expect(nums[1]! - nums[0]!).toBe(1);

    const dbl = await Promise.all([issue(c), issue(c)]);
    expect(dbl.map((r) => r.status).sort()).toEqual([200, 422]);
  });

  it('numbering stays chronological and shares the series with legacy rows', async () => {
    const id = await draft();
    const r = await issue(id).expect(200);
    const max = await testDb
      .selectFrom('app.invoices')
      .select((eb) => eb.fn.max('number').as('n'))
      .where('number', 'like', 'FA-%')
      .executeTakeFirstOrThrow();
    expect(r.body.number).toBe(max.n);
  });

  it('issued invoice is immutable through the API and the database', async () => {
    const id = await draft();
    await issue(id).expect(200);
    await api(app).patch(`/api/v1/invoices/${id}`).set(bearer(token)).send({ notes: 'x' }).expect(422);
    await api(app).post(`/api/v1/invoices/${id}/cancel`).set(bearer(token)).expect(422);
    await expect(
      testDb.updateTable('app.invoices').set({ total: 1 }).where('id', '=', id).execute(),
    ).rejects.toThrow(/immutable/);
    await expect(testDb.deleteFrom('app.invoices').where('id', '=', id).execute()).rejects.toThrow(/cannot be deleted/);
    // payments stay possible
    await api(app).post(`/api/v1/invoices/${id}/payments`).set(bearer(token)).send({ amount: 100 }).expect(201);
  });

  it('refuses header discount and non-draft creation; payments on drafts', async () => {
    const id = await draft();
    await api(app).patch(`/api/v1/invoices/${id}`).set(bearer(token)).send({ discount: 10 }).expect(200);
    const r = await issue(id).expect(422);
    expect(r.body.code).toBe('einvoice_header_discount_unsupported');
    await api(app).post(`/api/v1/invoices/${id}/payments`).set(bearer(token)).send({ amount: 1 }).expect(422);
    await api(app)
      .post('/api/v1/invoices')
      .set(bearer(token))
      .send({ customerId, dueDate: new Date().toISOString(), status: 'sent', lines: [{ productId, label: 'x', qty: 1, priceHt: 1, vat: 20 }] })
      .expect(422);
  });

  it('credit note: AV number, over-credit refused, full credit cancels the original', async () => {
    const id = await draft(2, 100, 20);
    const inv = (await issue(id).expect(200)).body;

    const cn = (await api(app).post(`/api/v1/invoices/${id}/credit-note`).set(bearer(token)).send({ reason: 'Retour marchandise' }).expect(201)).body;
    expect(cn).toMatchObject({ kind: 'credit_note', creditOfId: id, total: 240 });

    // a second full credit note would exceed the original
    const over = await api(app).post(`/api/v1/invoices/${id}/credit-note`).set(bearer(token)).send({ reason: 'again' }).expect(422);
    expect(over.body.code).toBe('credit_exceeds_invoice');

    const issued = (await issue(cn.id).expect(200)).body;
    expect(issued.number).toMatch(/^AV-\d{4}-\d{4,}$/);
    const orig = await api(app).get(`/api/v1/invoices/${id}`).set(bearer(token)).expect(200);
    expect(orig.body.status).toBe('cancelled');
    await api(app).post(`/api/v1/invoices/${cn.id}/payments`).set(bearer(token)).send({ amount: 1 }).expect(422);
    expect(inv.number).not.toBe(issued.number);
  });

  it('credit note needs an issued invoice and a reason', async () => {
    const id = await draft();
    await api(app).post(`/api/v1/invoices/${id}/credit-note`).set(bearer(token)).send({ reason: 'x' }).expect(422);
    await api(app).post(`/api/v1/invoices/${id}/credit-note`).set(bearer(token)).send({}).expect(400);
  });

  it('e-invoice: UBL download is stable, escaped, and credit notes export as CreditNote', async () => {
    const id = await draft();
    const inv = (await issue(id).expect(200)).body;
    const r1 = await api(app).get(`/api/v1/invoices/${id}/einvoice?format=ubl`).set(bearer(token)).buffer(true).expect(200);
    expect(r1.headers['content-type']).toContain('application/xml');
    expect(r1.headers['content-disposition']).toContain(`${inv.number}.xml`);
    const xml = r1.text;
    expect(xml).toContain(`<cbc:ID>${inv.number}</cbc:ID>`);
    expect(xml).toContain('Huile &amp; Co &lt;5L&gt;');
    expect(xml).toContain('<cbc:PayableAmount currencyID="MAD">240.00</cbc:PayableAmount>');
    const r2 = await api(app).get(`/api/v1/invoices/${id}/einvoice?format=ubl`).set(bearer(token)).buffer(true).expect(200);
    expect(r2.text).toBe(xml);
    expect(r2.headers['x-content-sha256']).toBe(r1.headers['x-content-sha256']);

    const cn = (await api(app).post(`/api/v1/invoices/${id}/credit-note`).set(bearer(token)).send({ reason: 'Avoir' }).expect(201)).body;
    await issue(cn.id).expect(200);
    const cx = await api(app).get(`/api/v1/invoices/${cn.id}/einvoice`).set(bearer(token)).buffer(true).expect(200);
    expect(cx.text).toContain('<CreditNote ');
    expect(cx.text).toContain(`<cbc:ID>${inv.number}</cbc:ID>`);

    const cii = await api(app).get(`/api/v1/invoices/${id}/einvoice?format=cii`).set(bearer(token)).buffer(true).expect(200);
    expect(cii.text).toContain('rsm:CrossIndustryInvoice');

    const st = await api(app).post(`/api/v1/invoices/${id}/einvoice/submit`).set(bearer(token)).expect(200);
    expect(st.body.status).toBe('accepted');
    const status = await api(app).get(`/api/v1/invoices/${id}/einvoice/status`).set(bearer(token)).expect(200);
    expect(status.body.simulated).toBe(true);
  });

  it('drafts cannot be exported; other tenants cannot see invoices or their e-invoices', async () => {
    const d = await draft();
    const e = await api(app).get(`/api/v1/invoices/${d}/einvoice`).set(bearer(token)).expect(422);
    expect(e.body.code).toBe('invoice_not_issued');
    const id = await draft();
    await issue(id).expect(200);
    await api(app).get(`/api/v1/invoices/${id}/einvoice`).set(bearer(otherToken)).expect(404);
    await api(app).post(`/api/v1/invoices/${id}/issue`).set(bearer(otherToken)).expect(404);
  });

  it('PDF: draft gets a watermark, issued uses sealed snapshots; template is tenant-scoped and strict', async () => {
    const d = await draft();
    const dr = await api(app).get(`/api/v1/invoices/${d}/pdf`).set(bearer(token)).buffer(true).parse(binary).expect(200);
    expect(dr.headers['content-type']).toBe('application/pdf');
    expect(textOf(dr.body)).toContain('BROUILLON');

    const id = await draft();
    const inv = (await issue(id).expect(200)).body;
    const pr = await api(app).get(`/api/v1/invoices/${id}/pdf`).set(bearer(token)).buffer(true).parse(binary).expect(200);
    const t = textOf(pr.body);
    expect(t).toContain(inv.number);
    expect(t).toContain('001512345000078');
    expect(t).toContain('tijaru.com');
    await api(app).get(`/api/v1/invoices/${id}/pdf`).set(bearer(otherToken)).expect(404);

    // template: defaults, save, strict schema, preview, cross-tenant isolation
    const def = await api(app).get('/api/v1/invoice-template').set(bearer(token)).expect(200);
    expect(def.body.preset).toBe('classic');
    await api(app).put('/api/v1/invoice-template').set(bearer(token)).send({ preset: 'modern', colors: { primary: '#112233' }, show: { ice: false } }).expect(200);
    await api(app).put('/api/v1/invoice-template').set(bearer(token)).send({ colors: { primary: 'red' } }).expect(400);
    await api(app).put('/api/v1/invoice-template').set(bearer(token)).send({ hideBranding: true }).expect(400);
    const saved = await api(app).get('/api/v1/invoice-template').set(bearer(token)).expect(200);
    expect(saved.body).toMatchObject({ preset: 'modern', colors: { primary: '#112233' }, show: { ice: false } });
    const other = await api(app).get('/api/v1/invoice-template').set(bearer(otherToken)).expect(200);
    expect(other.body.preset).toBe('classic');

    const iss2 = await api(app).get(`/api/v1/invoices/${id}/pdf`).set(bearer(token)).buffer(true).parse(binary).expect(200);
    expect(textOf(iss2.body)).not.toContain('001512345000078');
    expect(textOf(iss2.body)).toContain('tijaru.com');

    const prev = await api(app).post('/api/v1/invoice-template/preview').set(bearer(token)).send({ preset: 'minimal' }).buffer(true).parse(binary).expect(200);
    expect(textOf(prev.body)).toContain('FA-0000-0001');
    // preview must not persist
    expect((await api(app).get('/api/v1/invoice-template').set(bearer(token)).expect(200)).body.preset).toBe('modern');
  });

  it('signature upload accepts a PNG, rejects fake images and oversize files, can be removed', async () => {
    const png = readFileSync('src/common/pdf/assets/tijaru-mark.png');
    await api(app).post('/api/v1/invoice-template/signature').set(bearer(token)).attach('file', png, 'sig.png').expect(204);
    expect((await api(app).get('/api/v1/invoice-template').set(bearer(token)).expect(200)).body.hasSignature).toBe(true);
    await api(app).post('/api/v1/invoice-template/signature').set(bearer(token)).attach('file', Buffer.from('<?php echo 1; ?> not an image at all'), 'sig.png').expect(400);
    await api(app).post('/api/v1/invoice-template/signature').set(bearer(token)).attach('file', Buffer.concat([png, Buffer.alloc(1_100_000)]), 'big.png').expect(413);
    await api(app).delete('/api/v1/invoice-template/signature').set(bearer(token)).expect(204);
    expect((await api(app).get('/api/v1/invoice-template').set(bearer(token)).expect(200)).body.hasSignature).toBe(false);
  });

  it('prefixes are configurable per business: new prefix, same sequence, credit prefix, validation', async () => {
    const before = seq((await issue(await draft()).expect(200)).body.number);
    await api(app).put('/api/v1/invoice-template').set(bearer(token)).send({ invoicePrefix: 'a-b' }).expect(400);
    await api(app).put('/api/v1/invoice-template').set(bearer(token)).send({ invoicePrefix: 'TOOLONGPFX' }).expect(400);
    const saved = await api(app).put('/api/v1/invoice-template').set(bearer(token)).send({ invoicePrefix: 'inv', creditPrefix: 'cn' }).expect(200);
    expect(saved.body).toMatchObject({ invoicePrefix: 'INV', creditPrefix: 'CN' });

    const inv = (await issue(await draft()).expect(200)).body;
    expect(inv.number).toMatch(/^INV-\d{4}-\d{4,}$/);
    expect(seq(inv.number)).toBe(before + 1); // sequence continues across a prefix change: no gap, no restart

    const cn = (await api(app).post(`/api/v1/invoices/${inv.id}/credit-note`).set(bearer(token)).send({ reason: 'x' }).expect(201)).body;
    expect((await issue(cn.id).expect(200)).body.number).toMatch(/^CN-\d{4}-0001$|^CN-\d{4}-\d{4,}$/);

    // the exported e-invoice carries the configured number
    const xml = (await api(app).get(`/api/v1/invoices/${inv.id}/einvoice`).set(bearer(token)).buffer(true).expect(200)).text;
    expect(xml).toContain(`<cbc:ID>${inv.number}</cbc:ID>`);

    // other tenants are unaffected
    expect((await api(app).get('/api/v1/invoice-template').set(bearer(otherToken)).expect(200)).body).toMatchObject({ invoicePrefix: 'FA', creditPrefix: 'AV' });
    // preview shows the prefix without saving it
    const prev = await api(app).post('/api/v1/invoice-template/preview').set(bearer(token)).send({ invoicePrefix: 'zz' }).buffer(true).parse(binary).expect(200);
    expect(textOf(prev.body)).toContain('ZZ-0000-0001');
    expect((await api(app).get('/api/v1/invoice-template').set(bearer(token)).expect(200)).body.invoicePrefix).toBe('INV');
  });

  it('audit: a future-dated draft does not block later issues (order check uses the seal time, not the document date)', async () => {
    const future = await api(app)
      .post('/api/v1/invoices')
      .set(bearer(token))
      .send({
        customerId,
        date: new Date(Date.now() + 20 * 864e5).toISOString(),
        dueDate: new Date(Date.now() + 50 * 864e5).toISOString(),
        lines: [{ productId, label: 'Futur', qty: 1, priceHt: 10, vat: 20 }],
      })
      .expect(201);
    await issue(future.body.id).expect(200);
    await issue(await draft()).expect(200);
  });

  it('audit: walk-in buyer without address/city can be invoiced and exported (country-only postal address)', async () => {
    const c = (await api(app).post('/api/v1/customers').set(bearer(token)).send({ name: 'Client comptoir' }).expect(201)).body;
    const d = (
      await api(app)
        .post('/api/v1/invoices')
        .set(bearer(token))
        .send({ customerId: c.id, dueDate: new Date(Date.now() + 30 * 864e5).toISOString(), lines: [{ productId, label: 'x', qty: 1, priceHt: 10, vat: 20 }] })
        .expect(201)
    ).body.id as string;
    await issue(d).expect(200);
    const xml = (await api(app).get(`/api/v1/invoices/${d}/einvoice`).set(bearer(token)).buffer(true).expect(200)).text;
    const block = xml.slice(xml.indexOf('<cac:AccountingCustomerParty>'), xml.indexOf('</cac:AccountingCustomerParty>'));
    expect(block).toContain('<cbc:IdentificationCode>MA</cbc:IdentificationCode>');
    expect(block).not.toMatch(/StreetName|CityName/);
  });

  it('audit: issue validates first — nothing is consumed when the SELLER has no address', async () => {
    const before = seq((await issue(await draft()).expect(200)).body.number);
    const biz = await testDb.selectFrom('app.businesses').select(['id', 'address', 'city']).where('ice', '=', '001512345000078').executeTakeFirstOrThrow();
    await testDb.updateTable('app.businesses').set({ address: null, city: null }).where('id', '=', biz.id).execute();
    try {
      const d = await draft();
      const bad = await issue(d).expect(422);
      expect(bad.body.code).toBe('einvoice_invalid');
      expect(bad.body.title).toContain('BR-08');
      await testDb.updateTable('app.businesses').set({ address: biz.address, city: biz.city }).where('id', '=', biz.id).execute();
      expect(seq((await issue(d).expect(200)).body.number)).toBe(before + 1); // the failed attempt consumed no number
    } finally {
      await testDb.updateTable('app.businesses').set({ address: biz.address, city: biz.city }).where('id', '=', biz.id).execute();
    }
  });

  it('audit: full credit note of a multi-line invoice equals the original; credit note keeps its customer', async () => {
    const lines = [1, 2, 3].map((i) => ({ productId, label: `Ligne ${i}`, qty: 1, priceHt: 0.14, vat: 20 }));
    const id = (
      await api(app)
        .post('/api/v1/invoices')
        .set(bearer(token))
        .send({ customerId, dueDate: new Date(Date.now() + 30 * 864e5).toISOString(), lines })
        .expect(201)
    ).body.id as string;
    const inv = (await issue(id).expect(200)).body;
    expect(inv.total).toBe(0.5); // per-rate-group VAT: 0.42 * 20% = 0.084 → 0.08 (per-line rounding would give 0.09)
    const cn = (await api(app).post(`/api/v1/invoices/${id}/credit-note`).set(bearer(token)).send({ reason: 'Retour' }).expect(201)).body;
    expect(cn.total).toBe(0.5);
    const other = (await api(app).post('/api/v1/customers').set(bearer(token)).send({ name: 'Autre', city: 'Fès' }).expect(201)).body.id;
    const r = await api(app).patch(`/api/v1/invoices/${cn.id}`).set(bearer(token)).send({ customerId: other }).expect(422);
    expect(r.body.code).toBe('credit_note_customer_locked');
    await issue(cn.id).expect(200);
    expect((await api(app).get(`/api/v1/invoices/${id}`).set(bearer(token)).expect(200)).body.status).toBe('cancelled');
  });

  it('numbering is chronological: a series already sealed LATER than now rejects the issue and consumes no number', async () => {
    const biz = await testDb.selectFrom('app.businesses').select('id').where('ice', '=', '001512345000078').executeTakeFirstOrThrow();
    const user = await testDb.selectFrom('app_auth.users').select('id').where('business_id', '=', biz.id).executeTakeFirstOrThrow();
    const before = seq((await issue(await draft()).expect(200)).body.number);
    // Fixture must stay in the SAME Casablanca year as "now" (the series is kind+year): Dec 30 noon UTC.
    // In the last days of a year there is no later same-year day to use, so skip instead of flaking every New Year.
    const fixtureAt = new Date(Date.UTC(new Date().getUTCFullYear(), 11, 30, 12));
    if (fixtureAt.getTime() - Date.now() < 2 * 864e5) {
      console.warn('skipping chronology fixture test: too close to year end');
      return;
    }
    const fixtureId = `future_${Date.now()}`;
    await testDb.transaction().execute(async (trx) => {
      await sql`set local session_replication_role = replica`.execute(trx); // bypass the immutability trigger for the fixture only
      await trx
        .insertInto('app.invoices')
        .values({
          id: fixtureId, business_id: biz.id, number: `ZZ-FIXTURE-${Date.now()}`, due_date: new Date(), customer_id: customerId, issued_by_id: user.id,
          status: 'sent', ht: 1, tva: 0, total: 1, updatedAt: new Date(), issued_at: fixtureAt,
        })
        .execute();
    });
    try {
      const bad = await issue(await draft()).expect(422);
      expect(bad.body.code).toBe('issue_date_before_last');
    } finally {
      await testDb.transaction().execute(async (trx) => {
        await sql`set local session_replication_role = replica`.execute(trx);
        await trx.deleteFrom('app.invoices').where('id', '=', fixtureId).execute();
      });
    }
    expect(seq((await issue(await draft()).expect(200)).body.number)).toBe(before + 1); // the rejected attempt consumed nothing
  });

  it('audit: credit lines pool same-product lines and are capped cumulatively across credit notes', async () => {
    const mk = async (lines: unknown[]) =>
      (await api(app).post('/api/v1/invoices').set(bearer(token)).send({ customerId, dueDate: new Date(Date.now() + 30 * 864e5).toISOString(), lines }).expect(201)).body.id as string;
    const credit = (id: string, qty: number, expectStatus: number) =>
      api(app).post(`/api/v1/invoices/${id}/credit-note`).set(bearer(token)).send({ reason: 'Retour', lines: [{ productId, label: 'Huile', qty, priceHt: 10, vat: 20 }] }).expect(expectStatus);

    // two invoiced lines of the same product (1 + 5): crediting 3 is allowed, 7 is not
    const pooled = await mk([
      { productId, label: 'Huile', qty: 1, priceHt: 10, vat: 20 },
      { productId, label: 'Huile', qty: 5, priceHt: 10, vat: 20 },
    ]);
    await issue(pooled).expect(200);
    await credit(pooled, 7, 422);
    await credit(pooled, 3, 201);

    // single line of 4: 3 then 2 is refused (cumulative 5 > 4), 3 then 1 is accepted and both can be issued
    const single = await mk([{ productId, label: 'Huile', qty: 4, priceHt: 10, vat: 20 }]);
    await issue(single).expect(200);
    const first = (await credit(single, 3, 201)).body;
    const over = await credit(single, 2, 422);
    expect(over.body.code).toBe('credit_line_not_in_invoice');
    const second = (await credit(single, 1, 201)).body;
    await issue(first.id).expect(200);
    await issue(second.id).expect(200);
    expect((await api(app).get(`/api/v1/invoices/${single}`).set(bearer(token)).expect(200)).body.status).toBe('cancelled'); // 3 + 1 = fully credited
  });
});
