import { FastifyInstance } from 'fastify';
import { redis } from '../lib/redis.js';
import { withTransaction } from '../lib/tx.js';
import {
  parseDesktopKey, verifyDesktopKeyChecksum, desktopKeyExpiry, desktopKeyFingerprint,
  defaultMaxDevices, isValidMachineId, isFingerprintFailure,
  generateDeviceSecret, hashDeviceSecret,
} from '../lib/desktop-key.js';

/**
 * `/desktop/v1/*` — the control-plane surface for the OFFLINE Electron product
 * (`HOSTIX-APP`, ~50 hostels), not for the SaaS web app.
 *
 * It is mounted outside `/api/v1` on purpose. The desktop client is software
 * installed on other people's machines: versions linger, and a build from a
 * year ago must keep talking to whatever is deployed today. Giving it its own
 * version line means the SaaS API can move without stranding installs, and the
 * desktop surface can be deprecated without touching `/api/v1`.
 *
 * Design decisions behind this file live in the desktop repo:
 *   docs/ENTERPRISE_UPGRADE_DECISIONS.md   D-1, D-7, D-8, D-9
 *   docs/PHASE_2_INTEGRATION_SHAPE.md      the endpoint contract
 *
 * Nothing here is authenticated yet. `/devices/register`, `/devices/token`,
 * `/entitlement` and `/release` arrive with the `desktop_licenses` /
 * `desktop_devices` migration and a device-token middleware that carries its
 * own `aud` — a device token must never satisfy `requireAuth`, which sets
 * `request.hostelId` for RLS and would otherwise run tenant queries with an
 * undefined tenant.
 */
export async function desktopRoutes(app: FastifyInstance) {

  /**
   * GET /desktop/v1/healthz — "is the control plane there?"
   *
   * Feeds one specific thing: `API_REACHABLE`, one of the four connectivity
   * states the desktop app tracks separately (a hostel on working WiFi with a
   * dead control plane is a different situation from a hostel with no
   * internet, and the app has to be able to say which).
   *
   * IT MUST NOT TOUCH POSTGRES OR REDIS. `/api/v1/health` probes both on every
   * call, which is right for one monitor and wrong for this: every install
   * polls this endpoint every 60 seconds, so borrowing that shape would spend
   * ~50 database round-trips a minute answering a question that does not need
   * the database. The client is asking whether this process is serving HTTP.
   * That is what it gets, and it is why this route can answer under exactly
   * the conditions where a DB probe would be most misleading.
   *
   * Unauthenticated by design — a device cannot present a token before it has
   * decided the server is reachable, and there is nothing here worth
   * protecting. It is not rate limited either: the handler does no work per
   * request, and an IP-keyed limiter would punish a hostel running several
   * machines behind one NAT, turning a healthy site into an apparently dead
   * control plane.
   */
  app.get('/healthz', async (_request, reply) => {
    return reply.code(200).send({
      success: true,
      data: {
        service: 'desktop',
        v: 1,
        // Diagnostics only — NOT a trust anchor. This response is
        // unauthenticated and unsigned, so anything on the path can change it;
        // treating it as authoritative time would hand an attacker the clock.
        // The only server time the desktop may trust is `issuedAt` inside a
        // signed entitlement. This value exists so support can see at a glance
        // that a machine's clock is hours out, and for nothing else.
        time: new Date().toISOString(),
      },
    });
  });
  /**
   * POST /desktop/v1/devices/register — first contact.
   *
   * Binds one machine to one licence and returns a device secret, which the app exchanges for
   * short-lived tokens thereafter. This is the endpoint where a desktop customer acquires an
   * identity: before it, a key identified nobody (see the v3 note in lib/desktop-key.ts), and the
   * only record any install was ever sold was a line in a browser's localStorage.
   *
   * ── D-8: an unknown key is ADMITTED, not trusted ─────────────────────────────────────────
   * A key the control plane has never seen creates a licence marked `unverified`. It is not
   * refused, because ~50 paying hostels are holding keys this database has no record of and
   * refusing them would lock out the customers this system exists to serve. It is not trusted
   * either: the owner promotes it to `verified` in the console after recognising the customer.
   * The checksum proves nothing — its secret ships inside app.asar — so it filters typos and
   * nothing more.
   *
   * ── Privileged connection, deliberately ──────────────────────────────────────────────────
   * There is no tenant context here and there cannot be: a registering machine has no user, no
   * JWT and no hostel_id, and `desktop_licenses` is a control-plane table with no tenant arm in
   * its RLS policy (migration 015). This is the same position `routes/auth.ts` is in before a
   * login succeeds, and it uses the same escape.
   */
  app.post('/devices/register', {
    schema: {
      body: {
        type: 'object',
        required: ['licenseKey', 'machineId'],
        properties: {
          licenseKey: { type: 'string', minLength: 21, maxLength: 32 },
          machineId:  { type: 'string', minLength: 64, maxLength: 64 },
          appVersion: { type: 'string', maxLength: 32 },
          os:         { type: 'string', maxLength: 64 },
        },
        additionalProperties: false,
      },
    },
  }, async (request, reply) => {
    const { licenseKey, machineId, appVersion, os } =
      request.body as { licenseKey: string; machineId: string; appVersion?: string; os?: string };

    // The key-checksum secret is not in `validateEnv()` on purpose: an existing deploy that has
    // never heard of the desktop product must not fail to boot because of it. The feature is
    // simply off until the secret exists, and says so plainly rather than accepting anything.
    const keySecret = process.env.DESKTOP_LEGACY_KEY_SECRET;
    if (!keySecret) {
      return reply.code(503).send({
        success: false,
        code: 'SERVICE_NOT_CONFIGURED',
        message: 'Device registration is not enabled on this server.',
      });
    }

    // Per-IP limit. Registration is a once-per-machine event, so a generous ceiling still leaves
    // no room for grinding keys against a public endpoint. Deliberately not applied to /healthz,
    // which does no work — but this one writes.
    const attempts = await redis.incr(`rl:desktop:register:${request.ip}`, 3600);
    if (attempts > 20) {
      return reply.code(429).send({
        success: false,
        code: 'RATE_LIMIT',
        message: 'Too many registration attempts. Try again later.',
      });
    }

    const parsed = parseDesktopKey(licenseKey);
    if (!parsed) {
      return reply.code(400).send({
        success: false,
        code: 'INVALID_KEY_FORMAT',
        message: 'That licence key is not in a recognised format.',
      });
    }
    if (!verifyDesktopKeyChecksum(parsed, keySecret)) {
      return reply.code(400).send({
        success: false,
        code: 'INVALID_KEY',
        message: 'That licence key is not valid. Check it and try again.',
      });
    }

    // A machine whose hardware fingerprinting failed reports a fixed placeholder — every such
    // machine reports the SAME one. Admitting it would collide them all onto one device row,
    // rotating each other's secrets forever, so it is refused with a message that says why.
    if (isFingerprintFailure(machineId)) {
      return reply.code(400).send({
        success: false,
        code: 'MACHINE_ID_UNAVAILABLE',
        message: 'This computer could not be identified. Contact support with your licence key.',
      });
    }
    if (!isValidMachineId(machineId)) {
      return reply.code(400).send({
        success: false,
        code: 'INVALID_MACHINE_ID',
        message: 'This computer could not be identified.',
      });
    }

    const expiresAt = desktopKeyExpiry(parsed);
    if (!expiresAt) {
      return reply.code(400).send({
        success: false,
        code: 'INVALID_KEY',
        message: 'That licence key is not valid. Check it and try again.',
      });
    }

    // Returned once and never again — only its hash is stored. 32 bytes from a CSPRNG, so there
    // is nothing to guess and nothing for a slow hash to protect against.
    const deviceSecret = generateDeviceSecret();
    const secretHash = hashDeviceSecret(deviceSecret);

    const outcome = await withTransaction(async (client) => {
      // Upsert rather than select-then-insert: two machines registering the same v3 key at the
      // same second would otherwise race to INSERT and one would take a unique violation.
      // eslint-disable-next-line hostyllo/require-with-tenant -- control-plane table, no tenant context exists
      const licenseRes = await client.query(
        `INSERT INTO public.desktop_licenses
           (key_fingerprint, key_version, key_expiry_part, serial, expires_at, max_devices)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (key_fingerprint) DO UPDATE SET updated_at = NOW()
         RETURNING id, status, verification, max_devices, expires_at`,
        [
          desktopKeyFingerprint(parsed),
          parsed.version,
          parsed.expiryPart,
          parsed.serial,
          expiresAt.toISOString(),
          defaultMaxDevices(parsed),
        ],
      );
      const license = licenseRes.rows[0];

      // Serialise concurrent registrations against this licence, so the device cap below cannot
      // be raced past by two machines counting at the same time.
      // eslint-disable-next-line hostyllo/require-with-tenant -- control-plane table, no tenant context exists
      await client.query('SELECT id FROM public.desktop_licenses WHERE id = $1 FOR UPDATE', [license.id]);

      if (license.status === 'revoked') {
        return { kind: 'revoked' as const };
      }

      // A suspended licence still registers. The customer needs to be told WHY their app is
      // read-only, and that answer arrives in the entitlement — refusing them here would leave
      // the app saying nothing at all.

      if (license.max_devices !== null) {
        // eslint-disable-next-line hostyllo/require-with-tenant -- control-plane table, no tenant context exists
        const countRes = await client.query(
          `SELECT COUNT(*)::int AS n FROM public.desktop_devices
            WHERE license_id = $1 AND status = 'active' AND machine_id <> $2`,
          [license.id, machineId],
        );
        if (countRes.rows[0].n >= license.max_devices) {
          return { kind: 'device_limit' as const, max: license.max_devices as number };
        }
      }

      // Re-registering the same machine rotates its secret rather than adding a row. A reinstall
      // or a wiped profile is the common case, and it must not need a support ticket.
      // eslint-disable-next-line hostyllo/require-with-tenant -- control-plane table, no tenant context exists
      const deviceRes = await client.query(
        `INSERT INTO public.desktop_devices
           (license_id, machine_id, secret_hash, app_version, os, status)
         VALUES ($1, $2, $3, $4, $5, 'active')
         ON CONFLICT (license_id, machine_id) DO UPDATE
           SET secret_hash  = EXCLUDED.secret_hash,
               app_version  = EXCLUDED.app_version,
               os           = EXCLUDED.os,
               status       = 'active',
               last_seen_at = NOW()
         RETURNING id`,
        [license.id, machineId, secretHash, appVersion ?? null, os ?? null],
      );

      return {
        kind: 'ok' as const,
        deviceId: deviceRes.rows[0].id as string,
        licenseId: license.id as string,
        status: license.status as string,
        verification: license.verification as string,
        expiresAt: license.expires_at as Date,
        maxDevices: license.max_devices as number | null,
      };
    });

    if (outcome.kind === 'revoked') {
      return reply.code(403).send({
        success: false,
        code: 'LICENSE_REVOKED',
        message: 'This licence has been revoked. Contact support.',
      });
    }
    if (outcome.kind === 'device_limit') {
      return reply.code(409).send({
        success: false,
        code: 'DEVICE_LIMIT_REACHED',
        message: outcome.max === 1
          ? 'This licence is already active on another computer. Deactivate it there first.'
          : `This licence allows ${outcome.max} computers and all of them are in use.`,
      });
    }

    return reply.code(201).send({
      success: true,
      data: {
        deviceId: outcome.deviceId,
        licenseId: outcome.licenseId,
        // Shown once. Only its hash is stored, so a lost secret means re-registering.
        deviceSecret,
        licenseStatus: outcome.status,
        verification: outcome.verification,
        expiresAt: outcome.expiresAt instanceof Date
          ? outcome.expiresAt.toISOString()
          : outcome.expiresAt,
        maxDevices: outcome.maxDevices,
      },
    });
  });

}
