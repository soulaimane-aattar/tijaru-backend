import { Injectable } from '@nestjs/common';
import { sql } from 'kysely';

import { DomainError } from '../../../common/errors';
import { Db } from '../../../database';
import { newId } from '../../../database/ids';
import type {
  BuyerSnapshot,
  InvoiceCreateData,
  InvoiceDetail,
  InvoiceLineData,
  InvoiceRow,
  InvoiceUpdateData,
  IssueData,
  ListParams,
  ListResult,
  SellerSnapshot,
} from '../domain/invoices.repository';
import { InvoicesRepository } from '../domain/invoices.repository';
import { creditLineViolation, DEFAULT_PREFIX, formatNumber, type InvoiceKind } from '../domain/seal';
import type { InvoiceStatus } from '../dto/invoices.dto';

const escapeLike = (s: string): string => s.replace(/[\\%_]/g, '\\$&');

@Injectable()
export class KyselyInvoicesRepository extends InvoicesRepository {
  constructor(private readonly db: Db) {
    super();
  }

  async create(data: InvoiceCreateData): Promise<InvoiceDetail> {
    const id = newId();
    await this.db.tx(async (q) => {
      await q
        .insertInto('app.invoices')
        .values({
          id,
          business_id: data.businessId,
          number: data.number,
          date: data.date,
          due_date: data.dueDate,
          customer_id: data.customerId,
          issued_by_id: data.issuedById,
          status: data.status,
          ht: data.ht,
          tva: data.tva,
          discount: data.discount,
          total: data.total,
          notes: data.notes,
          terms: data.terms,
          kind: data.kind ?? 'invoice',
          credit_of_id: data.creditOfId ?? null,
          credit_reason: data.creditReason ?? null,
          updatedAt: new Date(),
        })
        .execute();
      await this.insertLines(q, data.businessId, id, data.lines);
    });
    return (await this.findDetail(data.businessId, id))!;
  }

  async update(id: string, data: InvoiceUpdateData): Promise<InvoiceDetail> {
    const businessId = this.db.businessId;
    await this.db.tx(async (q) => {
      if (data.lines) {
        await q.deleteFrom('app.invoice_lines').where('business_id', '=', businessId).where('invoice_id', '=', id).execute();
        await this.insertLines(q, businessId, id, data.lines);
      }
      await q
        .updateTable('app.invoices')
        .set({
          updatedAt: new Date(),
          ...(data.date !== undefined ? { date: data.date } : {}),
          ...(data.dueDate !== undefined ? { due_date: data.dueDate } : {}),
          ...(data.customerId !== undefined ? { customer_id: data.customerId } : {}),
          ...(data.status !== undefined ? { status: data.status } : {}),
          ...(data.ht !== undefined ? { ht: data.ht } : {}),
          ...(data.tva !== undefined ? { tva: data.tva } : {}),
          ...(data.discount !== undefined ? { discount: data.discount } : {}),
          ...(data.total !== undefined ? { total: data.total } : {}),
          ...(data.notes !== undefined ? { notes: data.notes } : {}),
          ...(data.terms !== undefined ? { terms: data.terms } : {}),
        })
        .where('business_id', '=', businessId)
        .where('id', '=', id)
        .execute();
    });
    return (await this.findDetail(businessId, id))!;
  }

  private async insertLines(
    q: Db['q'],
    businessId: string,
    invoiceId: string,
    lines: InvoiceLineData[],
  ): Promise<void> {
    if (lines.length === 0) return;
    await q
      .insertInto('app.invoice_lines')
      .values(
        lines.map((l) => ({
          id: newId(),
          business_id: businessId,
          invoice_id: invoiceId,
          product_id: l.productId,
          label: l.label,
          qty: l.qty,
          price_ht: l.priceHt,
          vat: l.vat,
          discount: l.discount,
        })),
      )
      .execute();
  }

  async findDetail(businessId: string, id: string): Promise<InvoiceDetail | null> {
    const r = await this.db.q
      .selectFrom('app.invoices as i')
      .innerJoin('app.customers as c', 'c.id', 'i.customer_id')
      .innerJoin('app_auth.users as u', 'u.id', 'i.issued_by_id')
      .select([
        'i.id',
        'i.number',
        'i.date',
        'i.due_date',
        'i.customer_id',
        'c.name as customer_name',
        'i.issued_by_id',
        'u.name as issued_by_name',
        'i.status',
        'i.ht',
        'i.tva',
        'i.discount',
        'i.total',
        'i.paid',
        'i.notes',
        'i.terms',
        'i.kind',
        'i.issued_at',
        sql<string | null>`to_char(i.issued_at AT TIME ZONE 'Africa/Casablanca', 'YYYY-MM-DD')`.as('issued_day'),
        'i.credit_of_id',
        'i.currency',
        'i.seal_hash',
        'i.credit_reason',
        'i.seller_snapshot',
        'i.buyer_snapshot',
      ])
      .where('i.business_id', '=', businessId)
      .where('i.id', '=', id)
      .executeTakeFirst();
    if (!r) return null;
    const lines = await this.db.q
      .selectFrom('app.invoice_lines')
      .select(['id', 'product_id', 'label', 'qty', 'price_ht', 'vat', 'discount'])
      .where('invoice_id', '=', id)
      .execute();
    return {
      ...this.toRow(r),
      issuedById: r.issued_by_id,
      issuedByName: r.issued_by_name,
      notes: r.notes,
      terms: r.terms,
      currency: r.currency.trim(),
      sealHash: r.seal_hash,
      creditReason: r.credit_reason,
      sellerSnapshot: (r.seller_snapshot as SellerSnapshot | null) ?? null,
      buyerSnapshot: (r.buyer_snapshot as BuyerSnapshot | null) ?? null,
      lines: lines.map((l) => ({
        id: l.id,
        productId: l.product_id,
        label: l.label,
        qty: Number(l.qty),
        priceHt: Number(l.price_ht),
        vat: l.vat,
        discount: Number(l.discount),
      })),
    };
  }

  async list(p: ListParams): Promise<ListResult> {
    const base = this.db.q
      .selectFrom('app.invoices as i')
      .innerJoin('app.customers as c', 'c.id', 'i.customer_id')
      .where('i.business_id', '=', p.businessId)
      .$if(!!p.status, (qb) => qb.where('i.status', '=', p.status!))
      .$if(!!p.customerId, (qb) => qb.where('i.customer_id', '=', p.customerId!))
      .$if(!!p.search, (qb) => {
        const like = `%${escapeLike(p.search!)}%`;
        return qb.where((eb) => eb.or([eb('i.number', 'ilike', like), eb('c.name', 'ilike', like)]));
      });
    const [{ n }, rows] = await Promise.all([
      base.select((eb) => eb.fn.countAll<string>().as('n')).executeTakeFirstOrThrow(),
      base
        .select([
          'i.id',
          'i.number',
          'i.date',
          'i.due_date',
          'i.customer_id',
          'c.name as customer_name',
          'i.status',
          'i.ht',
          'i.tva',
          'i.discount',
          'i.total',
          'i.paid',
          'i.kind',
          'i.issued_at',
          sql<string | null>`to_char(i.issued_at AT TIME ZONE 'Africa/Casablanca', 'YYYY-MM-DD')`.as('issued_day'),
          'i.credit_of_id',
        ])
        .orderBy('i.date', 'desc')
        .limit(p.pageSize)
        .offset((p.page - 1) * p.pageSize)
        .execute(),
    ]);
    return { total: Number(n), page: p.page, pageSize: p.pageSize, items: rows.map((r) => this.toRow(r)) };
  }

  async updateStatus(id: string, status: InvoiceStatus): Promise<void> {
    await this.db.q
      .updateTable('app.invoices')
      .set({ status, updatedAt: new Date() })
      .where('business_id', '=', this.db.businessId)
      .where('id', '=', id)
      .execute();
  }

  async addPayment(id: string, amount: number): Promise<InvoiceDetail> {
    const businessId = this.db.businessId;
    await this.db.q
      .updateTable('app.invoices')
      .set((eb) => ({ paid: eb('paid', '+', String(amount)), updatedAt: new Date() }))
      .where('business_id', '=', businessId)
      .where('id', '=', id)
      .execute();
    return (await this.findDetail(businessId, id))!;
  }

  private toRow(r: {
    id: string;
    number: string;
    date: Date;
    due_date: Date;
    customer_id: string;
    customer_name: string;
    status: string;
    ht: string;
    tva: string;
    discount: string;
    total: string;
    paid: string;
    kind: string;
    issued_at: Date | null;
    issued_day: string | null;
    credit_of_id: string | null;
  }): InvoiceRow {
    return {
      id: r.id,
      number: r.number,
      date: r.date,
      dueDate: r.due_date,
      customerId: r.customer_id,
      customerName: r.customer_name,
      status: r.status as InvoiceStatus,
      ht: Number(r.ht),
      tva: Number(r.tva),
      discount: Number(r.discount),
      total: Number(r.total),
      paid: Number(r.paid),
      kind: r.kind as InvoiceKind,
      issuedAt: r.issued_at,
      issuedDay: r.issued_day,
      creditOfId: r.credit_of_id,
    };
  }

  // ─── sealing ───────────────────────────────────────────────────────────────

  async getSeller(businessId: string): Promise<SellerSnapshot> {
    const b = await this.db.q
      .selectFrom('app.businesses')
      .select(['name', 'ice', 'if_num', 'rc', 'patente', 'cnss', 'address', 'city', 'phone'])
      .where('id', '=', businessId)
      .executeTakeFirstOrThrow();
    return { name: b.name, ice: b.ice, ifNum: b.if_num, rc: b.rc, patente: b.patente, cnss: b.cnss, address: b.address, city: b.city, phone: b.phone, country: 'MA' };
  }

  async getBuyer(businessId: string, customerId: string): Promise<BuyerSnapshot> {
    const c = await this.db.q
      .selectFrom('app.customers')
      .select(['name', 'ice', 'if_num', 'address', 'city', 'country', 'email', 'phone'])
      .where('business_id', '=', businessId)
      .where('id', '=', customerId)
      .executeTakeFirstOrThrow();
    return { name: c.name, ice: c.ice, ifNum: c.if_num, address: c.address, city: c.city, country: c.country.trim(), email: c.email, phone: c.phone };
  }

  async getPrefix(businessId: string, kind: InvoiceKind): Promise<string> {
    const t = await this.db.q
      .selectFrom('app.invoice_templates')
      .select(['invoice_prefix', 'credit_prefix'])
      .where('business_id', '=', businessId)
      .executeTakeFirst();
    return (kind === 'invoice' ? t?.invoice_prefix : t?.credit_prefix) ?? DEFAULT_PREFIX[kind];
  }

  /**
   * Series = kind + calendar year (Casablanca), independent of the prefix. Uses the SEAL time
   * (`issued_at`), not the editable document `date`, so back-/future-dated drafts cannot skew numbering order.
   */
  private async lastIssuedDay(businessId: string, kind: InvoiceKind, year: number, q: Db['q']): Promise<string | null> {
    // issued_at is timestamptz: ONE conversion gives the Casablanca wall clock (the double AT TIME ZONE is only for plain `timestamp` columns).
    const local = sql`(issued_at AT TIME ZONE 'Africa/Casablanca')`;
    const r = await q
      .selectFrom('app.invoices')
      .select(sql<string>`to_char(max(${local}), 'YYYY-MM-DD')`.as('day'))
      .where('business_id', '=', businessId)
      .where('kind', '=', kind)
      .where('issued_at', 'is not', null)
      .where(sql<boolean>`extract(year from ${local}) = ${year}`)
      .executeTakeFirst();
    return r?.day ?? null;
  }

  async sumCredited(businessId: string, originalId: string): Promise<number> {
    const r = await this.db.q
      .selectFrom('app.invoices')
      .select(sql<string>`coalesce(sum(total), 0)`.as('s'))
      .where('business_id', '=', businessId)
      .where('credit_of_id', '=', originalId)
      .where('status', '<>', 'cancelled')
      .executeTakeFirstOrThrow();
    return Number(r.s);
  }

  async creditedLines(businessId: string, originalId: string): Promise<InvoiceLineData[]> {
    return this.creditLinesOf(this.db.q, businessId, originalId, null, false);
  }

  /** Lines of credit notes of `originalId` (not cancelled), optionally excluding one and/or only issued ones. */
  private async creditLinesOf(q: Db['q'], businessId: string, originalId: string, excludeId: string | null, issuedOnly: boolean): Promise<InvoiceLineData[]> {
    const rows = await q
      .selectFrom('app.invoice_lines as l')
      .innerJoin('app.invoices as i', 'i.id', 'l.invoice_id')
      .select(['l.product_id', 'l.label', 'l.qty', 'l.price_ht', 'l.vat', 'l.discount'])
      .where('i.business_id', '=', businessId)
      .where('i.credit_of_id', '=', originalId)
      .where('i.status', '<>', 'cancelled')
      .$if(!!excludeId, (qb) => qb.where('i.id', '<>', excludeId!))
      .$if(issuedOnly, (qb) => qb.where('i.issued_at', 'is not', null))
      .execute();
    return rows.map((l) => ({ productId: l.product_id, label: l.label, qty: Number(l.qty), priceHt: Number(l.price_ht), vat: l.vat, discount: Number(l.discount) }));
  }

  async issue(businessId: string, id: string, d: IssueData): Promise<InvoiceDetail> {
    await this.db.tx(async (q) => {
      const locked = await q
        .selectFrom('app.invoices')
        .select(['status', 'issued_at', 'credit_of_id', 'total', 'customer_id', 'discount', 'due_date', 'notes', 'terms'])
        .where('business_id', '=', businessId)
        .where('id', '=', id)
        .forUpdate()
        .executeTakeFirstOrThrow();
      if (locked.issued_at || locked.status !== 'draft') {
        throw new DomainError('already_issued', 'Invoice is already issued', 422);
      }

      const current = await q
        .selectFrom('app.invoice_lines')
        .select(['product_id', 'label', 'qty', 'price_ht', 'vat', 'discount'])
        .where('invoice_id', '=', id)
        .execute();
      const sameDraft = d.verify({
        customerId: locked.customer_id,
        discount: Number(locked.discount),
        dueDate: locked.due_date,
        notes: locked.notes,
        terms: locked.terms,
        lines: current.map((l) => ({ productId: l.product_id, label: l.label, qty: Number(l.qty), priceHt: Number(l.price_ht), vat: l.vat, discount: Number(l.discount) })),
      });
      if (!sameDraft) throw new DomainError('invoice_changed', 'The invoice changed while being issued; review it and try again', 409);

      let original: { total: string } | undefined;
      if (locked.credit_of_id) {
        // Lock the original so two credit notes cannot both squeeze under its total.
        original = await q
          .selectFrom('app.invoices')
          .select('total')
          .where('business_id', '=', businessId)
          .where('id', '=', locked.credit_of_id)
          .forUpdate()
          .executeTakeFirstOrThrow();
        const other = await q
          .selectFrom('app.invoices')
          .select(sql<string>`coalesce(sum(total), 0)`.as('s'))
          .where('business_id', '=', businessId)
          .where('credit_of_id', '=', locked.credit_of_id)
          .where('id', '<>', id)
          .where('issued_at', 'is not', null)
          .where('status', '<>', 'cancelled')
          .executeTakeFirstOrThrow();
        if (Number(other.s) + d.total > Number(original.total) + 0.005) {
          throw new DomainError('credit_exceeds_invoice', 'Credit notes exceed the invoice total', 422);
        }
        // Per-line quantities, under the same lock: concurrent credit notes cannot both take the same units.
        const originalLines = await q.selectFrom('app.invoice_lines').select(['product_id', 'label', 'qty', 'price_ht', 'vat']).where('invoice_id', '=', locked.credit_of_id).execute();
        const toLine = (l: { product_id: string; label: string; qty: string | number; price_ht: string | number; vat: number }) => ({ productId: l.product_id, label: l.label, qty: Number(l.qty), priceHt: Number(l.price_ht), vat: l.vat });
        const mine = current.map((l) => toLine(l));
        const others = (await this.creditLinesOf(q, businessId, locked.credit_of_id, id, true)).map((l) => ({ productId: l.productId, label: l.label, qty: l.qty, priceHt: l.priceHt, vat: l.vat }));
        const bad = creditLineViolation(originalLines.map(toLine), others, mine);
        if (bad) throw new DomainError('credit_line_not_in_invoice', `Credit line "${bad}" exceeds the invoiced quantity`, 422);
      }

      // Counter row: INSERT seeds from the max suffix of that kind/year (any prefix, so old numbers never collide), UPDATE bumps.
      // Series year + numbering day come from POSTGRES' tz database (the same one the order check and
      // `issued_day` use) — Node's ICU can disagree with it around midnight / Ramadan changes.
      const local = (
        await sql<{ year: number; day: string }>`
          SELECT extract(year FROM (${d.issuedAt}::timestamptz AT TIME ZONE 'Africa/Casablanca'))::int AS year,
                 to_char(${d.issuedAt}::timestamptz AT TIME ZONE 'Africa/Casablanca', 'YYYY-MM-DD') AS day`.execute(q)
      ).rows[0]!;
      const seeded = await sql<{ last_seq: number; last_hash: string | null }>`
        INSERT INTO app.invoice_counters (business_id, year, kind, last_seq)
        VALUES (${businessId}, ${local.year}, ${d.kind}, 1 + coalesce((
          SELECT max(substring(number FROM '([0-9]+)$')::int) FROM app.invoices
          WHERE business_id = ${businessId} AND kind = ${d.kind} AND number ~ ${'-' + local.year + '-[0-9]+$'}), 0))
        ON CONFLICT (business_id, year, kind)
        DO UPDATE SET last_seq = app.invoice_counters.last_seq + 1
        RETURNING last_seq, last_hash`.execute(q);
      const { last_seq, last_hash } = seeded.rows[0]!;
      // Re-check chronology UNDER the counter lock: concurrent issues are serialised here, so a later
      // number can never carry an earlier day than a number already committed.
      const lastDay = await this.lastIssuedDay(businessId, d.kind, local.year, q);
      if (lastDay && local.day < lastDay) {
        throw new DomainError('issue_date_before_last', `Numbering is chronological; last issued on ${lastDay}`, 422);
      }
      const number = formatNumber(d.prefix, local.year, last_seq);
      const seal = d.hashOf(number, last_hash);
      await q
        .updateTable('app.invoice_counters')
        .set({ last_hash: seal })
        .where('business_id', '=', businessId)
        .where('year', '=', local.year)
        .where('kind', '=', d.kind)
        .execute();

      await q
        .updateTable('app.invoices')
        .set({
          number,
          issued_at: d.issuedAt,
          seal_hash: seal,
          prev_hash: last_hash,
          seller_snapshot: JSON.stringify(d.seller),
          buyer_snapshot: JSON.stringify(d.buyer),
          ht: d.ht,
          tva: d.tva,
          total: d.total,
          status: 'sent',
          updatedAt: new Date(),
        })
        .where('business_id', '=', businessId)
        .where('id', '=', id)
        .execute();

      if (original && locked.credit_of_id) {
        const credited = await q
          .selectFrom('app.invoices')
          .select(sql<string>`coalesce(sum(total), 0)`.as('s'))
          .where('business_id', '=', businessId)
          .where('credit_of_id', '=', locked.credit_of_id)
          .where('issued_at', 'is not', null)
          .where('status', '<>', 'cancelled')
          .executeTakeFirstOrThrow();
        if (Number(credited.s) >= Number(original.total) - 0.005) {
          await q
            .updateTable('app.invoices')
            .set({ status: 'cancelled', updatedAt: new Date() })
            .where('business_id', '=', businessId)
            .where('id', '=', locked.credit_of_id)
            .execute();
        }
      }
    });
    return (await this.findDetail(businessId, id))!;
  }
}
