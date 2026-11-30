import { ValidationPipe, VersioningType, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import supertest from 'supertest';

import { runSeed } from '../../prisma/seed'; // also loads .env (JWT secrets) via prisma/db.ts
import { AppModule } from '../../src/app.module';

import { topUpOpeningLots } from './stock-lots';

export const DEMO = {
  owner: 'youssef@elamrani.ma',
  admin: 'fatima@elamrani.ma',
  manager: 'karim@elamrani.ma',
  stockkeeper: 'hassan@elamrani.ma',
  cashier: 'salma@elamrani.ma',
} as const;

export const DEMO_PASSWORD = 'demo1234';

export async function bootTestApp(): Promise<INestApplication> {
  const moduleRef = await Test.createTestingModule({
    imports: [AppModule],
  }).compile();

  const app = moduleRef.createNestApplication({ logger: false });
  app.setGlobalPrefix('api');
  app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
  await app.init();
  // Listen ONCE on 127.0.0.1 for the whole suite. Without this supertest opens (and closes) a fresh ephemeral
  // listener per request: another local listener on the same port answered with its own 404, and concurrent
  // requests closed each other's listener ("socket hang up") — random failures in different tests each run.
  await app.listen(0, '127.0.0.1');
  return app;
}

export async function seedFresh(): Promise<void> {
  await runSeed({ silent: true });
  await topUpOpeningLots(); // seed writes stock_levels directly, without lots
}

export async function login(
  app: INestApplication,
  email: keyof typeof DEMO | string,
): Promise<{ accessToken: string; refreshToken: string; userId: string }> {
  const resolvedEmail = email in DEMO ? DEMO[email as keyof typeof DEMO] : email;
  const res = await supertest(app.getHttpServer())
    .post('/api/v1/auth/login')
    .send({ email: resolvedEmail, password: DEMO_PASSWORD })
    .expect(200);
  return {
    accessToken: res.body.accessToken,
    refreshToken: res.body.refreshToken,
    userId: res.body.user.id,
  };
}

export function api(app: INestApplication): ReturnType<typeof supertest> {
  return supertest(app.getHttpServer());
}

export function bearer(token: string): { Authorization: string } {
  return { Authorization: `Bearer ${token}` };
}
