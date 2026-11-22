import * as bcrypt from 'bcrypt';

import { ConflictError, ForbiddenError, UnauthorizedError } from '../../../common/errors';
import type { AuthRepository, AuthUserView } from '../domain/auth.repository';

import { AuthService } from './auth.service';

const mockRepo = (): jest.Mocked<AuthRepository> =>
  ({
    findUserByEmail: jest.fn(),
    findPlatformAdminByEmail: jest.fn(),
    findProfile: jest.fn(),
    emailInUseForBusiness: jest.fn(),
    recordLogin: jest.fn(),
    findSessionByTokenHash: jest.fn(),
    createSession: jest.fn(),
    revokeSession: jest.fn(),
    revokeSessionByTokenHash: jest.fn(),
    revokeAllSessions: jest.fn(),
    bumpTokenVersion: jest.fn(),
    createBusinessWithOwner: jest.fn(),
    findBusinessById: jest.fn(),
    findBusinessModules: jest.fn(),
  }) as never;

const mockJwt = () => ({ signAsync: jest.fn().mockResolvedValue('tok') }) as never;
const mockPerms = () => ({ effectiveCapsForRole: jest.fn().mockResolvedValue([]) }) as never;
const mockEnv = {
  JWT_ACCESS_SECRET: 'a'.repeat(32),
  JWT_REFRESH_SECRET: 'b'.repeat(32),
  JWT_ACCESS_TTL: '15m',
  JWT_REFRESH_TTL: '7d',
  BCRYPT_COST: 10,
} as never;

const makeUser = (overrides: Partial<AuthUserView> = {}): AuthUserView => ({
  id: 'u1',
  businessId: 'b1',
  name: 'Test',
  email: 'test@example.com',
  role: 'owner',
  active: true,
  passwordHash: '',
  tokenVersion: 0,
  overrides: [],
  businessStatus: 'active',
  ...overrides,
});

const meta = { ip: '127.0.0.1', userAgent: 'test', device: 'test' };

describe('AuthService', () => {
  describe('login gate — business status', () => {
    it('throws ForbiddenError when business is pending', async () => {
      const repo = mockRepo();
      const user = makeUser({ businessStatus: 'pending' });
      user.passwordHash = await bcrypt.hash('pass1234', 4);
      repo.findUserByEmail.mockResolvedValue(user);
      const svc = new AuthService(repo, mockJwt(), mockPerms(), mockEnv);
      await expect(svc.login('test@example.com', 'pass1234', meta)).rejects.toBeInstanceOf(
        ForbiddenError,
      );
    });

    it('throws ForbiddenError when business is rejected', async () => {
      const repo = mockRepo();
      const user = makeUser({ businessStatus: 'rejected' });
      user.passwordHash = await bcrypt.hash('pass1234', 4);
      repo.findUserByEmail.mockResolvedValue(user);
      const svc = new AuthService(repo, mockJwt(), mockPerms(), mockEnv);
      await expect(svc.login('test@example.com', 'pass1234', meta)).rejects.toBeInstanceOf(
        ForbiddenError,
      );
    });

    it.each([
      ['pending', 'account_pending'],
      ['rejected', 'account_rejected'],
      ['suspended', 'account_suspended'],
    ])('business %s → problem code %s (clients match on code, not title)', async (status, code) => {
      const repo = mockRepo();
      const user = makeUser({ businessStatus: status });
      user.passwordHash = await bcrypt.hash('pass1234', 4);
      repo.findUserByEmail.mockResolvedValue(user);
      const svc = new AuthService(repo, mockJwt(), mockPerms(), mockEnv);
      const err = await svc.login('test@example.com', 'pass1234', meta).catch((e: unknown) => e);
      expect((err as ForbiddenError).getResponse()).toMatchObject({ code, status: 403 });
    });

    it('allows login when business is active', async () => {
      const repo = mockRepo();
      const user = makeUser({ businessStatus: 'active' });
      user.passwordHash = await bcrypt.hash('pass1234', 4);
      repo.findUserByEmail.mockResolvedValue(user);
      repo.createSession.mockResolvedValue(undefined);
      repo.recordLogin.mockResolvedValue(undefined);
      const svc = new AuthService(repo, mockJwt(), mockPerms(), mockEnv);
      const result = await svc.login('test@example.com', 'pass1234', meta);
      expect(result.tokens.accessToken).toBe('tok');
    });
  });

  describe('loginPlatformAdmin', () => {
    it('returns the admin identity (no token — that needs the second factor) when credentials match', async () => {
      const repo = mockRepo();
      const passwordHash = await bcrypt.hash('adminpass1', 4);
      repo.findPlatformAdminByEmail.mockResolvedValue({
        id: 'pa1',
        email: 'admin@tijaru.com',
        name: 'Super Admin',
        passwordHash,
        tokenVersion: 0,
      });
      const svc = new AuthService(repo, mockJwt(), mockPerms(), mockEnv);
      const result = await svc.loginPlatformAdmin('admin@tijaru.com', 'adminpass1');
      expect(result).toEqual({ id: 'pa1', email: 'admin@tijaru.com' });
    });

    it('returns null when no platform admin matches the email', async () => {
      const repo = mockRepo();
      repo.findPlatformAdminByEmail.mockResolvedValue(null);
      const svc = new AuthService(repo, mockJwt(), mockPerms(), mockEnv);
      const result = await svc.loginPlatformAdmin('unknown@tijaru.com', 'whatever');
      expect(result).toBeNull();
    });

    it('returns null (not throw) when the password is wrong, so caller can fall through', async () => {
      const repo = mockRepo();
      const passwordHash = await bcrypt.hash('adminpass1', 4);
      repo.findPlatformAdminByEmail.mockResolvedValue({
        id: 'pa1',
        email: 'admin@tijaru.com',
        name: 'Super Admin',
        passwordHash,
        tokenVersion: 0,
      });
      const svc = new AuthService(repo, mockJwt(), mockPerms(), mockEnv);
      const result = await svc.loginPlatformAdmin('admin@tijaru.com', 'wrong-password');
      expect(result).toBeNull();
    });
  });

  describe('unified login fallthrough (business user)', () => {
    it('unknown email in both platform-admin and user tables rejects with 401', async () => {
      const repo = mockRepo();
      repo.findPlatformAdminByEmail.mockResolvedValue(null);
      repo.findUserByEmail.mockResolvedValue(null);
      const svc = new AuthService(repo, mockJwt(), mockPerms(), mockEnv);
      await expect(svc.loginPlatformAdmin('nobody@test.com', 'x')).resolves.toBeNull();
      await expect(svc.login('nobody@test.com', 'x', meta)).rejects.toBeInstanceOf(
        UnauthorizedError,
      );
    });

    it('falls through to user login when platform-admin password is wrong', async () => {
      const repo = mockRepo();
      const paHash = await bcrypt.hash('adminpass1', 4);
      repo.findPlatformAdminByEmail.mockResolvedValue({
        id: 'pa1',
        email: 'shared@test.com',
        name: 'Admin',
        passwordHash: paHash,
        tokenVersion: 0,
      });
      const user = makeUser({ email: 'shared@test.com' });
      user.passwordHash = await bcrypt.hash('userpass1', 4);
      repo.findUserByEmail.mockResolvedValue(user);
      repo.createSession.mockResolvedValue(undefined);
      repo.recordLogin.mockResolvedValue(undefined);
      const svc = new AuthService(repo, mockJwt(), mockPerms(), mockEnv);

      const paResult = await svc.loginPlatformAdmin('shared@test.com', 'wrong-password');
      expect(paResult).toBeNull();

      const userResult = await svc.login('shared@test.com', 'userpass1', meta);
      expect(userResult.tokens.accessToken).toBe('tok');
    });
  });

  describe('register', () => {
    it('throws ConflictError when email already in use for same business name', async () => {
      const repo = mockRepo();
      repo.emailInUseForBusiness.mockResolvedValue(true);
      const svc = new AuthService(repo, mockJwt(), mockPerms(), mockEnv);
      await expect(
        svc.register({
          businessName: 'Test Biz',
          ownerName: 'Owner',
          email: 'taken@example.com',
          password: 'pass1234',
        }),
      ).rejects.toBeInstanceOf(ConflictError);
    });

    it('throws ConflictError when email belongs to a platform admin', async () => {
      const repo = mockRepo();
      repo.emailInUseForBusiness.mockResolvedValue(false);
      repo.findPlatformAdminByEmail.mockResolvedValue({
        id: 'pa1',
        email: 'admin@tijaru.com',
        name: 'Super Admin',
        passwordHash: 'hash',
        tokenVersion: 0,
      });
      const svc = new AuthService(repo, mockJwt(), mockPerms(), mockEnv);
      await expect(
        svc.register({
          businessName: 'Test Biz',
          ownerName: 'Owner',
          email: 'admin@tijaru.com',
          password: 'pass1234',
        }),
      ).rejects.toBeInstanceOf(ConflictError);
      expect(repo.createBusinessWithOwner).not.toHaveBeenCalled();
    });

    it('creates business with pending status and owner user', async () => {
      const repo = mockRepo();
      repo.emailInUseForBusiness.mockResolvedValue(false);
      repo.createBusinessWithOwner = jest.fn().mockResolvedValue({ businessId: 'b1', userId: 'u1' });
      const svc = new AuthService(repo, mockJwt(), mockPerms(), mockEnv);
      const result = await svc.register({
        businessName: 'New Biz',
        ownerName: 'Owner',
        email: 'new@example.com',
        password: 'pass1234',
      });
      expect(result).toEqual({ status: 'pending' });
      expect(repo.createBusinessWithOwner).toHaveBeenCalledWith(
        expect.objectContaining({
          businessName: 'New Biz',
          status: 'pending',
          ownerName: 'Owner',
          email: 'new@example.com',
        }),
      );
    });
  });

  describe('full signup → approve → login flow', () => {
    it('register creates pending business, login blocked, approve unblocks', async () => {
      const repo = mockRepo();
      repo.emailInUseForBusiness.mockResolvedValue(false);
      repo.createBusinessWithOwner = jest.fn().mockResolvedValue({ businessId: 'b1', userId: 'u1' });
      const svc = new AuthService(repo, mockJwt(), mockPerms(), mockEnv);

      // 1. Register
      const registerResult = await svc.register({
        businessName: 'Test Biz',
        ownerName: 'Owner',
        email: 'owner@test.com',
        password: 'pass1234',
      });
      expect(registerResult.status).toBe('pending');

      // 2. Login should fail (pending)
      const pendingUser = makeUser({ email: 'owner@test.com', businessStatus: 'pending' });
      pendingUser.passwordHash = await bcrypt.hash('pass1234', 4);
      repo.findUserByEmail.mockResolvedValue(pendingUser);
      await expect(svc.login('owner@test.com', 'pass1234', meta)).rejects.toBeInstanceOf(
        ForbiddenError,
      );

      // 3. After approve (business.status → active), login succeeds
      const activeUser = makeUser({ email: 'owner@test.com', businessStatus: 'active' });
      activeUser.passwordHash = pendingUser.passwordHash;
      repo.findUserByEmail.mockResolvedValue(activeUser);
      repo.createSession.mockResolvedValue(undefined);
      repo.recordLogin.mockResolvedValue(undefined);
      const loginResult = await svc.login('owner@test.com', 'pass1234', meta);
      expect(loginResult.tokens.accessToken).toBeTruthy();
    });
  });

  describe('me', () => {
    const profile = {
      id: 'u1',
      name: 'Test',
      email: 'test@example.com',
      phone: null,
      role: 'owner',
      active: true,
      lastLogin: null,
      warehouses: [],
      warehouseIds: [],
    };

    it('returns null when profile is not found', async () => {
      const repo = mockRepo();
      repo.findProfile.mockResolvedValue(null);
      const svc = new AuthService(repo, mockJwt(), mockPerms(), mockEnv);
      const result = await svc.me('missing', 'owner', {}, 'b1');
      expect(result).toBeNull();
    });

    it('includes active modules and subscription info for a business user', async () => {
      const repo = mockRepo();
      repo.findProfile.mockResolvedValue(profile);
      repo.findBusinessById.mockResolvedValue({
        plan: 'pro',
        subscriptionEnd: new Date('2026-12-31'),
        enabledVatRates: [0, 20],
        multiWarehouse: false,
        bonsAffectStock: false,
        bonsAllowDate: true,
        defaultVatRate: 0,
      });
      repo.findBusinessModules.mockResolvedValue([
        { moduleId: 'pos', active: true },
        { moduleId: 'reports', active: false },
      ]);
      const svc = new AuthService(repo, mockJwt(), mockPerms(), mockEnv);
      const result = await svc.me('u1', 'owner', {}, 'b1');
      expect(result).toMatchObject({
        modules: ['pos'],
        subscription: { plan: 'pro', end: new Date('2026-12-31') },
        enabledVatRates: [0, 20],
        multiWarehouse: false,
        bonsAffectStock: false,
        bonsAllowDate: true,
        defaultVatRate: 0,
      });
    });

    it('returns empty modules and null subscription when business is not found', async () => {
      const repo = mockRepo();
      repo.findProfile.mockResolvedValue(profile);
      repo.findBusinessById.mockResolvedValue(null);
      repo.findBusinessModules.mockResolvedValue([]);
      const svc = new AuthService(repo, mockJwt(), mockPerms(), mockEnv);
      const result = await svc.me('u1', 'owner', {}, 'b1');
      expect(result).toMatchObject({
        modules: [],
        subscription: null,
        enabledVatRates: [0, 7, 10, 14, 20],
      });
    });

    it('returns empty modules and null subscription for super admin (no businessId)', async () => {
      const repo = mockRepo();
      repo.findProfile.mockResolvedValue(profile);
      const svc = new AuthService(repo, mockJwt(), mockPerms(), mockEnv);
      const result = await svc.me('u1', 'owner', {}, '');
      expect(result).toMatchObject({ modules: [], subscription: null });
      expect(repo.findBusinessById).not.toHaveBeenCalled();
      expect(repo.findBusinessModules).not.toHaveBeenCalled();
    });
  });
});
