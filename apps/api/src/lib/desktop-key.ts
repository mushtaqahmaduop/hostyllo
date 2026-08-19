import { createHmac, createHash, timingSafeEqual, randomBytes } from 'crypto';

/**
 * Licence-key parsing for the offline desktop product.
 *
 * A PORT of `renderer/src/utils.js` in the HOSTIX-APP repo, which is the canonical
 * implementation. The two must agree exactly: this file decides what the control plane believes
 * a key means, and that file decides what the app believes. Drift shows up as a customer whose
 * key works locally and is rejected on registration, or worse, the reverse.
 *
 * ── The checksum is NOT a trust boundary ───────────────────────────────────────────────────
 * The signing secret ships inside `app.asar` on ~50 machines. Anyone who unpacks the app can
 * mint a key with a perfect checksum and any expiry they like. Verifying it here filters typos
 * and garbage at a public endpoint — nothing more. Trust comes from the owner promoting a
 * licence to `verified` in the console (D-8), never from this function returning true.
 *
 * ── Two formats ────────────────────────────────────────────────────────────────────────────
 *   v3  HOSTEL-EEEE-CCCC-CCCC        21 chars. EEEE = base36(year*12 + month-1).
 *       Expiry is a whole MONTH and the key is a pure function of it, so every customer whose
 *       licence ended in the same month received the SAME key string. Retired, still accepted:
 *       it is what the machines already in the field activated with.
 *   v4  HOSTEL-EEEE-SSSS-CCCC-CCCC   26 chars. EEEE = base36(days since 1970-01-01 UTC),
 *       SSSS = a random serial, so each issuance is unique.
 */

const RE_V3 = /^HOSTEL-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/;
const RE_V4 = /^HOSTEL-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/;

const MS_PER_DAY = 86_400_000;

export interface ParsedDesktopKey {
  /** Normalised (upper-cased, trimmed) key. Still a credential — do not log or persist it. */
  normalised: string;
  version: 3 | 4;
  /** The expiry group, safe to store: a date in base36 with no checksum beside it. */
  expiryPart: string;
  /** v4 only. `null` for v3, which had no serial. */
  serial: string | null;
  checksum: string;
}

export function parseDesktopKey(raw: unknown): ParsedDesktopKey | null {
  if (typeof raw !== 'string') return null;
  const k = raw.toUpperCase().trim();
  const p = k.split('-');

  if (RE_V4.test(k)) {
    return { normalised: k, version: 4, expiryPart: p[1], serial: p[2], checksum: p[3] + p[4] };
  }
  if (RE_V3.test(k)) {
    return { normalised: k, version: 3, expiryPart: p[1], serial: null, checksum: p[2] + p[3] };
  }
  return null;
}

/**
 * What the checksum is taken over. The 'V4:' tag stops a v4 key colliding with the v3 key that
 * happens to share its first group.
 */
function checksumPayload(parsed: ParsedDesktopKey): string {
  return parsed.version === 4
    ? `V4:${parsed.expiryPart}:${parsed.serial}`
    : parsed.expiryPart;
}

/**
 * Constant-time comparison of the key's checksum against the expected one.
 *
 * Timing-safe not because the checksum is a secret — it is derived from the key the caller just
 * supplied — but because a fast reject/slow reject split on a public endpoint is a needless
 * oracle, and `timingSafeEqual` costs nothing here.
 */
export function verifyDesktopKeyChecksum(parsed: ParsedDesktopKey, secret: string): boolean {
  const expected = createHmac('sha256', secret)
    .update(checksumPayload(parsed))
    .digest('hex')
    .toUpperCase()
    .slice(0, 8);
  const a = Buffer.from(parsed.checksum, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * The instant a key expires, computed in UTC.
 *
 * Deliberately UTC and not server-local: the desktop builds these dates in the machine's local
 * time, so a licence decoded on a Karachi laptop and the same licence decoded on a Railway
 * container in UTC would otherwise differ by hours at a month boundary. The server's answer is
 * the authoritative one — it is what goes into the signed entitlement — so it must not depend on
 * where it happened to run.
 *
 *   v3 — midnight at the START of the month's last day, preserving the original meaning exactly.
 *        Changing it would move the expiry under licences already activated in the field.
 *   v4 — the END of the exact expiry day.
 */
export function desktopKeyExpiry(parsed: ParsedDesktopKey): Date | null {
  const n = parseInt(parsed.expiryPart, 36);
  if (!Number.isFinite(n)) return null;

  if (parsed.version === 4) {
    return new Date(n * MS_PER_DAY + MS_PER_DAY - 1);
  }
  // Day 0 of the following month is the last day of this one.
  return new Date(Date.UTC(Math.floor(n / 12), (n % 12) + 1, 0));
}

/**
 * The stored identity of a key. The key is never persisted; this is.
 */
export function desktopKeyFingerprint(parsed: ParsedDesktopKey): string {
  return createHash('sha256').update(parsed.normalised).digest('hex');
}

/**
 * How many devices a licence of this format may carry by default.
 *
 * v3 → unlimited (`null`), and this is not laziness. A v3 key was a pure function of its expiry
 * month, so one key string legitimately belongs to many hostels. Capping it at one device would
 * let whichever hostel registered first claim the key and lock out every other paying customer
 * holding the same string.
 *
 * v4 → 1, because each issuance is unique. The owner can raise it per licence.
 */
export function defaultMaxDevices(parsed: ParsedDesktopKey): number | null {
  return parsed.version === 4 ? 1 : null;
}

/**
 * A fresh device secret. Returned to the client exactly once; only its hash is stored.
 */
export function generateDeviceSecret(): string {
  return randomBytes(32).toString('base64url');
}

/**
 * Hash a device secret for storage.
 *
 * Plain SHA-256 rather than bcrypt is correct here and only here: the input is 32 bytes from a
 * CSPRNG, so there is no dictionary to slow down and no human choice to protect. bcrypt's cost
 * factor buys nothing against an exhaustive search of 2^256.
 *
 * It lives in this module rather than inline in the route for a second reason: the repo's
 * `require-with-tenant` ESLint rule matches any `.update(...)` member call, so a
 * `createHash(...).update(...)` chain inside `src/routes/**` is reported as an unwrapped database
 * query. Annotating that with a disable would put a misleading justification next to a line that
 * touches no database at all; moving the crypto to where the other key helpers already live fixes
 * the cause instead.
 */
export function hashDeviceSecret(secret: string): string {
  return createHash('sha256').update(secret).digest('hex');
}

/** The app's hardware fingerprint: SHA-256 hex, lower case. */
const RE_MACHINE_ID = /^[0-9a-f]{64}$/;

/**
 * The desktop falls back to a fixed placeholder when hardware fingerprinting throws. It is 64
 * characters like a real id but is not hex, so the pattern rejects it on its own — this constant
 * exists only so the endpoint can say WHY rather than "invalid machineId".
 *
 * Admitting it would be worse than refusing: every machine in that state reports the same string,
 * so they would collide on one device row and rotate each other's secrets indefinitely.
 */
export const MACHINE_ID_FALLBACK_PREFIX = 'UNKNOWN_MACHINE_ID_FALLBACK_';

export function isValidMachineId(v: unknown): v is string {
  return typeof v === 'string' && RE_MACHINE_ID.test(v);
}

export function isFingerprintFailure(v: unknown): boolean {
  return typeof v === 'string' && v.startsWith(MACHINE_ID_FALLBACK_PREFIX);
}
