/**
 * POST /desktop/v1/devices/register
 *
 * Two halves, and the split is deliberate:
 *
 *   1. SCHEMA CONTRACT — static, always runs, needs nothing. Reads migration 015 and asserts it
 *      declares what the route's SQL depends on. The route uses two `ON CONFLICT` targets, and a
 *      missing unique constraint behind either one is a runtime error Postgres only raises when a
 *      real customer registers. A typecheck cannot see it and a mocked test would sail past it.
 *
 *   2. BEHAVIOUR — needs a local Postgres, and skips without one, like every other integration
 *      file here. CI is the real gate.
 *
 * The repo's own lesson applies and is worth restating: "a test that exercises the renderer does
 * not exercise the query that feeds it". Mocking the pool here would prove the branching and
 * nothing about the SQL, which is where the interesting failures live.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';

const HERE = dirname(fileURLToPath(import.meta.url));
const MIGRATION = readFileSync(
  join(HERE, '../../../..', 'packages/db/migrations/015_desktop_control_plane.sql'),
  'utf8',
);

// ════════════════════════════════════════════════════════════════════════════
// 1. Schema contract — no database required
// ════════════════════════════════════════════════════════════════════════════
describe('migration 015 — schema contract the route depends on', () => {
  it('desktop_licenses declares every column the route writes or reads', () => {
    for (const col of [
      'key_fingerprint', 'key_version', 'key_expiry_part', 'serial',
      'expires_at', 'status', 'verification', 'max_devices', 'hostel_id',
    ]) {
      expect(MIGRATION, `desktop_licenses.${col} missing`).toMatch(new RegExp(`\\b${col}\\b`));
    }
  });

  it('desktop_devices declares every column the route writes', () => {
    for (const col of [
      'license_id', 'machine_id', 'secret_hash', 'status', 'app_version', 'os', 'last_seen_at',
    ]) {
      expect(MIGRATION, `desktop_devices.${col} missing`).toMatch(new RegExp(`\\b${col}\\b`));
    }
  });

  it('has the UNIQUE constraint behind ON CONFLICT (key_fingerprint)', () => {
    // Without it the licence upsert raises "no unique or exclusion constraint matching the ON
    // CONFLICT specification" — at registration time, in production, for a real customer.
    expect(MIGRATION).toMatch(/key_fingerprint\s+TEXT\s+NOT NULL\s+UNIQUE/i);
  });

  it('has the UNIQUE constraint behind ON CONFLICT (license_id, machine_id)', () => {
    expect(MIGRATION).toMatch(/UNIQUE\s*\(\s*license_id\s*,\s*machine_id\s*\)/i);
  });

  it('both tables have ENABLE and FORCE row level security', () => {
    // scripts/verify-rls-ci.sql fails the build for any table in public without both. A new
    // table missing them is a tenant-isolation regression, so this catches it before CI does.
    for (const t of ['desktop_licenses', 'desktop_devices']) {
      expect(MIGRATION).toMatch(new RegExp(`ALTER TABLE ${t} ENABLE ROW LEVEL SECURITY`, 'i'));
      expect(MIGRATION).toMatch(new RegExp(`ALTER TABLE ${t} FORCE\\s+ROW LEVEL SECURITY`, 'i'));
    }
  });

  it('the policies are control-plane scoped, with NO hostel_id arm', () => {
    // The critical isolation property. These are not tenant tables: possessing an app.hostel_id
    // must not grant access to them. If someone later "fixes" these policies to look like the
    // tenant ones in migration 010, every warden could read the device list.
    const policies = MIGRATION.match(/CREATE POLICY[\s\S]*?;/g) ?? [];
    expect(policies.length).toBe(2);
    for (const p of policies) {
      expect(p).toMatch(/app\.system_context/);
      expect(p).toMatch(/current_user = 'postgres'/);
      expect(p, 'a control-plane policy must not scope on hostel_id').not.toMatch(/hostel_id/);
    }
  });

  it('max_devices allows NULL — the v3 shared-key case depends on it', () => {
    // A v3 key legitimately belongs to many hostels. NOT NULL here would force a cap and lock
    // out every customer but the first to register.
    expect(MIGRATION).toMatch(/max_devices\s+INTEGER\s+CHECK\s*\(\s*max_devices IS NULL/i);
  });
});

// ════════════════════════════════════════════════════════════════════════════
// 2. Behaviour — needs a local Postgres + Redis
// ════════════════════════════════════════════════════════════════════════════
const HAS_DB = !!process.env.DATABASE_URL;

const KEY_SECRET = 'desktop-key-test-secret-v1';
// Minted by HOSTIX-APP's builder with KEY_SECRET — see desktop-key.test.ts.
const V4_KEY = 'HOSTEL-0FYR-RS3M-8A26-5BD5';
const V4_KEY_2 = 'HOSTEL-0G2A-0A1B-379C-6284';
const V3_KEY = 'HOSTEL-0IRJ-FC43-2F0D';

const MACHINE_A = 'a'.repeat(64);
const MACHINE_B = 'b'.repeat(64);

let app: FastifyInstance;
let pool: pg.Pool;

beforeAll(async () => {
  if (!HAS_DB) return;
  process.env.DESKTOP_LEGACY_KEY_SECRET = KEY_SECRET;
  // Lazy import — route modules validate secrets at load (see auth.test.ts).
  const [{ buildApp }, db] = await Promise.all([import('../app.js'), import('../lib/db.js')]);
  pool = db.pool;
  app = await buildApp();
  await app.ready();
  await pool.query('DELETE FROM public.desktop_devices');
  await pool.query('DELETE FROM public.desktop_licenses');
});

afterAll(async () => {
  if (app) await app.close();
});

function register(body: Record<string, unknown>) {
  return app.inject({ method: 'POST', url: '/desktop/v1/devices/register', payload: body });
}

describe.skipIf(!HAS_DB)('POST /desktop/v1/devices/register', () => {
  it('admits a key it has never seen, and flags it unverified (D-8)', async () => {
    const res = await register({ licenseKey: V4_KEY, machineId: MACHINE_A, appVersion: '4.0.1', os: 'win32' });
    expect(res.statusCode).toBe(201);
    const { data } = res.json();
    expect(data.verification).toBe('unverified');
    expect(data.licenseStatus).toBe('active');
    expect(data.maxDevices).toBe(1);
    expect(typeof data.deviceSecret).toBe('string');
    expect(data.deviceSecret.length).toBeGreaterThanOrEqual(43);
  });

  it('never stores the licence key or the device secret in plaintext', async () => {
    const res = await register({ licenseKey: V4_KEY, machineId: MACHINE_A });
    const { data } = res.json();

    const lic = await pool.query('SELECT * FROM public.desktop_licenses WHERE id = $1', [data.licenseId]);
    expect(JSON.stringify(lic.rows[0])).not.toContain('5BD5');   // the key's checksum group
    expect(lic.rows[0].key_fingerprint).toMatch(/^[0-9a-f]{64}$/);

    const dev = await pool.query('SELECT * FROM public.desktop_devices WHERE id = $1', [data.deviceId]);
    expect(dev.rows[0].secret_hash).not.toBe(data.deviceSecret);
    expect(JSON.stringify(dev.rows[0])).not.toContain(data.deviceSecret);
  });

  it('re-registering the same machine rotates the secret without duplicating the device', async () => {
    // A reinstall or a wiped profile is the common case and must not need a support ticket.
    const first = await register({ licenseKey: V4_KEY, machineId: MACHINE_A });
    const second = await register({ licenseKey: V4_KEY, machineId: MACHINE_A });
    expect(second.statusCode).toBe(201);
    expect(second.json().data.deviceId).toBe(first.json().data.deviceId);
    expect(second.json().data.deviceSecret).not.toBe(first.json().data.deviceSecret);

    const { rows } = await pool.query(
      'SELECT COUNT(*)::int AS n FROM public.desktop_devices WHERE license_id = $1',
      [first.json().data.licenseId],
    );
    expect(rows[0].n).toBe(1);
  });

  it('refuses a SECOND machine on a v4 licence', async () => {
    await register({ licenseKey: V4_KEY_2, machineId: MACHINE_A });
    const res = await register({ licenseKey: V4_KEY_2, machineId: MACHINE_B });
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe('DEVICE_LIMIT_REACHED');
    expect(res.json().message).toMatch(/another computer/i);
  });

  it('ALLOWS a second machine on a v3 licence — the shared-key case', async () => {
    // The one that matters most. A v3 key was a pure function of its expiry month, so dozens of
    // hostels hold the same string. Capping it would let whoever registered first claim the key
    // and lock out every other paying customer — the exact outcome this system exists to avoid.
    const a = await register({ licenseKey: V3_KEY, machineId: MACHINE_A });
    const b = await register({ licenseKey: V3_KEY, machineId: MACHINE_B });
    expect(a.statusCode).toBe(201);
    expect(b.statusCode).toBe(201);
    expect(a.json().data.maxDevices).toBeNull();
    expect(b.json().data.licenseId).toBe(a.json().data.licenseId);
    expect(b.json().data.deviceId).not.toBe(a.json().data.deviceId);
  });

  it('a suspended licence still registers, so the app can say why', async () => {
    const first = await register({ licenseKey: V4_KEY, machineId: MACHINE_A });
    await pool.query(`UPDATE public.desktop_licenses SET status = 'suspended' WHERE id = $1`,
      [first.json().data.licenseId]);

    const res = await register({ licenseKey: V4_KEY, machineId: MACHINE_A });
    expect(res.statusCode).toBe(201);
    expect(res.json().data.licenseStatus).toBe('suspended');

    await pool.query(`UPDATE public.desktop_licenses SET status = 'active' WHERE id = $1`,
      [first.json().data.licenseId]);
  });

  it('a revoked licence is refused', async () => {
    const first = await register({ licenseKey: V4_KEY, machineId: MACHINE_A });
    await pool.query(`UPDATE public.desktop_licenses SET status = 'revoked' WHERE id = $1`,
      [first.json().data.licenseId]);

    const res = await register({ licenseKey: V4_KEY, machineId: MACHINE_A });
    expect(res.statusCode).toBe(403);
    expect(res.json().code).toBe('LICENSE_REVOKED');

    await pool.query(`UPDATE public.desktop_licenses SET status = 'active' WHERE id = $1`,
      [first.json().data.licenseId]);
  });

  it('rejects a tampered key without creating anything', async () => {
    const before = await pool.query('SELECT COUNT(*)::int AS n FROM public.desktop_licenses');
    const res = await register({ licenseKey: 'HOSTEL-ZZZZ-RS3M-8A26-5BD5', machineId: MACHINE_A });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe('INVALID_KEY');
    const after = await pool.query('SELECT COUNT(*)::int AS n FROM public.desktop_licenses');
    expect(after.rows[0].n).toBe(before.rows[0].n);
  });

  it('rejects a malformed key', async () => {
    const res = await register({ licenseKey: 'NOT-A-KEY-AT-ALL-XXXX', machineId: MACHINE_A });
    expect(res.statusCode).toBe(400);
  });

  it('names the fingerprint-failure case specifically', async () => {
    const res = await register({
      licenseKey: V4_KEY,
      machineId: 'UNKNOWN_MACHINE_ID_FALLBACK_' + '0'.repeat(36),
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe('MACHINE_ID_UNAVAILABLE');
  });

  it('rejects a machine id that is not a hardware fingerprint', async () => {
    const res = await register({ licenseKey: V4_KEY, machineId: 'z'.repeat(64) });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe('INVALID_MACHINE_ID');
  });

  it('rejects unknown body fields rather than ignoring them', async () => {
    // additionalProperties:false — a client that sends hostelId must not be quietly humoured
    // (INVARIANT-3: hostel_id never comes from a request).
    const res = await register({ licenseKey: V4_KEY, machineId: MACHINE_A, hostelId: 'nope' });
    expect(res.statusCode).toBe(400);
  });

  it('is disabled, not permissive, when the key secret is unset', async () => {
    const saved = process.env.DESKTOP_LEGACY_KEY_SECRET;
    delete process.env.DESKTOP_LEGACY_KEY_SECRET;
    try {
      const res = await register({ licenseKey: V4_KEY, machineId: MACHINE_A });
      expect(res.statusCode).toBe(503);
      expect(res.json().code).toBe('SERVICE_NOT_CONFIGURED');
    } finally {
      process.env.DESKTOP_LEGACY_KEY_SECRET = saved;
    }
  });
});
