/**
 * GET /desktop/v1/healthz — the probe the offline Electron app polls.
 *
 * THIS FILE DELIBERATELY RUNS WITHOUT A DATABASE. Every other test here skips
 * itself when DATABASE_URL is unset; this one must not, because "needs neither
 * Postgres nor Redis" is the property under test, not a convenience. Every
 * install polls this route every 60 seconds, so a handler that quietly grew a
 * DB round-trip would cost ~50 queries a minute to answer a question that does
 * not need the database — and a suite that skipped without a DB could never
 * catch that.
 *
 * It registers the router onto a bare Fastify instance rather than calling
 * `buildApp()`, which cannot load without env: `lib/crypto.ts` validates
 * ENCRYPTION_KEY at import. Building the app here would test the environment,
 * not the route.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { desktopRoutes } from '../routes/desktop.js';

let app: FastifyInstance;

beforeAll(async () => {
  app = Fastify({ logger: false });
  await app.register(desktopRoutes, { prefix: '/desktop/v1' });
  await app.ready();
});

afterAll(async () => {
  if (app) await app.close();
});

describe('GET /desktop/v1/healthz', () => {
  it('answers 200 with no database and no Redis configured', async () => {
    const res = await app.inject({ method: 'GET', url: '/desktop/v1/healthz' });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.success).toBe(true);
    expect(body.data.service).toBe('desktop');
    expect(body.data.v).toBe(1);
  });

  it('uses the same envelope as the rest of the API', async () => {
    // `{success, data}` — the shape app.ts's error handler and every /api/v1
    // route already speak. A second envelope on one surface is how clients end
    // up with two parsers.
    const body = (await app.inject({ method: 'GET', url: '/desktop/v1/healthz' })).json();
    expect(Object.keys(body).sort()).toEqual(['data', 'success']);
  });

  it('reports a parseable server time, for diagnostics only', async () => {
    const body = (await app.inject({ method: 'GET', url: '/desktop/v1/healthz' })).json();
    const t = Date.parse(body.data.time);
    expect(Number.isFinite(t)).toBe(true);
    // Sanity, not precision — this value is unauthenticated and the client is
    // told never to trust it as a clock. See the handler comment.
    expect(Math.abs(t - Date.now())).toBeLessThan(60_000);
  });

  it('never touches Postgres or Redis', async () => {
    // The real assertion. Import the two backends and spy on the calls a
    // handler would have to make; a route that grew a query would trip these
    // even though it still returned a healthy 200.
    const [db, redisMod] = await Promise.all([
      import('../lib/db.js'),
      import('../lib/redis.js'),
    ]);

    const query = vi.spyOn(db.pool, 'query');
    const health = vi.spyOn(db, 'dbHealthCheck');
    const ping = vi.spyOn(redisMod.redis, 'ping');
    const get = vi.spyOn(redisMod.redis, 'get');

    try {
      const res = await app.inject({ method: 'GET', url: '/desktop/v1/healthz' });
      expect(res.statusCode).toBe(200);

      expect(query, 'healthz queried Postgres').not.toHaveBeenCalled();
      expect(health, 'healthz ran a DB health check').not.toHaveBeenCalled();
      expect(ping, 'healthz pinged Redis').not.toHaveBeenCalled();
      expect(get, 'healthz read Redis').not.toHaveBeenCalled();
    } finally {
      query.mockRestore();
      health.mockRestore();
      ping.mockRestore();
      get.mockRestore();
    }
  });

  it('is mounted outside /api/v1, so the two surfaces version separately', async () => {
    const wrong = await app.inject({ method: 'GET', url: '/api/v1/desktop/healthz' });
    expect(wrong.statusCode).toBe(404);
  });
});
