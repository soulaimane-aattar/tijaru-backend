import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inflateSync } from 'node:zlib';

import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { ValidationPipe, VersioningType, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Pool } from 'pg';

import { AppModule } from '../src/app.module';

import { closeTestDb, testDb } from './helpers/db';
import { createTenant } from './helpers/tenant';
import { api, bearer, DEMO_PASSWORD, login, seedFresh } from './helpers/test-app';

const expense = (over: Record<string, unknown> = {}) => ({
  date: '2026-12-01',
  amount: 120,
  category: 'other',
  merchantName: 'Shell',
  paymentMethod: 'cash',
  ...over,
});

/** Odoo hr_expense-style approval flow, end to end: real roles, real RLS, real Postgres. */
describe('Expense approval (e2e)', () => {
  let app: INestApplication;
  let owner: string;
  let employee: string;
  let employee2: string;
  let approver: string;
  const users: Record<string, string> = {};

  const invite = async (name: string, role: string, level: 'employee' | 'approver') => {
    const email = `${name}@approval.test`;
    const res = await api(app)
      .post('/api/v1/users')
      .set(bearer(owner))
      .send({ name, email, password: DEMO_PASSWORD, role, warehouseIds: [], moduleLevels: { expenses: level } })
      .expect(201);
    users[name] = res.body.id;
    return (await login(app, email)).accessToken;
  };
  const create = async (token: string, over: Record<string, unknown> = {}) =>
    (await api(app).post('/api/v1/expenses').set(bearer(token)).send(expense(over)).expect(201)).body as { id: string; status: string };
  const get = async (token: string, id: string) => (await api(app).get(`/api/v1/expenses/${id}`).set(bearer(token)).expect(200)).body;

  beforeAll(async () => {
    process.env.UPLOADS_DIR = mkdtempSync(join(tmpdir(), 'tijaru-e2e-uploads-'));
    await seedFresh();
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication({ logger: false });
    app.setGlobalPrefix('api');
    app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    await app.init();
    await app.listen(0, '127.0.0.1');
    owner = (await login(app, 'owner')).accessToken;
    // A cashier/manager have no expense access by default: the per-service level is what gives it.
    employee = await invite('emma', 'cashier', 'employee');
    employee2 = await invite('ethan', 'cashier', 'employee');
    approver = await invite('amal', 'manager', 'approver');
  });

  afterAll(async () => {
    await closeTestDb();
    await app.close();
  });

  describe('per-service level at invitation', () => {
    it('GET /users/:id exposes the derived level', async () => {
      const u = (await api(app).get(`/api/v1/users/${users.emma}`).set(bearer(owner)).expect(200)).body;
      expect(u.moduleLevels).toEqual({ expenses: 'employee' });
      const a = (await api(app).get(`/api/v1/users/${users.amal}`).set(bearer(owner)).expect(200)).body;
      expect(a.moduleLevels).toEqual({ expenses: 'approver' });
    });

    it('the level is stored as capability overrides (no second permission model)', async () => {
      const rows = await testDb.selectFrom('app_auth.user_overrides').select(['capId', 'granted']).where('userId', '=', users.amal!).execute();
      expect(Object.fromEntries(rows.map((r) => [r.capId, r.granted]))).toMatchObject({ 'expenses.approve': true, 'expenses.viewAll': true });
    });

    it('an owner cannot be given a level', async () => {
      await api(app)
        .post('/api/v1/users')
        .set(bearer(owner))
        .send({ name: 'x', email: 'x@approval.test', password: DEMO_PASSWORD, role: 'owner', moduleLevels: { expenses: 'employee' } })
        .expect(422);
    });
  });

  describe('workflow', () => {
    it('employee expense is submitted; the owner sees who created it; other employees cannot see it', async () => {
      const e = await create(employee);
      expect(e.status).toBe('submitted');
      const asOwner = await get(owner, e.id);
      expect(asOwner.createdBy.name).toBe('emma');
      await api(app).get(`/api/v1/expenses/${e.id}`).set(bearer(employee2)).expect(404);
      await api(app).get(`/api/v1/expenses/${e.id}/history`).set(bearer(employee2)).expect(404);
      const mine = (await api(app).get('/api/v1/expenses').set(bearer(employee)).expect(200)).body as { id: string; createdById: string }[];
      expect(mine.length).toBeGreaterThan(0);
      expect(mine.every((r) => r.createdById === users.emma)).toBe(true);
      const all = (await api(app).get('/api/v1/expenses').set(bearer(owner)).expect(200)).body as { id: string }[];
      expect(all.some((r) => r.id === e.id)).toBe(true);
    });

    it('an employee cannot approve (403); an approver approves and is recorded as the decider', async () => {
      const e = await create(employee);
      await api(app).post(`/api/v1/expenses/${e.id}/approve`).set(bearer(employee)).expect(403);
      const done = (await api(app).post(`/api/v1/expenses/${e.id}/approve`).set(bearer(approver)).expect(200)).body;
      expect(done.status).toBe('approved');
      expect(done.decidedBy.name).toBe('amal');
      const hist = (await api(app).get(`/api/v1/expenses/${e.id}/history`).set(bearer(owner)).expect(200)).body as { action: string; actor: { name: string } }[];
      expect(hist.map((h) => `${h.action}:${h.actor.name}`)).toEqual(['created:emma', 'submitted:emma', 'approved:amal']);
    });

    it('a non-owner approver cannot approve or refuse their own expense; the owner does', async () => {
      const e = await create(approver);
      expect(e.status).toBe('submitted');
      await api(app).post(`/api/v1/expenses/${e.id}/approve`).set(bearer(approver)).expect(403);
      await api(app).post(`/api/v1/expenses/${e.id}/refuse`).set(bearer(approver)).send({ reason: 'trop cher' }).expect(403);
      expect((await api(app).post(`/api/v1/expenses/${e.id}/approve`).set(bearer(owner)).expect(200)).body.status).toBe('approved');
    });

    it('the owner’s own expense is auto-approved and the history says so', async () => {
      const e = await create(owner);
      expect(e.status).toBe('approved');
      const hist = (await api(app).get(`/api/v1/expenses/${e.id}/history`).set(bearer(owner)).expect(200)).body as { action: string }[];
      expect(hist.map((h) => h.action)).toEqual(['created', 'auto_approved']);
    });

    it('refuse needs a reason; the employee sees it, recalls, fixes the draft and resubmits', async () => {
      const e = await create(employee, { amount: 50 });
      await api(app).post(`/api/v1/expenses/${e.id}/refuse`).set(bearer(owner)).send({}).expect(400);
      await api(app).post(`/api/v1/expenses/${e.id}/refuse`).set(bearer(owner)).send({ reason: 'ab' }).expect(400);
      const refused = (await api(app).post(`/api/v1/expenses/${e.id}/refuse`).set(bearer(owner)).send({ reason: 'Justificatif illisible' }).expect(200)).body;
      expect(refused).toMatchObject({ status: 'refused', refuseReason: 'Justificatif illisible' });
      expect((await get(employee, e.id)).refuseReason).toBe('Justificatif illisible');

      await api(app).patch(`/api/v1/expenses/${e.id}`).set(bearer(employee)).send({ amount: 55 }).expect(409); // locked until reset
      await api(app).post(`/api/v1/expenses/${e.id}/reset`).set(bearer(employee)).expect(200);
      const fixed = (await api(app).patch(`/api/v1/expenses/${e.id}`).set(bearer(employee)).send({ amount: 55 }).expect(200)).body;
      expect(fixed).toMatchObject({ status: 'draft', refuseReason: null });
      expect((await api(app).post(`/api/v1/expenses/${e.id}/submit`).set(bearer(employee)).expect(200)).body.status).toBe('submitted');

      const hist = (await api(app).get(`/api/v1/expenses/${e.id}/history`).set(bearer(owner)).expect(200)).body as { action: string; detail: Record<string, unknown> }[];
      expect(hist.map((h) => h.action)).toEqual(['created', 'submitted', 'refused', 'reset', 'updated', 'submitted']);
      expect((hist.find((h) => h.action === 'updated')!.detail.changes as { amount: { to: number } }).amount.to).toBe(55);
      expect(hist.find((h) => h.action === 'refused')!.detail.reason).toBe('Justificatif illisible');
    });

    it('approved expenses are locked: no edit, no delete; only an approver can reopen (not an employee)', async () => {
      const e = await create(employee);
      await api(app).post(`/api/v1/expenses/${e.id}/approve`).set(bearer(owner)).expect(200);
      await api(app).patch(`/api/v1/expenses/${e.id}`).set(bearer(owner)).send({ amount: 1 }).expect(409);
      await api(app).delete(`/api/v1/expenses/${e.id}`).set(bearer(employee)).expect(409);
      await api(app).post(`/api/v1/expenses/${e.id}/reset`).set(bearer(employee)).expect(403);
      await api(app).post(`/api/v1/expenses/${e.id}/reset`).set(bearer(approver)).expect(200);
    });

    it('an approver cannot rewrite or delete someone else’s draft; the creator and the owner can', async () => {
      const e = await create(employee, { draft: true });
      expect(e.status).toBe('draft');
      await api(app).patch(`/api/v1/expenses/${e.id}`).set(bearer(approver)).send({ note: 'x' }).expect(403);
      await api(app).delete(`/api/v1/expenses/${e.id}`).set(bearer(approver)).expect(403);
      await api(app).patch(`/api/v1/expenses/${e.id}`).set(bearer(owner)).send({ note: 'ok' }).expect(200);
      await api(app).delete(`/api/v1/expenses/${e.id}`).set(bearer(employee)).expect(204);
    });

    it('two approvers deciding at once: exactly one wins, the other gets 409', async () => {
      const e = await create(employee);
      const [a, b] = await Promise.all([
        api(app).post(`/api/v1/expenses/${e.id}/approve`).set(bearer(owner)),
        api(app).post(`/api/v1/expenses/${e.id}/refuse`).set(bearer(approver)).send({ reason: 'non conforme' }),
      ]);
      expect([a.status, b.status].sort()).toEqual([200, 409]);
      const events = await testDb.selectFrom('app.expense_events').select('action').where('expense_id', '=', e.id).execute();
      expect(events.filter((x) => x.action === 'approved' || x.action === 'refused')).toHaveLength(1);
    });
  });

  describe('totals, reports and the audit journal', () => {
    it('summary counts approved spend only and reports what is pending', async () => {
      const before = (await api(app).get('/api/v1/expenses/summary').set(bearer(owner)).expect(200)).body;
      const e = await create(employee, { amount: 1000 });
      const during = (await api(app).get('/api/v1/expenses/summary').set(bearer(owner)).expect(200)).body;
      expect(during.total).toBe(before.total);
      expect(during.pending.count).toBe(before.pending.count + 1);
      expect(during.pending.total).toBe(before.pending.total + 1000);
      await api(app).post(`/api/v1/expenses/${e.id}/approve`).set(bearer(owner)).expect(200);
      const after = (await api(app).get('/api/v1/expenses/summary').set(bearer(owner)).expect(200)).body;
      expect(after.total).toBe(before.total + 1000);
      expect(after.pending.count).toBe(before.pending.count);
    });

    it('an employee’s summary is scoped to their own expenses', async () => {
      const mine = (await api(app).get('/api/v1/expenses/summary').set(bearer(employee2)).expect(200)).body;
      expect(mine.total + mine.pending.total).toBe(0); // ethan never created anything
    });

    it('the company-wide report needs expenses.viewAll (employees get 403, the owner a PDF)', async () => {
      await api(app).get('/api/v1/expenses/report?month=2026-12').set(bearer(employee)).expect(403);
      await api(app).get('/api/v1/expenses/report?month=2026-12').set(bearer(owner)).expect(200);
    });

    it('every action also lands in the global activity journal with its actor', async () => {
      const rows = await testDb.selectFrom('app.activities').select(['action', 'userId']).where('action', 'like', 'expense.%').execute();
      expect(rows.some((r) => r.action === 'expense.approved' && r.userId === users.amal)).toBe(true);
      expect(rows.some((r) => r.action === 'expense.created' && r.userId === users.emma)).toBe(true);
    });

    it('history is append-only at the database level (even for a compromised app role)', async () => {
      // Always connect AS the restricted app role (tijaru_app), whatever the env: CI only sets DATABASE_URL, where the
      // app itself would run as the owner. Its dev password is fixed by migration 001.
      const url = new URL((process.env.DATABASE_URL_APP ?? process.env.DATABASE_URL ?? '').replace(/\?schema=.*$/, ''));
      if (!process.env.DATABASE_URL_APP) {
        url.username = 'tijaru_app';
        url.password = 'tijaru_app';
      }
      const pool = new Pool({ connectionString: url.toString() });
      try {
        await expect(pool.query("UPDATE app.expense_events SET action = 'approved'")).rejects.toThrow(/permission denied/);
        await expect(pool.query('DELETE FROM app.expense_events')).rejects.toThrow(/permission denied/);
      } finally {
        await pool.end();
      }
    });
  });

  describe('clearing a level', () => {
    it('"default" removes the overrides, so the role defaults apply again', async () => {
      await api(app).patch(`/api/v1/users/${users.emma}`).set(bearer(owner)).send({ moduleLevels: { expenses: 'default' } }).expect(200);
      const u = (await api(app).get(`/api/v1/users/${users.emma}`).set(bearer(owner)).expect(200)).body;
      expect(u.moduleLevels.expenses).toBeNull(); // a cashier has no expense access by role
    });
  });

  describe('promoting a levelled user to owner', () => {
    it('drops the leftover level overrides, so the new owner can see and approve everything', async () => {
      const token = await invite('olivia', 'cashier', 'employee');
      const pending = await create(employee); // someone else's submitted expense
      await api(app).post(`/api/v1/expenses/${pending.id}/approve`).set(bearer(token)).expect(403); // employee level: no approve

      await api(app).patch(`/api/v1/users/${users.olivia}`).set(bearer(owner)).send({ role: 'owner' }).expect(200);
      const left = await testDb.selectFrom('app_auth.user_overrides').select('capId').where('userId', '=', users.olivia!).execute();
      expect(left).toHaveLength(0);

      const asOwner = (await login(app, 'olivia@approval.test')).accessToken;
      expect((await api(app).post(`/api/v1/expenses/${pending.id}/approve`).set(bearer(asOwner)).expect(200)).body.status).toBe('approved');
      const all = (await api(app).get('/api/v1/expenses').set(bearer(asOwner)).expect(200)).body as { createdById: string }[];
      expect(all.some((r) => r.createdById === users.emma)).toBe(true); // sees everyone's, not only her own
    });

    it('a role default is not reported as a level', async () => {
      const u = (await api(app).get('/api/v1/users').set(bearer(owner)).expect(200)).body as { id: string; email: string }[];
      const karim = u.find((x) => x.email === 'karim@elamrani.ma')!; // seeded manager, never assigned a level
      const d = (await api(app).get(`/api/v1/users/${karim.id}`).set(bearer(owner)).expect(200)).body;
      expect(d.moduleLevels.expenses).toBeNull();
    });
  });

  describe('deleting a business that has expense history (platform admin hard-deletes with one statement)', () => {
    it('cascades through expenses, events and users without a foreign-key error', async () => {
      const bizId = await createTenant({ name: 'A Supprimer', ice: '888888888888888', moduleId: 'expenses', email: 'bye@approval.test' });
      const ownerRow = await testDb.selectFrom('app_auth.users').select('id').where('business_id', '=', bizId).executeTakeFirstOrThrow();
      const expId = `exp-${Date.now()}`;
      await testDb
        .insertInto('app.expenses')
        .values({ id: expId, business_id: bizId, date: new Date(), amount: '10', created_by_id: ownerRow.id, status: 'approved', decided_by_id: ownerRow.id, decided_at: new Date(), updated_at: new Date() })
        .execute();
      await testDb
        .insertInto('app.expense_events')
        .values([
          { id: `ev1-${Date.now()}`, business_id: bizId, expense_id: expId, actor_id: ownerRow.id, action: 'created' },
          { id: `ev2-${Date.now()}`, business_id: bizId, expense_id: expId, actor_id: ownerRow.id, action: 'auto_approved' },
        ])
        .execute();

      await expect(testDb.deleteFrom('app.businesses').where('id', '=', bizId).execute()).resolves.toBeDefined();

      const left = async (t: 'app.expenses' | 'app.expense_events' | 'app_auth.users') =>
        Number((await testDb.selectFrom(t).select((eb) => eb.fn.countAll<string>().as('n')).where('business_id', '=', bizId).executeTakeFirstOrThrow()).n);
      expect([await left('app.expenses'), await left('app.expense_events'), await left('app_auth.users')]).toEqual([0, 0, 0]);
    });
  });

  describe('status filter and approved-only report', () => {
    const MONTH_DATE = '2026-11-15';
    const ids: Record<'approved' | 'submitted' | 'refused' | 'draft', string> = { approved: '', submitted: '', refused: '', draft: '' };

    const pdfText = (buf: Buffer): string => {
      const raw = buf.toString('latin1');
      const inflated = [...raw.matchAll(/stream\r?\n([\s\S]*?)\r?\nendstream/g)].map((m) => {
        try {
          return inflateSync(Buffer.from(m[1] ?? '', 'latin1')).toString('latin1');
        } catch {
          return '';
        }
      });
      return [raw, ...inflated]
        .join('\n')
        .match(/<([0-9a-fA-F]+)>/g)!
        .map((h) => Buffer.from(h.slice(1, -1), 'hex').toString('latin1'))
        .join('');
    };

    beforeAll(async () => {
      const mk = (token: string, merchantName: string, extra: Record<string, unknown> = {}) => create(token, { date: MONTH_DATE, merchantName, ...extra });
      ids.approved = (await mk(employee, 'Zeta Approuvee')).id;
      await api(app).post(`/api/v1/expenses/${ids.approved}/approve`).set(bearer(owner)).expect(200);
      ids.submitted = (await mk(employee, 'Zeta EnAttente')).id;
      ids.refused = (await mk(employee, 'Zeta Refusee')).id;
      await api(app).post(`/api/v1/expenses/${ids.refused}/refuse`).set(bearer(owner)).send({ reason: 'non conforme' }).expect(200);
      ids.draft = (await mk(employee, 'Zeta Brouillon', { draft: true })).id;
    });

    const list = async (token: string, status?: string) =>
      ((await api(app).get(`/api/v1/expenses${status ? `?status=${status}` : ''}`).set(bearer(token)).expect(200)).body as { id: string; status: string }[]).filter((r) =>
        Object.values(ids).includes(r.id),
      );

    it('status=approved returns only approved expenses', async () => {
      const rows = await list(owner, 'approved');
      expect(rows.map((r) => r.id)).toEqual([ids.approved]);
    });

    it('a comma list gives "not approved": draft + submitted + refused, never approved', async () => {
      const rows = await list(owner, 'draft,submitted,refused');
      expect(rows.map((r) => r.status).sort()).toEqual(['draft', 'refused', 'submitted']);
      expect(rows.map((r) => r.id)).not.toContain(ids.approved);
    });

    it('no filter returns all four; an unknown status is a 400', async () => {
      expect(await list(owner)).toHaveLength(4);
      await api(app).get('/api/v1/expenses?status=paid').set(bearer(owner)).expect(400);
    });

    it('the filter never widens what an employee may see', async () => {
      const mine = await list(employee, 'draft,submitted,refused');
      expect(mine).toHaveLength(3);
      expect(await list(employee2, 'approved')).toHaveLength(0); // ethan owns none of them
    });

    it('the monthly report lists approved expenses only (not submitted, refused or draft)', async () => {
      const res = await api(app)
        .get('/api/v1/expenses/report?month=2026-11')
        .set(bearer(owner))
        .buffer(true)
        .parse((r, cb) => {
          const chunks: Buffer[] = [];
          r.on('data', (c: Buffer) => chunks.push(c));
          r.on('end', () => cb(null, Buffer.concat(chunks)));
        })
        .expect(200);
      const text = pdfText(res.body as Buffer);
      expect(text).toContain('Zeta Approuvee');
      expect(text).not.toContain('Zeta EnAttente');
      expect(text).not.toContain('Zeta Refusee');
      expect(text).not.toContain('Zeta Brouillon');
    });
  });
});

