/**
 * Seal legacy invoices (numbered + non-draft but never issued through the new flow) so they can be
 * exported as e-invoices. Dry-run by default; `--apply` writes. One transaction per business.
 *
 *   DATABASE_URL=postgresql://stock:stock@localhost:5433/stock npx ts-node scripts/einvoice-backfill.ts [--apply]
 *
 * - never renumbers, never changes amounts (header-discount invoices are sealed as they are; they
 *   simply fail e-invoice validation on export with a clear message)
 * - snapshots come from CURRENT business/customer data and are flagged `backfilled: true`
 * - hash chain follows number order per (business, year); the counter is seeded to the max sequence
 * - `issued_at` = min(date, now): `date` is user-editable, and a future/odd date would otherwise freeze
 *   numbering (every later issue fails the chronological check). Such rows are listed as warnings.
 * - REFUSES a (business, year) that already has a hash-chain head (`invoice_counters.last_hash`): invoices
 *   were already issued through the new flow, and sealing older ones now would fork the chain. Run the
 *   backfill BEFORE the new issue flow is used (exit code 2 lists what was refused).
 * - re-running is a no-op (only rows with issued_at IS NULL are touched)
 * Take a backup first (`make db-backup` / `make prod-backup`). Never run against prod without sign-off.
 */
import { Pool, types } from 'pg';

import { sealHash, sortedLines } from '../src/modules/invoices/domain/seal';

// `timestamp without time zone` columns hold UTC (same handling as KyselyModule): never parse them in the machine's zone.
types.setTypeParser(1114, (v) => new Date(`${v.replace(' ', 'T')}Z`));

const apply = process.argv.includes('--apply');
const url = process.env.DATABASE_URL?.replace(/\?schema=.*$/, '');
if (!url) throw new Error('DATABASE_URL is required');

type Row = {
  id: string; number: string; date: Date; currency: string; customer_id: string; ht: string; tva: string; total: string; discount: string; status: string;
};

async function main(): Promise<void> {
  const pool = new Pool({ connectionString: url });
  const businesses = await pool.query<{ id: string; name: string; ice: string | null; if_num: string | null; rc: string | null; patente: string | null; cnss: string | null; address: string | null; city: string | null; phone: string | null }>(
    'SELECT id, name, ice, if_num, rc, patente, cnss, address, city, phone FROM app.businesses',
  );
  let sealed = 0;
  let skipped = 0;
  const warnings: string[] = [];
  const refused: string[] = [];
  for (const b of businesses.rows) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('app.current_business_id', $1, true)", [b.id]);
      const { rows } = await client.query<Row>(
        `SELECT id, number, date, currency, customer_id, ht, tva, total, discount, status FROM app.invoices
          WHERE business_id = $1 AND issued_at IS NULL AND kind = 'invoice' AND status IN ('sent','partial','paid','overdue')
            AND number ~ '^FA-[0-9]{4}-[0-9]+$' ORDER BY number`,
        [b.id],
      );
      const seller = { name: b.name, ice: b.ice, ifNum: b.if_num, rc: b.rc, patente: b.patente, cnss: b.cnss, address: b.address, city: b.city, phone: b.phone, country: 'MA', backfilled: true };
      const heads = new Map<number, { seq: number; hash: string | null }>();
      const { rows: existing } = await client.query<{ year: number }>(
        "SELECT year FROM app.invoice_counters WHERE business_id = $1 AND kind = 'invoice' AND last_hash IS NOT NULL",
        [b.id],
      );
      const chained = new Set(existing.map((e) => e.year));
      for (const r of rows) {
        const year = Number(r.number.slice(3, 7));
        const seq = Number(r.number.slice(8));
        if (chained.has(year)) {
          const msg = `${b.name} (${b.id}) ${year}`;
          if (!refused.includes(msg)) refused.push(msg);
          continue;
        }
        const { rows: [c] } = await client.query('SELECT name, ice, if_num, address, city, country, email, phone FROM app.customers WHERE id = $1', [r.customer_id]);
        if (!c) { skipped++; continue; }
        const buyer = { name: c.name, ice: c.ice, ifNum: c.if_num, address: c.address, city: c.city, country: String(c.country).trim(), email: c.email, phone: c.phone, backfilled: true };
        const { rows: lines } = await client.query('SELECT product_id, label, qty, price_ht, vat, discount FROM app.invoice_lines WHERE invoice_id = $1 ORDER BY id', [r.id]);
        const head = heads.get(year) ?? { seq: 0, hash: null };
        const issuedAt = r.date.getTime() > Date.now() ? new Date() : r.date;
        if (issuedAt !== r.date) warnings.push(`${r.number}: date ${r.date.toISOString().slice(0, 10)} is in the future, sealed at now`);
        // Series year = Casablanca calendar year, computed by Postgres (the numbering authority, D-061).
        const { rows: [yr] } = await client.query<{ y: number }>("SELECT extract(year FROM ($1::timestamptz AT TIME ZONE 'Africa/Casablanca'))::int AS y", [issuedAt]);
        if (yr && yr.y !== year) warnings.push(`${r.number}: Casablanca year of its date is ${yr.y}, the number says ${year}`);
        const seal = sealHash(head.hash, {
          number: r.number, kind: 'invoice', issuedAt, creditOfId: null, currency: r.currency.trim(), seller, buyer,
          lines: sortedLines(lines.map((l) => ({ productId: l.product_id, label: l.label, qty: Number(l.qty), priceHt: Number(l.price_ht), vat: l.vat, discount: Number(l.discount) }))),
          ht: Number(r.ht), tva: Number(r.tva), total: Number(r.total),
        });
        await client.query(
          `UPDATE app.invoices SET issued_at = $6, seal_hash = $2, prev_hash = $3, seller_snapshot = $4, buyer_snapshot = $5 WHERE id = $1`,
          [r.id, seal, head.hash, JSON.stringify(seller), JSON.stringify(buyer), issuedAt],
        );
        heads.set(year, { seq: Math.max(head.seq, seq), hash: seal });
        sealed++;
      }
      for (const [year, h] of heads) {
        await client.query(
          `INSERT INTO app.invoice_counters (business_id, year, kind, last_seq, last_hash) VALUES ($1, $2, 'invoice', $3, $4)
           ON CONFLICT (business_id, year, kind) DO UPDATE SET last_seq = GREATEST(app.invoice_counters.last_seq, EXCLUDED.last_seq), last_hash = EXCLUDED.last_hash`,
          [b.id, year, h.seq, h.hash],
        );
      }
      await client.query(apply ? 'COMMIT' : 'ROLLBACK');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  }
  for (const w of warnings) console.warn(`WARN ${w}`);
  for (const f of refused) console.error(`REFUSED ${f}: already has issued invoices in the new flow (hash chain exists); backfill would fork it`);
  console.log(`${apply ? 'APPLIED' : 'DRY-RUN'}: sealed ${sealed} invoice(s), skipped ${skipped} (missing customer), ${warnings.length} warning(s).`);
  await pool.end();
  if (refused.length > 0) process.exit(2);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
