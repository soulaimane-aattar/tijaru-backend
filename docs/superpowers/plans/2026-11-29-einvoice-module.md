# E-Invoice (Facturation électronique) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Revision 2 (2026-11-29)** — audited against the code; see "Audit changes" at the bottom.

**Goal:** Make Tijaru invoices legally sealable (gapless number, immutable, credit-note cancellation), printable through customisable branded templates, and exportable as EN 16931 e-invoices (UBL 2.1, CII, Factur-X), with a transport port ready for the Moroccan DGI platform.

**Architecture:** Extend the existing `src/modules/invoices` (draft CRUD stays) with an *issue* step that seals the invoice; immutability is enforced in the service **and** by a DB trigger. A new `src/modules/einvoice` module (a) renders the PDF from a per-business template, (b) maps a sealed invoice to e-invoice formats, stores the generated file once, and (c) tracks transport status through an `EInvoiceTransport` port (stub now). Same hexagonal layout as `invoices` (domain/application/infrastructure/dto).

**Tech Stack:** NestJS, Kysely, sqitch (`migrations/`, helpers `make db-new`, `make tap-full`), zod, Jest via `npm test`, pdfkit + `src/common/pdf/arabic-fonts.ts`, `LocalStorageService` (`src/common/storage`). Candidate new dep: `@e-invoice-eu/core` (decided in Task 0).

**Spec:** none (user asked plan-first). Sources of rules:
- macompta (`/Users/soul/WORKSPACE/souldev/macompta`): `research/countries/MA-morocco.md` §10–11, `FR-france.md`, `php/templates/document.html.php` + `get_default_styles()` / `getDefaultMockInvoiceData()` in `php/src/Invoice/Invoice.php` (settings-driven template + mock preview), `youniwemi/digital-invoice` for XML.
- OSS references (project rule: cite proven implementations):
  - Odoo `account.move` — https://github.com/odoo/odoo/blob/17.0/addons/account/models/account_move.py — lift: number assigned on *post* not on draft, posted moves locked, cancellation by reversal (credit note) linked to origin, hash chain (`inalterable_hash`, `account/models/account_move.py` `_compute_hash`-style).
  - Invoice Ninja designs — https://github.com/invoiceninja/invoiceninja (`app/Services/PdfMaker/Designs`) — lift: named preset designs + per-company color/font/logo/signature settings, live preview with mock data.
  - `@e-invoice-eu/core` — https://github.com/gflohr/e-invoice-eu — lift: JSON→UBL/CII/Factur-X generation incl. PDF embedding (v3.4.4, updated 2026-11, WTFPL).
  - KoSIT validator — https://github.com/itplr-kosit/validator (+ EN 16931 config) — conformance check of generated XML.

## Global Constraints

- Work on branch `feat/einvoice` in `backend/` (currently on `main`); web work on a same-named branch in `../web`. Never stage `.claude-flow/` / `.swarm/` files.
- DB changes via sqitch: `make db-new CHANGE=013-einvoice DESC="…"`, files in `migrations/{deploy,revert,verify}/`; pgTAP in `migrations/tests/NNN-*.sql` in the style of `002-order-lines-visibility.sql` (`tests.create_business`, `tests.impersonate`); run `make tap-full`. DB port **5433**.
- All migrations **additive and backward compatible** (prod applies them on boot at `make deploy`; old code must keep working during rollout). No prod deploy, no prod backfill without explicit user go-ahead.
- New tenant tables: `business_id` + `SELECT app.enable_tenant_rls('…'::regclass)` (migration 007 form, with `WITH CHECK`).
- Capabilities: invoice routes use the existing `billing.manage`; template settings use `settings.manage`. No new module id — everything is under the existing `invoices` module (`@RequiresModule('invoices')`); sealing is a legal rule, not an optional feature.
- Money: `round2`. Quantities up to 3 decimals. Dates/year computed in **Africa/Casablanca**, not server TZ.
- Issued = `issued_at IS NOT NULL`. `InvoiceStatus` enum unchanged (web `STATUS_META` keeps working).
- Number format stays compatible with existing data: `FA-YYYY-NNNN` (`padStart(4)`, grows past 9999); credit notes `AV-YYYY-NNNN`.
- Errors: `DomainError(code, message, 422)` / `NotFoundError`, as in `invoices.service.ts`. Every state change writes `DocumentAuditService.log`.
- Definition of done per task: `npm test -- <pattern>` green, `npm run typecheck` clean, `npm run lint` clean (max-warnings 0), then `backend:document-step` skill (`docs/03-progress.md`, decisions from D-025 in `docs/02-decisions.md`), then commit (no `Co-Authored-By`).

## Decisions (flag if wrong)

1. Extend `invoices`; don't rewrite.
2. Number assigned at **issue** (Odoo pattern). Drafts carry placeholder `BROUILLON-<id tail>` (unique index `invoices_business_id_number_key` stays valid). Counter seeded from the max existing number of that year so legacy sequences continue without a gap or duplicate.
3. Header `discount` is post-TVA today; EN 16931 only has pre-TVA allowances → issue rejects `discount > 0` (`einvoice_header_discount_unsupported`). Discounts go on lines.
4. TVA per category: `round2(category net × rate)` (BR-CO-17), stored at issue so PDF == XML == DB.
5. VAT 0 → category `E` (reason "Exonéré"); > 0 → `S`.
6. DGI submission is a **stub**; API unpublished. XAdES signing out of scope for the same reason.
7. Tamper evidence: `seal_hash = sha256(prev_hash ‖ canonical JSON)`, chain per business/kind (cheap: previous hash lives on the counter row already locked).
8. Tijaru logo + URL on every PDF, not configurable.
9. Signature/stamp image stored through `LocalStorageService` like the logo, not in the DB.

## Review Focus

- Concurrent `issue` on two drafts → distinct consecutive numbers (Task 3).
- Tenant with legacy `FA-2026-0007` → first sealed number is `FA-2026-0008` (Task 3).
- Invoice dated 31 Dec 23:30 UTC → numbered in the Casablanca year (Task 3).
- Any path that mutates an issued invoice: `PATCH /:id`, `PATCH /:id/status` (today accepts any status, incl. back to `draft`), `POST /:id/cancel`, direct SQL (Task 4).
- Half-cent rounding with 3-decimal qty → XML totals == stored totals (Task 2).
- Buyer without ICE (consumer/foreign) → issue works, XML has no empty element (Task 7).
- `& < > " '` and Arabic in labels/names/notes → well-formed XML, readable PDF (Tasks 7, 9).
- Credit notes exceeding the original total, incl. two drafts created concurrently (Task 5).
- Uploaded "image" that is not an image; oversize; template JSON with unknown keys (Task 9).

---

### Task 0: Spike — e-invoice library (time-box 2 h, throwaway)

**Files:** scratch dir outside `src/` (not committed); result recorded as D-025.

- [ ] Install `@e-invoice-eu/core` in a scratch folder; generate UBL, CII and Factur-X (from a pdfkit PDF) for one 2-line invoice (20 % + 0 %, buyer without ICE, Arabic label).
- [ ] Validate outputs with the KoSIT validator docker image (EN 16931 scenarios) and Factur-X with veraPDF/Mustang.
- [ ] Check: runs in our Node version, no network at runtime, bundle/install size, how it wants totals (does it recompute or take ours).
- [ ] **Decide:** *Library path* (default if all three validate): Tasks 7 and 10 become one mapper `toEInvoiceJson(inv)` + thin adapters. *Hand-rolled path*: Task 7 hand-writes UBL only; CII/Factur-X deferred until a library fits. Record the decision and validator output in `docs/02-decisions.md` (D-025).

---

### Task 1: Migration 013 — sealing, counters, e-invoice documents, customer fiscal fields

**Files:** `make db-new CHANGE=013-einvoice` → `migrations/deploy|revert|verify/013-einvoice.sql`; `migrations/tests/003-einvoice.sql`; `src/database/types.ts`

**Produces (DB):**
- `app.invoices` +: `issued_at timestamptz`, `seal_hash text`, `prev_hash text`, `currency char(3) NOT NULL DEFAULT 'MAD'`, `kind text NOT NULL DEFAULT 'invoice' CHECK (kind IN ('invoice','credit_note'))`, `credit_of_id text REFERENCES app.invoices(id) ON DELETE RESTRICT`, `credit_reason text`, `seller_snapshot jsonb`, `buyer_snapshot jsonb`; `CHECK ((kind = 'credit_note') = (credit_of_id IS NOT NULL))`; index on `credit_of_id`.
- `app.customers` +: `if_num text`, `address text`, `email text`, `country char(2) NOT NULL DEFAULT 'MA'` (today only `name, ice, city, phone` exist).
- `app.invoice_counters(business_id, year int, kind text, last_seq int NOT NULL, last_hash text, PRIMARY KEY (business_id, year, kind))` + RLS.
- `app.einvoice_documents(id, business_id, invoice_id REFERENCES app.invoices ON DELETE RESTRICT, format text CHECK (format IN ('ubl','cii','facturx')), storage_path text NOT NULL, sha256 text NOT NULL, status text NOT NULL DEFAULT 'generated' CHECK (status IN ('generated','submitted','accepted','rejected','error')), platform_ref text, error text, "createdAt", "updatedAt", UNIQUE (invoice_id, format))` + RLS + `set_updated_at` trigger (007 pattern). Files live in storage, row holds the path + hash.
- Trigger `app.invoices_guard_issued` (BEFORE UPDATE OR DELETE on `app.invoices`): when `OLD.issued_at IS NOT NULL`, raise unless the only changed columns are `status`, `paid`, `"updatedAt"`; block DELETE. Trigger on `app.invoice_lines` (INSERT/UPDATE/DELETE): raise when the parent is issued.

- [ ] **Step 1: pgTAP test** — new columns exist; tenant B cannot read tenant A `einvoice_documents` / `invoice_counters`; `kind='foo'` rejected; credit note without `credit_of_id` rejected; UPDATE of `total` / DELETE on an issued invoice raises; UPDATE of `paid` on issued succeeds; line insert on issued raises; line edit on draft succeeds.
- [ ] **Step 2:** `make tap-full` → FAIL.
- [ ] **Step 3: Write deploy/revert/verify** (012 style, `IF NOT EXISTS`, revert in reverse order).
- [ ] **Step 4:** `make tap-full` → PASS; update `types.ts`; `npm run typecheck` clean; existing suite `npm test` still green (proves backward compatibility).
- [ ] **Step 5: Commit** `feat(db): 013 invoice sealing, counters, einvoice documents`.

---

### Task 2: EN 16931 totals (pure function)

**Files:** `src/modules/einvoice/domain/totals.ts`, `totals.spec.ts`

**Produces:**
```ts
export interface TaxBreakdown { category: 'S' | 'E'; rate: number; taxableAmount: number; taxAmount: number }
export interface En16931Totals { lineNet: number[]; net: number; taxes: TaxBreakdown[]; tax: number; gross: number }
export function computeEn16931Totals(lines: InvoiceLineData[]): En16931Totals
```

- [ ] **Step 1: Failing tests** — two 20 % lines net 0.10 + 0.10 → one breakdown, tax 0.04; 20 % + 0 % → two breakdowns, 0 % is `E` with tax 0; qty 1.5 × 0.33 → `lineNet[0] === 0.5` and `net === sum(lineNet)`; `gross === round2(net + tax)`; qty 1.255 × 9.99 (3-decimal qty) stays 2-decimal everywhere; breakdowns sorted by rate (deterministic output).
- [ ] **Step 2:** `npm test -- totals.spec` → FAIL.
- [ ] **Step 3: Implement** — line net = `computeLineTotals(l).lineHt` (reuse from `invoices.service`); group by `vat`; tax on the group net.
- [ ] **Step 4:** PASS. **Step 5: Commit** `feat(einvoice): EN16931 totals by tax category`.

---

### Task 3: Issue (seal) + numbering

**Files:** Modify `invoices/domain/invoices.repository.ts`, `infrastructure/kysely-invoices.repository.ts`, `application/invoices.service.ts`, `invoices.controller.ts`, `dto/invoices.dto.ts`; Create `invoices/domain/seal.ts` (+ spec), `test/invoices-issue.e2e-spec.ts`

**Consumes:** `computeEn16931Totals`.
**Produces:**
```ts
export interface SellerSnapshot { name: string; ice: string; ifNum: string; rc: string | null; patente: string | null; cnss: string | null; address: string | null; city: string | null; phone: string | null; country: 'MA' }
export interface BuyerSnapshot { name: string; ice: string | null; ifNum: string | null; address: string | null; city: string | null; country: string; email: string | null; phone: string | null }
// seal.ts — pure
export function canonicalJson(v: unknown): string                      // sorted keys, no whitespace
export function sealHash(prevHash: string | null, payload: unknown): string // sha256 hex
export function invoiceYear(date: Date): number                        // Africa/Casablanca
// repository
abstract issue(businessId: string, id: string, data: {
  year: number; kind: 'invoice' | 'credit_note'; issuedAt: Date;
  seller: SellerSnapshot; buyer: BuyerSnapshot; ht: number; tva: number; total: number;
  hashOf: (number: string, prevHash: string | null) => string;
}): Promise<InvoiceDetail>
// service + route
issue(businessId: string, id: string, actor: AuthUser): Promise<InvoiceDetail>   // POST /v1/invoices/:id/issue, cap billing.manage
// InvoiceRow/InvoiceDetail gain: kind, issuedAt: Date | null, sealHash: string | null, creditOfId: string | null
```
`repo.issue` — one `db.tx`: (1) `SELECT … FOR UPDATE` the invoice, re-check `issued_at IS NULL` (double-submit safe); (2) counter upsert `INSERT … ON CONFLICT (business_id, year, kind) DO UPDATE SET last_seq = invoice_counters.last_seq + 1 RETURNING last_seq, last_hash`, where the INSERT branch seeds `last_seq` from `max(existing numeric suffix for prefix FA-<year>-) + 1`; (3) number, hash, write `issued_at`, snapshots, totals, `status='sent'`, then store the new hash in `last_hash`.

Rules: only `draft` → else 422 `already_issued`; `discount > 0` → 422 `einvoice_header_discount_unsupported`; business missing `ice` or `if_num` → 422 `seller_fiscal_ids_missing`; `date` earlier than the last issued invoice of the same series → 422 `issue_date_before_last` (chronological numbering); `create` stops calling `nextNumber` and writes the placeholder (delete `nextNumber`/`findLastNumber` once unused); `create` with `status !== 'draft'` → 422 `must_issue` (only `issue` leaves draft). Audit action `issue`.

- [ ] **Step 1: Failing unit tests** — `canonicalJson` key-order independent; `sealHash` changes when any line amount changes and when `prevHash` changes; `invoiceYear(new Date('2026-12-31T23:30:00Z'))` = 2027; service: first issue → `FA-2026-0001`, second → `0002`; discount → 422; missing ICE → 422; issuing twice → 422 `already_issued`; earlier date than last issued → 422.
- [ ] **Step 2: Failing e2e** — two parallel `POST /issue` on different drafts → distinct consecutive numbers; double `POST /issue` on the same draft → one 200, one 422, counter advanced once; tenant seeded with legacy `FA-<year>-0007` → gets `0008`.
- [ ] **Step 3:** `npm test -- invoices` and `npm run test:e2e -- invoices-issue` → FAIL.
- [ ] **Step 4: Implement.** **Step 5:** PASS + typecheck + lint.
- [ ] **Step 6: Commit** `feat(invoices): issue/seal with gapless numbering and hash chain`.

---

### Task 4: Lock down every mutation path of issued invoices

**Files:** Modify `invoices.service.ts`, `invoices.controller.ts`, `dto/invoices.dto.ts`; Test `invoices.service.spec.ts`, e2e

Gaps found in current code: `PATCH /:id/status` → `setStatus` accepts **any** status with no checks (can send an issued invoice back to `draft`); `POST /:id/cancel` cancels sent invoices without a credit note; `update` lets a draft jump to any status.

**Produces (rules):**
- `update`: 422 `cannot_edit` when `issuedAt` set; `status` removed from `UpdateInvoiceSchema`.
- `setStatus`: only `sent ↔ overdue` on issued invoices; everything else 422 `invalid_transition`. (`paid`/`partial` are set only by `recordPayment`; `cancelled` only by `cancel` or full credit.)
- `cancel`: allowed only on **drafts**; issued → 422 `use_credit_note`.
- `recordPayment`: 422 `not_issued` on drafts; 422 `credit_note_not_payable` on credit notes.

- [ ] **Step 1: Failing tests** — one test per rule above, plus: after issue, every mutating route returns 422 and the row is byte-identical (compare `seal_hash` recomputed from DB).
- [ ] **Step 2–4:** fail → implement → pass. Check `../web/src/api/invoices.ts` callers of `/status` and `/cancel` and list what Task 12 must change.
- [ ] **Step 5: Commit** `fix(invoices): enforce immutability on all mutation routes`.

---

### Task 5: Credit note (avoir)

**Files:** Modify `invoices.service.ts`, controller, repo (+ `sumCredited(originalId): Promise<number>` counting issued **and** draft credit notes); Test service spec + e2e

**Produces:** `createCreditNote(businessId, originalId, input: { lines?: InvoiceLineInput[]; reason: string }, actor): Promise<InvoiceDetail>` — `POST /v1/invoices/:id/credit-note`. Creates a **draft** `kind='credit_note'`, `credit_of_id`, `credit_reason` (required, 1–300 chars), same customer, positive amounts (sign carried by `kind`), default lines = copy of the original. Sealed through `issue` (prefix `AV-`, own counter and hash chain).
Rules: original issued and `kind='invoice'` else 422 `not_creditable`; `sumCredited + this.total ≤ original.total` checked at create **and re-checked inside the issue tx with the original row locked** → 422 `credit_exceeds_invoice`; on issue of a credit note that brings the credited sum to the original total → original `status='cancelled'`; original with `paid > 0` → still creditable, response carries `refundDue = min(paid, credit total)` (no automatic refund booking — out of scope, noted in docs).

- [ ] **Step 1: Failing tests** — full credit → original `cancelled`; 40 % then 70 % → second 422; credit of draft / of credit note → 422; two concurrent 60 % credit-note issues → exactly one succeeds; missing reason → 422.
- [ ] **Step 2–4:** fail → implement → pass. **Step 5: Commit** `feat(invoices): credit notes`.

---

### Task 6: Customer fiscal fields end-to-end

**Files:** `src/modules/customers/**` (dto, repository, service), specs

- [ ] Add `ifNum`, `address`, `email`, `country` (ISO-2, default `MA`) to customer create/update/read DTOs with zod validation (`ice` → `/^\d{15}$/` when country is `MA`, optional; `ifNum` → `/^\d{7,8}$/` optional; `email` → `z.string().email()`), tests for each rule, and that existing clients sending none of the new fields still work.
- [ ] Commit `feat(customers): fiscal fields for e-invoicing`.

---

### Task 7: E-invoice generation (UBL first)

**Files:** Create `src/modules/einvoice/{einvoice.module.ts,einvoice.controller.ts,application/einvoice.service.ts,domain/einvoice-format.ts,domain/einvoice.repository.ts,infrastructure/kysely-einvoice.repository.ts,infrastructure/<format files per Task 0>,dto/einvoice.dto.ts}`, fixtures `test/fixtures/einvoice/*.xml`; Modify `src/app.module.ts`

**Consumes:** `InvoicesService.get`, snapshots, `computeEn16931Totals`, `LocalStorageService`.
**Produces:**
```ts
export type EInvoiceFormatId = 'ubl' | 'cii' | 'facturx';
export interface EInvoiceFormat { id: EInvoiceFormatId; mime: string; ext: 'xml' | 'pdf'; render(inv: InvoiceDetail): Promise<Buffer> }
export function validateRequired(inv: InvoiceDetail): string[]   // BR-02 number, BR-03 date, BR-05 currency, BR-06 seller name, BR-07 buyer name, BR-16 ≥1 line, BR-CO-15 gross = net + tax
EInvoiceService.generate(businessId: string, invoiceId: string, format: EInvoiceFormatId): Promise<{ buffer: Buffer; sha256: string; mime: string; filename: string }>
// GET /v1/invoices/:id/einvoice?format=ubl   (cap billing.manage) → attachment "<number>.<ext>"
```
Rules: 422 `invoice_not_issued` on drafts; 422 `einvoice_invalid` + codes from `validateRequired`; **idempotent** — first call stores the file via storage + row in `einvoice_documents`; later calls return the stored bytes (never re-render; concurrent first calls resolved by the `UNIQUE (invoice_id, format)` constraint → loser reads the winner's row); on read, recompute sha256 and 500 `einvoice_corrupted` on mismatch. Generation is **lazy** (on first download), not inside the issue transaction, so a rendering bug can never block sealing.
Mapping (both paths): `urn:cen.eu:en16931:2017`; type code 380 / 381; parties from **snapshots** only; seller ICE as legal registration id, IF as tax id; buyer ids omitted when null; tax subtotals from `computeEn16931Totals`; payment means 30 + due date; credit note references the original number + date and carries `credit_reason` as note.

- [ ] **Step 1: Failing tests** — golden UBL file (2 lines, 20 %/0 %); null buyer ICE → no buyer id element; label `A & B <"x"> é 'ع'` round-trips through an XML parse (the library path brings `xmlbuilder2`; hand-rolled path asserts no raw `&`/`<` in text nodes); `validateRequired` → `['BR-07']` for empty buyer name; second `generate` after renaming the customer returns identical bytes; draft → 422; other tenant's invoice id → 404.
- [ ] **Step 2–4:** fail → implement per Task 0 decision → pass.
- [ ] **Step 5: Conformance gate** — run the KoSIT validator on the golden files; attach the report summary to `docs/03-progress.md`. A failing report blocks the commit.
- [ ] **Step 6: Commit** `feat(einvoice): UBL generation, storage, download`.

---

### Task 8: Transport port + stub + status machine

**Files:** `domain/einvoice-transport.ts`, `infrastructure/stub.transport.ts`; modify service/controller; spec

**Produces:**
```ts
export abstract class EInvoiceTransport {
  abstract submit(doc: { buffer: Buffer; sha256: string; number: string; format: EInvoiceFormatId }): Promise<{ platformRef: string; status: 'submitted' | 'accepted' | 'rejected'; error?: string }>;
}
EInvoiceService.submit(businessId, invoiceId, format): Promise<EInvoiceDocumentDto>   // POST /v1/invoices/:id/einvoice/submit
EInvoiceService.status(businessId, invoiceId): Promise<EInvoiceDocumentDto[]>         // GET  /v1/invoices/:id/einvoice/status
```
Allowed from `generated | error | rejected`; `accepted` terminal → 422 `already_accepted`; transport exceptions → `status='error'`, message stored (truncated to 500 chars), never thrown to the client as 500. Provider chosen by config `EINVOICE_TRANSPORT` (zod-validated in `src/config`, only value today: `stub`). Stub returns `accepted` + `STUB-<uuid>` and the UI labels it "simulation" (Task 12) so nobody believes it reached the DGI. `ponytail:` no queue/retry worker; manual retry through the same route; add a worker when the real API exists.

- [ ] **Step 1: Failing tests** — status transitions; throw → `error` then retry OK; accepted twice → 422; audit entry written on submit.
- [ ] **Step 2–4:** fail → implement → pass. **Step 5: Commit** `feat(einvoice): transport port + stub`.

---

### Task 9: Invoice PDF + customisable templates + branding

**Files:**
- `make db-new CHANGE=014-invoice-templates`; `migrations/tests/004-invoice-templates.sql`
- Create `src/modules/einvoice/templates/{template.schema.ts,presets.ts,template.service.ts,template.controller.ts,invoice-pdf.service.ts,mock-invoice.ts}` + specs; `src/common/pdf/assets/tijaru-logo.png` (**real file from the user — do not invent**)
- Modify `src/config` (`TIJARU_URL`, value from the user), `einvoice.module.ts`
- Reuse, don't duplicate: `LocalStorageService.save/read/remove/sniffExtension`; business logo via `BusinessSettingsService.readLogo`; `delivery-note-pdf.service.ts` as the pdfkit/Arabic pattern (extract shared header/table helpers into `src/common/pdf/` only if the second use really duplicates them).

**Produces:**
- DB `app.invoice_templates(business_id PRIMARY KEY REFERENCES app.businesses ON DELETE CASCADE, preset text NOT NULL DEFAULT 'classic', colors jsonb NOT NULL DEFAULT '{}', font text NOT NULL DEFAULT 'helvetica', language text NOT NULL DEFAULT 'fr', footer_text text, bank_name text, rib text, show jsonb NOT NULL DEFAULT '{}', signature_path text, "updatedAt")` + RLS. No row = defaults.
- Zod `InvoiceTemplateSchema` (`.strict()`): `preset: 'classic' | 'modern' | 'minimal'`; `colors: Partial<{ primary, headText, tableHead, tableHeadText, zebra, text, accent }>` each `/^#[0-9a-fA-F]{6}$/`; `font: 'helvetica' | 'times'` (Arabic glyphs always fall back to the bundled Arabic font); `language: 'fr' | 'en' | 'ar'` (`ar` → RTL); `footerText ≤ 300`; `bankName ≤ 80`; `rib` → 24 digits; `show: Partial<{ ice, ifNum, rc, patente, cnss, bank, signature, notes, terms, dueDate }>` booleans (defaults true, `signature` false until one is uploaded).
- ```ts
  export type ResolvedTemplate = { preset; colors: Required<Colors>; font; language; footerText: string | null; bankName: string | null; rib: string | null; show: Required<Show>; hasSignature: boolean }
  TemplateService.get(businessId): Promise<ResolvedTemplate>                       // preset defaults ⊕ saved
  TemplateService.update(businessId, input: InvoiceTemplateInput): Promise<ResolvedTemplate>
  TemplateService.uploadSignature(businessId, buf: Buffer): Promise<void>          // sniffExtension, png/jpg, ≤ 1 MB; replaces + removes previous file
  TemplateService.removeSignature(businessId): Promise<void>
  InvoicePdfService.render(inv: InvoiceDetail, tpl: ResolvedTemplate, assets: { logo: Buffer | null; signature: Buffer | null }): Promise<Buffer>
  ```
- Routes: `GET/PUT /v1/invoice-template`, `POST/DELETE /v1/invoice-template/signature` (`FileInterceptor`, 1 MB limit — same shape as `admin/logo`), `POST /v1/invoice-template/preview` (body = unsaved `InvoiceTemplateInput`, returns PDF of the **mock invoice**; POST so colours don't end up in URLs/logs) — all `settings.manage`. `GET /v1/invoices/:id/pdf` — `billing.manage`.
- Layout: header = business logo (fit 55 × 25 mm) + name/address; seller legal ids per `show`; buyer block (ICE only when present); lines table (`tableHead` colours, zebra rows, repeating header on page breaks); totals with one line per TVA rate; amount in words (French) — **only if** an existing helper is found in the repo, else skipped and noted; payment info (bank/RIB) per `show`; signature bottom-right; footer on **every page**: `footerText`, legal ids, page x/y, then the fixed line "Tijaru logo · TIJARU_URL".
- Data source: issued → snapshots + stored totals (PDF never drifts from the sealed data); draft → live data + diagonal "BROUILLON" watermark and no number shown. Credit note title "Facture d'avoir" + reference to the original number.
- Readability guard: if contrast between `tableHead` and `tableHeadText` (or `primary`/`headText`) is below 3:1, the renderer swaps the text colour to black/white automatically (user cannot produce an unreadable legal document).

- [ ] **Step 1: Failing schema/service tests** — `red`, `#12345`, `url(x)` rejected; unknown key (`hideBranding`) rejected; saved colour overrides only its key; signature upload rejects a text file renamed `.png` and a 1.5 MB image; replacing a signature removes the old file; tenant B cannot read tenant A's template.
- [ ] **Step 2: Failing PDF tests** (same technique as `delivery-note-pdf.service.spec.ts`: inspect the uncompressed stream) — starts with `%PDF-`; contains number, seller ICE and `TIJARU_URL`; `show.ice=false` → ICE absent, `TIJARU_URL` still present; draft contains `BROUILLON`; no logo + no signature renders; Arabic labels render; 60 lines → more than one page and the Tijaru line appears once per page; low-contrast colours get corrected.
- [ ] **Step 3:** `npm test -- einvoice/templates` → FAIL. **Step 4:** migration 014 + pgTAP, `make tap-full`, `types.ts`.
- [ ] **Step 5: Implement.** **Step 6:** PASS + typecheck + lint.
- [ ] **Step 7: Visual gate** — render 3 presets × (fr, ar) × (with/without logo+signature) to `/tmp`, open and check by eye; print one on A4. Record in progress doc. (Thermal tickets stay on the POS path, untouched.)
- [ ] **Step 8: Commit** `feat(einvoice): invoice PDF templates and branding`.

---

### Task 10: CII + Factur-X (EU/FR) — only on the library path of Task 0, and only if FR/EU is in scope

**Files:** `infrastructure/{cii,facturx}.format.ts` + specs, fixtures

**Consumes:** `InvoicePdfService.render` (Task 9), Task 7 mapper. Factur-X = the Task 9 PDF + embedded CII, profile EN 16931; `GET …/einvoice?format=facturx` → `application/pdf`.

- [ ] **Step 1: Failing tests** — CII golden file; Factur-X starts `%PDF-` and carries an attachment `factur-x.xml` byte-equal to the stored CII of the same invoice.
- [ ] **Step 2–4:** fail → implement → pass.
- [ ] **Step 5: Conformance gate** — KoSIT (CII) + veraPDF/Mustang (PDF/A-3: embedded fonts, ICC output intent). If PDF/A-3 fails, do **not** ship `facturx`; keep `cii` only and log the decision.
- [ ] **Step 6: Commit** `feat(einvoice): CII and Factur-X`.

---

### Task 11: Legacy backfill

**Files:** `scripts/einvoice-backfill.ts` (+ unit spec for the pure planning function)

- [ ] Existing rows with status `sent/partial/paid/overdue` are numbered but unsealed. Script (dry-run by default, `--apply` to write, one transaction per business): sets `issued_at = date`, best-effort snapshots from current customer/business (flag `"backfilled": true` inside the snapshot), computes the hash chain in number order, seeds `invoice_counters` to the max sequence per year. Never renumbers, never changes totals (header-discount invoices are sealed as they are; they simply fail `validateRequired` for XML export with a clear code). Legacy `cancelled` rows stay unsealed.
- [ ] Must run **before** the Task 1 trigger sees them as issued → no conflict: trigger only fires when `OLD.issued_at IS NOT NULL`, backfill writes rows where it is NULL. Add a spec proving a second `--apply` is a no-op.
- [ ] Run on dev DB (5433) after `make db-backup`; report counts. Prod run only on explicit user go-ahead, after `make prod-backup`.
- [ ] Commit `chore(einvoice): backfill legacy invoices`.

---

### Task 12: Web UI (`../web`, own branch + commits)

**Files:** `src/api/invoices.ts`, `src/pages/invoices/{InvoicesPage,InvoiceFormPage,status.ts}.tsx`, new `src/pages/invoices/InvoiceTemplatePage.tsx`, customer form, locale files (via `translator` agent, en/fr/ar)

- [ ] API client: `issue`, `creditNote`, `einvoice` download/submit/status, `pdf`, template CRUD + signature + preview; remove status from the update payload; cancel only for drafts.
- [ ] Invoice form/list: draft shows **Émettre** (confirm dialog stating it is irreversible, lists blocking errors from the 422 codes with a link to fix: missing ICE/IF → business settings, header discount → move to lines); issued shows lock state, **Avoir**, **PDF**, **UBL** (and CII/Factur-X when enabled), e-invoice status chip + **Soumettre** labelled "simulation" while the transport is the stub. Draft number displayed as "Brouillon", never the placeholder string.
- [ ] Template page (Settings → Facturation): 3 preset cards, 7 `<input type="color">`, font/language selects, logo (existing `/admin/logo`), signature upload/remove, bank name + RIB, `show` checkboxes, footer text, debounced live preview (`POST /invoice-template/preview` → blob URL in an iframe), read-only note "Le logo et le lien Tijaru figurent sur chaque facture". Business legal ids (ICE, IF, RC, Patente, CNSS): link to the existing business settings form; add any of those inputs missing there.
- [ ] Customer form: IF, address, email, country.
- [ ] Vitest: issued invoice hides edit controls; **Avoir** only when issued; 422 codes map to translated messages; template form rejects a non-hex colour before submit.
- [ ] Accessibility: buttons have labels, dialogs trap focus, colour pickers have text labels, RTL layout correct in `ar`.
- [ ] **Verify in the browser at :8080** (project rule): issue → download PDF + UBL → create avoir → change template colours → preview updates. Then commit.
- [ ] Mobile: no invoice screens exist (`mobile/src` only lists the module) → nothing to do; note in progress doc.

---

### Task 13: Docs + rollout

- [ ] `backend:document-step` after each task (not batched at the end): `docs/03-progress.md`; decisions D-025… in `docs/02-decisions.md` (library choice, number-at-issue, header-discount rejection, hash chain, DGI stub, fixed Tijaru branding).
- [ ] Add `docs/05-einvoice.md`: state diagram (draft → issued → paid/overdue/cancelled-by-avoir), error-code table, how to run the validators, backfill runbook, what is **not** covered (real DGI submission, XAdES, automatic refunds, multi-currency).
- [ ] Rollout order (each step reversible until the backfill): deploy backend with migrations 013/014 → deploy web → dev/staging backfill → user sign-off → prod backup → prod backfill.

## Audit changes (rev 1 → rev 2)

Bugs/gaps in rev 1 found by reading the code:
1. `PATCH /invoices/:id/status` and `POST /:id/cancel` bypassed immutability → new Task 4 + DB trigger (defence in depth).
2. Wrong capability names (`invoices.manage`) → real ones are `billing.manage` / `settings.manage`.
3. New counter would restart at 1 and collide with legacy `FA-YYYY-000N` on the unique index → seeded from existing max; kept the 4-digit format instead of switching to 6.
4. No DB "module registry" exists and a separate `einvoice` module adds nothing → dropped; stays under `invoices`.
5. Customers have no address/IF/email/country, and nothing exposed them → Task 6 + web form.
6. Template `show` flags referenced bank/IBAN/SWIFT data that doesn't exist → `bank_name` + `rib` added to the template, IBAN/SWIFT dropped.
7. Signature stored as `bytea` → uses existing `LocalStorageService` (as the logo does); same for generated XML/PDF files.
8. Generating XML inside the issue call coupled sealing to rendering → lazy generation.
9. Credit-note over-credit check was racy → re-checked under row lock; payments on drafts/credit notes blocked.
10. Missing: year in business timezone, chronological-date rule, double-submit safety, hash chain, contrast guard, preview via POST, conformance gates that block commits.
11. Missing OSS references (project rule) and a library spike — hand-rolling three XML syntaxes was the expensive path; `@e-invoice-eu/core` may replace Tasks 7/10 internals.
12. Process: feature branch, per-task definition of done (test + typecheck + lint + docs), additive-migration/rollout order, real paths for web files, mobile confirmed out of scope.

## Open questions for the user

1. Reject header discount at issue (Decision 3) — OK?
2. Scope: Morocco first (Tasks 0–9, 11–13) or FR/EU too (Task 10)?
3. Credit-note prefix `AV-` — OK?
4. Tijaru logo file + public URL for the PDF footer.
