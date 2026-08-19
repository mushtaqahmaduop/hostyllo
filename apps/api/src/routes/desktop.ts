import { FastifyInstance } from 'fastify';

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
}
