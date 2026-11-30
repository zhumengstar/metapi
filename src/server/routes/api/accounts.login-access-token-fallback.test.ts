import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const loginMock = vi.fn();
const verifyTokenMock = vi.fn();
const getApiTokenMock = vi.fn();
const getApiTokensMock = vi.fn();
const convergeAccountMutationMock = vi.fn();

vi.mock('../../services/platforms/index.js', () => ({
  getAdapter: () => ({
    login: (...args: unknown[]) => loginMock(...args),
    verifyToken: (...args: unknown[]) => verifyTokenMock(...args),
    getApiToken: (...args: unknown[]) => getApiTokenMock(...args),
    getApiTokens: (...args: unknown[]) => getApiTokensMock(...args),
  }),
}));

vi.mock('../../services/accountMutationWorkflow.js', () => ({
  convergeAccountMutation: (...args: unknown[]) => convergeAccountMutationMock(...args),
  rebuildRoutesBestEffort: vi.fn(),
}));

type DbModule = typeof import('../../db/index.js');

describe('accounts login access token fallback', () => {
  let app: FastifyInstance;
  let db: DbModule['db'];
  let schema: DbModule['schema'];
  let dataDir = '';

  beforeAll(async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'metapi-accounts-login-token-fallback-'));
    process.env.DATA_DIR = dataDir;

    await import('../../db/migrate.js');
    const dbModule = await import('../../db/index.js');
    const routesModule = await import('./accounts.js');
    db = dbModule.db;
    schema = dbModule.schema;

    app = Fastify();
    await app.register(routesModule.accountsRoutes);
  });

  beforeEach(async () => {
    loginMock.mockReset();
    verifyTokenMock.mockReset();
    getApiTokenMock.mockReset();
    getApiTokensMock.mockReset();
    convergeAccountMutationMock.mockReset();
    getApiTokenMock.mockResolvedValue(null);
    getApiTokensMock.mockResolvedValue([]);
    convergeAccountMutationMock.mockResolvedValue(undefined);

    await db.delete(schema.proxyLogs).run();
    await db.delete(schema.checkinLogs).run();
    await db.delete(schema.routeChannels).run();
    await db.delete(schema.tokenRoutes).run();
    await db.delete(schema.tokenModelAvailability).run();
    await db.delete(schema.modelAvailability).run();
    await db.delete(schema.accountTokens).run();
    await db.delete(schema.accounts).run();
    await db.delete(schema.sites).run();
  });

  afterAll(async () => {
    await app.close();
    if (dataDir) rmSync(dataDir, { recursive: true, force: true });
    delete process.env.DATA_DIR;
  });

  it('uses a verified access token when password login fails without storing bad credentials', async () => {
    loginMock.mockResolvedValueOnce({ success: false, message: '账号或密码错误' });
    verifyTokenMock.mockResolvedValueOnce({
      tokenType: 'session',
      userInfo: { username: 'token-user' },
    });

    const site = await db.insert(schema.sites).values({
      name: 'Token fallback site',
      url: 'https://token-fallback.example.com',
      platform: 'new-api',
    }).returning().get();
    await db.insert(schema.accounts).values({
      siteId: site.id,
      username: 'token-user',
      accessToken: 'old-token',
      status: 'expired',
    }).run();

    const response = await app.inject({
      method: 'POST',
      url: '/api/accounts/login',
      payload: {
        siteId: site.id,
        username: 'wrong-user',
        password: 'wrong-password',
        accessToken: 'verified-session-token',
      },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      success: true,
      usedAccessTokenFallback: true,
      reusedAccount: true,
    });
    expect(loginMock).toHaveBeenCalledWith(site.url, 'wrong-user', 'wrong-password');
    expect(verifyTokenMock).toHaveBeenCalledWith(site.url, 'verified-session-token', undefined);

    const account = await db.select().from(schema.accounts).get();
    expect(account?.username).toBe('token-user');
    expect(account?.accessToken).toBe('verified-session-token');
    expect(account?.status).toBe('active');
    expect(account?.extraConfig || '').not.toContain('wrong-password');
    expect(convergeAccountMutationMock).toHaveBeenCalledOnce();
  });
});
