-- Migration 015: desktop control plane — licences and devices
--
-- Tables for the OFFLINE Electron product (HOSTIX-APP, ~50 hostels), not for SaaS tenants.
-- Decisions D-7/D-8 in that repo's docs/ENTERPRISE_UPGRADE_DECISIONS.md; endpoint contract in
-- docs/PHASE_2_INTEGRATION_SHAPE.md.
--
-- ── These are NOT tenant tables ─────────────────────────────────────────────────────────────
-- A desktop install is not a hostel tenant. It has no `users` row, no RLS context, and the
-- machine that registers has no hostel_id to present. So these tables are scoped to the CONTROL
-- PLANE, not to a tenant: the policies below admit only the privileged connection (or an explicit
-- system context), never a per-request `hostyllo_app` connection carrying an app.hostel_id. A
-- warden must not be able to read the device list — not another hostel's, not even their own.
--
-- They still get ENABLE + FORCE row level security, because scripts/verify-rls-ci.sql requires it
-- of EVERY table in public and a new table without it is a tenant-isolation regression. The
-- policy shape mirrors migration 010's escape clause, minus the hostel_id arm.
--
-- ── desktop_licenses.hostel_id is nullable ON PURPOSE (D-7) ─────────────────────────────────
-- A desktop customer is not a SaaS tenant today and most never will be. The nullable FK is how
-- one becomes both without a migration: fill it in the day they buy the SaaS. The alternative —
-- giving every desktop install a `hostels` row — would drag ~50 rows that hold no hostel data
-- through RLS and the plan CHECK constraint for no benefit.

-- =====================
-- DESKTOP LICENCES
-- =====================
CREATE TABLE IF NOT EXISTS desktop_licenses (
  id                UUID PRIMARY KEY DEFAULT uuid_generate_v4(),

  -- SHA-256 of the normalised key. The key itself is a CREDENTIAL — anyone holding it can
  -- register a device — so it is never stored, exactly as passwords are not.
  key_fingerprint   TEXT NOT NULL UNIQUE,

  key_version       SMALLINT NOT NULL CHECK (key_version IN (3, 4)),

  -- The key's expiry group (its first body group), kept so a licence can be correlated with the
  -- issuance log by eye. Not secret on its own: it is a date in base36, and the checksum — the
  -- part that would make these fields add up to a working key — is deliberately not stored.
  key_expiry_part   TEXT NOT NULL,

  -- v4 only. NULL for every v3 licence, because v3 keys had no serial — which is the whole
  -- problem this schema has to accommodate. See the max_devices note.
  serial            TEXT,

  -- Decoded from the key, in UTC. The server's opinion of expiry is the authoritative one; it
  -- must not vary with the timezone of whichever machine happened to register.
  expires_at        TIMESTAMPTZ NOT NULL,

  status            TEXT NOT NULL DEFAULT 'active'
                    CHECK (status IN ('active', 'suspended', 'revoked')),

  -- D-8. A key that has never been seen registers and is ADMITTED, but lands here as
  -- 'unverified' for the owner to confirm or reject. Trust-on-first-use was rejected because the
  -- key-signing secret ships inside app.asar: accepting any key that passes its checksum would
  -- let anyone who unpacked the app mint licences the control plane treats as genuine.
  verification      TEXT NOT NULL DEFAULT 'unverified'
                    CHECK (verification IN ('unverified', 'verified', 'rejected')),

  -- NULL means unlimited, and that is the correct default for a v3 licence.
  --
  -- The v3 key format encoded ONLY the expiry month with no random component, so every customer
  -- whose licence ended in the same month was issued the IDENTICAL key string. One v3 key
  -- therefore legitimately belongs to many hostels. Capping a v3 licence at one device would let
  -- whichever hostel registered first claim the key and lock out every other paying customer
  -- sharing it — the exact opposite of what this migration is for.
  --
  -- v4 keys carry a random serial, so each issuance is unique and one device is the right cap.
  -- The column is per-row so the owner can raise it for a customer with two offices.
  max_devices       INTEGER CHECK (max_devices IS NULL OR max_devices > 0),

  -- D-7: filled in if and when this customer also becomes a SaaS tenant.
  hostel_id         UUID REFERENCES hostels(id) ON DELETE SET NULL,

  -- The owner's own note — "Warden Faheem, DAMAM Peshawar". This is the first per-customer
  -- information this product has ever had; the key never identified anyone.
  label             TEXT,

  first_seen_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_desktop_licenses_status       ON desktop_licenses(status);
CREATE INDEX IF NOT EXISTS idx_desktop_licenses_verification ON desktop_licenses(verification);
CREATE INDEX IF NOT EXISTS idx_desktop_licenses_hostel_id    ON desktop_licenses(hostel_id);

-- =====================
-- DESKTOP DEVICES
-- =====================
CREATE TABLE IF NOT EXISTS desktop_devices (
  id              UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  license_id      UUID NOT NULL REFERENCES desktop_licenses(id) ON DELETE CASCADE,

  -- The app's hardware fingerprint: SHA-256 of platform, arch, CPU model, Windows MachineGuid,
  -- drive serial and BIOS serial. 64 lowercase hex, validated at the endpoint.
  machine_id      TEXT NOT NULL,

  -- SHA-256 of the device secret. Plain SHA-256 rather than bcrypt is correct HERE and only
  -- here: the secret is 32 bytes from a CSPRNG, so there is no dictionary to slow down and no
  -- password to protect. bcrypt exists to make low-entropy human choices expensive to guess.
  secret_hash     TEXT NOT NULL,

  status          TEXT NOT NULL DEFAULT 'active'
                  CHECK (status IN ('active', 'deactivated')),

  app_version     TEXT,
  os              TEXT,

  first_seen_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  -- One row per machine per licence. Re-registering the same machine must UPDATE this row, not
  -- accumulate a new one every time the app is reinstalled.
  UNIQUE (license_id, machine_id)
);

CREATE INDEX IF NOT EXISTS idx_desktop_devices_license_id ON desktop_devices(license_id);
CREATE INDEX IF NOT EXISTS idx_desktop_devices_machine_id ON desktop_devices(machine_id);
CREATE INDEX IF NOT EXISTS idx_desktop_devices_last_seen  ON desktop_devices(last_seen_at);

-- =====================
-- ROW LEVEL SECURITY
-- =====================
-- Control-plane scope, not tenant scope. There is no hostel_id arm: possessing an app.hostel_id
-- must not grant access to these rows. Mirrors migration 010's escape otherwise.
ALTER TABLE desktop_licenses ENABLE ROW LEVEL SECURITY;
ALTER TABLE desktop_licenses FORCE  ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "desktop_licenses: control plane only" ON desktop_licenses;
CREATE POLICY "desktop_licenses: control plane only" ON desktop_licenses
  USING (
    current_setting('app.system_context', true) = 'on'
    OR current_user = 'postgres'
  );

ALTER TABLE desktop_devices ENABLE ROW LEVEL SECURITY;
ALTER TABLE desktop_devices FORCE  ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "desktop_devices: control plane only" ON desktop_devices;
CREATE POLICY "desktop_devices: control plane only" ON desktop_devices
  USING (
    current_setting('app.system_context', true) = 'on'
    OR current_user = 'postgres'
  );

-- =====================
-- TRIGGERS
-- =====================
DROP TRIGGER IF EXISTS desktop_licenses_updated_at ON desktop_licenses;
CREATE TRIGGER desktop_licenses_updated_at
  BEFORE UPDATE ON desktop_licenses
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();

DROP TRIGGER IF EXISTS desktop_devices_updated_at ON desktop_devices;
CREATE TRIGGER desktop_devices_updated_at
  BEFORE UPDATE ON desktop_devices
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();
