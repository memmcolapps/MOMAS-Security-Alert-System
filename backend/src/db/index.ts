// A company the radio-network sync found and landed as an organization, which
// is not the same as one MOMAS operates. The whole estate is readable at this
// status; what it gates is the three things that would let us act on a tenant
// we have taken no responsibility for - see assertOrganizationAcceptsUsers,
// claimSeatSlot and the provisioning guard in live-gateway.
import { DISCOVERED_STATUS } from "../pocstars/vendor-companies";
import { MODULES, deviceTypeCondition, hasRadioNetwork, normalizeModules } from "../modules";
import { Pool } from "pg";
import { env } from "../config";
import { bus } from "../events";
import {
  AUTO_APPROVAL_THRESHOLD,
  assessIncidentCandidate,
  scoreEvidenceItem,
  scoreIncident,
  sourceFamily,
  sourceReliability,
} from "../osint/confidence";
import { describeSameEvent, stateOf } from "../osint/corroboration";

const pool = new Pool({
  connectionString:
    process.env.DATABASE_URL ||
    "postgresql://postgres:postgres@localhost:5432/nigeria_security",
  ssl: process.env.DATABASE_URL?.includes("sslmode=require")
    ? { rejectUnauthorized: false }
    : false,
  // pg defaults to 10, shared by every scrape tier, the geofence and SOS
  // pollers and user requests; a long scrape cycle used to queue the UI.
  max: Number(process.env.DATABASE_POOL_MAX) || 20,
});

pool.on("error", (err) => {
  console.error("[DB] Unexpected pool error:", err.message);
});

async function queryWithRetry(sql: string, params: any[] = []): Promise<any> {
  try {
    return await pool.query(sql, params);
  } catch (err) {
    const msg = err?.message || "";
    if (
      /Connection terminated unexpectedly|Connection terminated|ECONNRESET|ETIMEDOUT/i.test(msg)
    ) {
      console.warn(`[DB] Transient query failure (${msg}); retrying once.`);
      return await pool.query(sql, params);
    }
    throw err;
  }
}

// ── Schema migrations ─────────────────────────────────────────────────────────
async function init() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS incidents (
      id          SERIAL PRIMARY KEY,
      external_id TEXT UNIQUE,
      title       TEXT NOT NULL,
      description TEXT,
      date        DATE NOT NULL,
      location    TEXT,
      state       TEXT,
      lat         REAL,
      lon         REAL,
      type        TEXT    DEFAULT 'armed_attack',
      severity    TEXT    DEFAULT 'YELLOW',
      fatalities  INTEGER DEFAULT 0,
      victims     INTEGER DEFAULT 0,
      source      TEXT,
      source_url  TEXT,
      source_type TEXT    DEFAULT 'rss',
      verified    INTEGER DEFAULT 0,
      report_count INTEGER DEFAULT 1,
      sources     TEXT    DEFAULT '[]',
      created_at  TIMESTAMPTZ DEFAULT NOW(),
      updated_at  TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS scrape_logs (
      id          SERIAL PRIMARY KEY,
      source      TEXT NOT NULL,
      status      TEXT NOT NULL,
      items_found INTEGER DEFAULT 0,
      items_added INTEGER DEFAULT 0,
      error       TEXT,
      created_at  TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS source_items (
      id            SERIAL PRIMARY KEY,
      external_id   TEXT UNIQUE NOT NULL,
      source_type   TEXT NOT NULL,
      source        TEXT,
      title         TEXT,
      description   TEXT,
      content_text  TEXT,
      source_url    TEXT,
      published_at  TIMESTAMPTZ,
      raw           JSONB NOT NULL DEFAULT '{}'::jsonb,
      status        TEXT NOT NULL DEFAULT 'pending',
      incident_id   INTEGER REFERENCES incidents(id) ON DELETE SET NULL,
      processed_at  TIMESTAMPTZ,
      created_at    TIMESTAMPTZ DEFAULT NOW(),
      updated_at    TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE INDEX IF NOT EXISTS idx_incidents_date     ON incidents(date);
    CREATE INDEX IF NOT EXISTS idx_incidents_state    ON incidents(state);
    CREATE INDEX IF NOT EXISTS idx_incidents_type     ON incidents(type);
    CREATE INDEX IF NOT EXISTS idx_incidents_severity ON incidents(severity);
    CREATE INDEX IF NOT EXISTS idx_source_items_status ON source_items(status);
    CREATE INDEX IF NOT EXISTS idx_source_items_source ON source_items(source_type, source);
    CREATE INDEX IF NOT EXISTS idx_source_items_published ON source_items(published_at);
    CREATE INDEX IF NOT EXISTS idx_source_items_url ON source_items(source_url);

    CREATE TABLE IF NOT EXISTS sos_alerts (
      id           SERIAL PRIMARY KEY,
      sos_msg_id   INTEGER UNIQUE NOT NULL,
      device_id    TEXT NOT NULL,
      device_name  TEXT,
      triggered_at TIMESTAMPTZ NOT NULL,
      location_lat REAL,
      location_lon REAL,
      location_raw TEXT,
      status       INTEGER DEFAULT 0,
      resolved_at  TIMESTAMPTZ,
      created_at   TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE INDEX IF NOT EXISTS idx_sos_status      ON sos_alerts(status);
    CREATE INDEX IF NOT EXISTS idx_sos_triggered   ON sos_alerts(triggered_at);
    CREATE INDEX IF NOT EXISTS idx_sos_device      ON sos_alerts(device_id);

    CREATE TABLE IF NOT EXISTS devices (
      device_id   TEXT PRIMARY KEY,
      organization_id INTEGER,
      -- The IMEI printed on the handset. The radio network assigns the
      -- device_id (uid); the IMEI is the number an operator actually reads off
      -- the radio, so it is what the device search is expected to match on.
      imei        TEXT,
      name        TEXT,
      company     TEXT,
      operator    TEXT,
      device_type TEXT,
      notes       TEXT,
      active      BOOLEAN     DEFAULT true,
      pocstars_managed BOOLEAN NOT NULL DEFAULT false,
      pocstars_online BOOLEAN,
      pocstars_last_seen_at TIMESTAMPTZ,
      pocstars_source_dispatcher_uid TEXT,
      created_at  TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS drones (
      sysid           INTEGER PRIMARY KEY,
      organization_id INTEGER,
      unit_id         INTEGER,
      name            TEXT,
      registration    TEXT,
      model           TEXT,
      operator        TEXT,
      notes           TEXT,
      active          BOOLEAN     DEFAULT true,
      created_at      TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE INDEX IF NOT EXISTS idx_drones_org ON drones(organization_id);

    -- Last-known telemetry per sysid, persisted so an offline drone keeps
    -- showing its last seen position across restarts. Keyed by sysid (not a
    -- FK to drones) so unregistered sysids are remembered too.
    CREATE TABLE IF NOT EXISTS drone_telemetry (
      sysid           INTEGER PRIMARY KEY,
      lat             DOUBLE PRECISION,
      lon             DOUBLE PRECISION,
      alt_m           REAL,
      relative_alt_m  REAL,
      heading_deg     REAL,
      ground_speed_ms REAL,
      satellites      INTEGER,
      gps_fix         INTEGER,
      armed           BOOLEAN,
      mav_type        INTEGER,
      system_status   INTEGER,
      custom_mode     BIGINT,
      battery_pct     REAL,
      battery_voltage REAL,
      first_seen      TIMESTAMPTZ,
      last_seen       TIMESTAMPTZ NOT NULL,
      updated_at      TIMESTAMPTZ DEFAULT NOW()
    );

    -- Every distinct fix a radio reports, for the trail behind a tracked
    -- radio. observed_at is the handset's own GPS time; received_at is when
    -- this server first saw the fix, which is what "how stale" is judged by.
    CREATE TABLE IF NOT EXISTS radio_positions (
      device_id   TEXT NOT NULL,
      lat         DOUBLE PRECISION NOT NULL,
      lon         DOUBLE PRECISION NOT NULL,
      observed_at TIMESTAMPTZ NOT NULL,
      received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (device_id, observed_at)
    );
    CREATE INDEX IF NOT EXISTS idx_radio_positions_received ON radio_positions(received_at);
    CREATE INDEX IF NOT EXISTS idx_radio_positions_observed ON radio_positions(observed_at);

    CREATE TABLE IF NOT EXISTS organizations (
      id          SERIAL PRIMARY KEY,
      name        TEXT NOT NULL,
      slug        TEXT UNIQUE NOT NULL,
      status      TEXT NOT NULL DEFAULT 'active',
      all_states  BOOLEAN NOT NULL DEFAULT false,
      pocstars_company_id TEXT,
      pocstars_company_name TEXT,
      pocstars_dispatcher_uid TEXT,
      pocstars_last_sync_at TIMESTAMPTZ,
      pocstars_last_sync_summary JSONB,
      created_at  TIMESTAMPTZ DEFAULT NOW(),
      updated_at  TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS users (
      id            SERIAL PRIMARY KEY,
      email         TEXT UNIQUE NOT NULL,
      name          TEXT,
      password_hash TEXT NOT NULL,
      platform_role TEXT NOT NULL DEFAULT 'none',
      must_change_password BOOLEAN NOT NULL DEFAULT false,
      status        TEXT NOT NULL DEFAULT 'active',
      created_at    TIMESTAMPTZ DEFAULT NOW(),
      updated_at    TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS organization_memberships (
      organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
      user_id         INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      role            TEXT NOT NULL DEFAULT 'viewer',
      unit_id         INTEGER,
      scope_level     TEXT NOT NULL DEFAULT 'organization',
      created_at      TIMESTAMPTZ DEFAULT NOW(),
      PRIMARY KEY (organization_id, user_id)
    );

    CREATE TABLE IF NOT EXISTS organization_states (
      organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
      state           TEXT NOT NULL,
      PRIMARY KEY (organization_id, state)
    );

    CREATE TABLE IF NOT EXISTS organization_units (
      id              SERIAL PRIMARY KEY,
      organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
      parent_unit_id  INTEGER REFERENCES organization_units(id) ON DELETE SET NULL,
      name            TEXT NOT NULL,
      type            TEXT,
      state           TEXT,
      lga             TEXT,
      location        TEXT,
      pocstars_group_id TEXT,
      pocstars_group_name TEXT,
      created_at      TIMESTAMPTZ DEFAULT NOW(),
      updated_at      TIMESTAMPTZ DEFAULT NOW()
    );

    -- A channel is a talk group: who hears whom. It belongs to one organization
    -- (never shared across orgs) and is arranged by that org's admins. Units
    -- stay separate because they answer a different question - who works
    -- together and who may see what - and a radio can sit on several channels
    -- while living in one unit.
    CREATE TABLE IF NOT EXISTS channels (
      id                SERIAL PRIMARY KEY,
      organization_id   INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
      unit_id           INTEGER REFERENCES organization_units(id) ON DELETE SET NULL,
      name              TEXT NOT NULL,
      pocstars_group_id TEXT,
      provision_state   TEXT NOT NULL DEFAULT 'ready',
      active            BOOLEAN NOT NULL DEFAULT true,
      created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS channel_devices (
      channel_id INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
      device_id  TEXT NOT NULL REFERENCES devices(device_id) ON DELETE CASCADE,
      added_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (channel_id, device_id)
    );

    CREATE TABLE IF NOT EXISTS pocstars_radio_group_memberships (
      device_id    TEXT NOT NULL REFERENCES devices(device_id) ON DELETE CASCADE,
      group_id     TEXT NOT NULL,
      group_name   TEXT,
      group_type   INTEGER,
      last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (device_id, group_id)
    );

    CREATE TABLE IF NOT EXISTS pocstars_dispatchers (
      dispatcher_uid    TEXT PRIMARY KEY,
      name              TEXT,
      last_sync_at      TIMESTAMPTZ,
      last_sync_summary JSONB,
      created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS pocstars_groups (
      group_id              TEXT PRIMARY KEY,
      name                  TEXT,
      type                  INTEGER,
      source_dispatcher_uid TEXT,
      company_id            TEXT,
      active                BOOLEAN NOT NULL DEFAULT true,
      first_seen_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      last_seen_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS geofences (
      id                     SERIAL PRIMARY KEY,
      organization_id        INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
      unit_id                INTEGER REFERENCES organization_units(id) ON DELETE SET NULL,
      name                   TEXT NOT NULL,
      shape_type             TEXT NOT NULL CHECK (shape_type IN ('polygon', 'circle')),
      geometry               JSONB,
      center_lat             DOUBLE PRECISION,
      center_lon             DOUBLE PRECISION,
      radius_m               REAL,
      buffer_m               REAL NOT NULL DEFAULT 30,
      confirmations_required INTEGER NOT NULL DEFAULT 3,
      active                 BOOLEAN NOT NULL DEFAULT true,
      created_by             INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      CHECK (
        (shape_type = 'polygon' AND geometry IS NOT NULL)
        OR
        (shape_type = 'circle' AND center_lat IS NOT NULL AND center_lon IS NOT NULL AND radius_m > 0)
      )
    );

    CREATE TABLE IF NOT EXISTS geofence_assignments (
      id             BIGSERIAL PRIMARY KEY,
      geofence_id    INTEGER NOT NULL REFERENCES geofences(id) ON DELETE CASCADE,
      asset_type     TEXT NOT NULL CHECK (asset_type IN ('radio', 'drone')),
      asset_id       TEXT NOT NULL,
      created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (geofence_id, asset_type, asset_id)
    );

    CREATE TABLE IF NOT EXISTS geofence_states (
      assignment_id      BIGINT PRIMARY KEY REFERENCES geofence_assignments(id) ON DELETE CASCADE,
      is_outside         BOOLEAN NOT NULL DEFAULT false,
      outside_count      INTEGER NOT NULL DEFAULT 0,
      last_lat           DOUBLE PRECISION,
      last_lon           DOUBLE PRECISION,
      last_observed_at   TIMESTAMPTZ,
      updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS operational_alerts (
      id                 BIGSERIAL PRIMARY KEY,
      organization_id    INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
      unit_id            INTEGER REFERENCES organization_units(id) ON DELETE SET NULL,
      alert_type         TEXT NOT NULL DEFAULT 'geofence_breach',
      asset_type         TEXT NOT NULL CHECK (asset_type IN ('radio', 'drone')),
      asset_id           TEXT NOT NULL,
      asset_name         TEXT,
      geofence_id        INTEGER REFERENCES geofences(id) ON DELETE SET NULL,
      geofence_name      TEXT,
      status             INTEGER NOT NULL DEFAULT 0,
      triggered_at       TIMESTAMPTZ NOT NULL,
      returned_at        TIMESTAMPTZ,
      acknowledged_at    TIMESTAMPTZ,
      acknowledged_by    INTEGER REFERENCES users(id) ON DELETE SET NULL,
      resolved_at        TIMESTAMPTZ,
      resolved_by        INTEGER REFERENCES users(id) ON DELETE SET NULL,
      resolution_note    TEXT,
      location_lat       DOUBLE PRECISION,
      location_lon       DOUBLE PRECISION,
      distance_outside_m REAL,
      metadata           JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS operational_alert_events (
      id              BIGSERIAL PRIMARY KEY,
      alert_id        BIGINT NOT NULL REFERENCES operational_alerts(id) ON DELETE CASCADE,
      actor_user_id   INTEGER REFERENCES users(id) ON DELETE SET NULL,
      event_type      TEXT NOT NULL,
      note            TEXT,
      metadata        JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS audit_logs (
      id              SERIAL PRIMARY KEY,
      organization_id INTEGER REFERENCES organizations(id) ON DELETE CASCADE,
      actor_user_id   INTEGER REFERENCES users(id) ON DELETE SET NULL,
      action          TEXT NOT NULL,
      target_type     TEXT,
      target_id       TEXT,
      metadata        JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at      TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS sos_alert_events (
      id              BIGSERIAL PRIMARY KEY,
      sos_alert_id    INTEGER NOT NULL REFERENCES sos_alerts(id) ON DELETE CASCADE,
      actor_user_id   INTEGER REFERENCES users(id) ON DELETE SET NULL,
      event_type      TEXT NOT NULL,
      note            TEXT,
      metadata        JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS osint_sources (
      id                SERIAL PRIMARY KEY,
      name              TEXT NOT NULL,
      source_type       TEXT NOT NULL,
      locator           TEXT NOT NULL,
      keywords          TEXT DEFAULT '',
      reliability_score INTEGER DEFAULT 50,
      cadence_minutes   INTEGER DEFAULT 30,
      enabled           BOOLEAN DEFAULT true,
      notes             TEXT,
      created_at        TIMESTAMPTZ DEFAULT NOW(),
      updated_at        TIMESTAMPTZ DEFAULT NOW(),
      UNIQUE(source_type, locator)
    );

    CREATE TABLE IF NOT EXISTS osint_watchlists (
      id              SERIAL PRIMARY KEY,
      organization_id INTEGER REFERENCES organizations(id) ON DELETE CASCADE,
      name            TEXT NOT NULL,
      query_text      TEXT NOT NULL,
      severity        TEXT DEFAULT 'YELLOW',
      enabled         BOOLEAN DEFAULT true,
      created_by      INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at      TIMESTAMPTZ DEFAULT NOW(),
      updated_at      TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS osint_entities (
      id             SERIAL PRIMARY KEY,
      source_item_id INTEGER NOT NULL REFERENCES source_items(id) ON DELETE CASCADE,
      entity_type    TEXT NOT NULL,
      value          TEXT NOT NULL,
      confidence     INTEGER DEFAULT 70,
      created_at     TIMESTAMPTZ DEFAULT NOW(),
      UNIQUE(source_item_id, entity_type, value)
    );

    CREATE TABLE IF NOT EXISTS osint_alerts (
      id             SERIAL PRIMARY KEY,
      watchlist_id   INTEGER REFERENCES osint_watchlists(id) ON DELETE CASCADE,
      source_item_id INTEGER REFERENCES source_items(id) ON DELETE CASCADE,
      title          TEXT,
      reason         TEXT,
      status         TEXT DEFAULT 'new',
      matched_at     TIMESTAMPTZ DEFAULT NOW(),
      UNIQUE(watchlist_id, source_item_id)
    );

    CREATE INDEX IF NOT EXISTS idx_memberships_user ON organization_memberships(user_id);
    CREATE INDEX IF NOT EXISTS idx_units_org ON organization_units(organization_id);
    CREATE INDEX IF NOT EXISTS idx_audit_org ON audit_logs(organization_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_sos_events_alert ON sos_alert_events(sos_alert_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_osint_sources_type ON osint_sources(source_type, enabled);
    CREATE INDEX IF NOT EXISTS idx_osint_watchlists_enabled ON osint_watchlists(enabled);
    CREATE INDEX IF NOT EXISTS idx_osint_entities_item ON osint_entities(source_item_id);
    CREATE INDEX IF NOT EXISTS idx_osint_entities_value ON osint_entities(entity_type, value);
    CREATE INDEX IF NOT EXISTS idx_osint_alerts_status ON osint_alerts(status, matched_at DESC);
    CREATE INDEX IF NOT EXISTS idx_geofences_scope ON geofences(organization_id, unit_id, active);
    CREATE INDEX IF NOT EXISTS idx_geofence_assignments_asset ON geofence_assignments(asset_type, asset_id);
    CREATE INDEX IF NOT EXISTS idx_operational_alerts_scope ON operational_alerts(organization_id, unit_id, triggered_at DESC);
    CREATE INDEX IF NOT EXISTS idx_operational_alert_events_alert ON operational_alert_events(alert_id, created_at);
  `);

  // Add new columns if they don't exist (idempotent migration)
  try {
    await pool.query(`
      ALTER TABLE incidents ADD COLUMN IF NOT EXISTS report_count INTEGER DEFAULT 1;
      ALTER TABLE incidents ADD COLUMN IF NOT EXISTS sources TEXT DEFAULT '[]';
      ALTER TABLE incidents ADD COLUMN IF NOT EXISTS summary TEXT;
      ALTER TABLE incidents ADD COLUMN IF NOT EXISTS confidence_score INTEGER DEFAULT 0;
      ALTER TABLE incidents ADD COLUMN IF NOT EXISTS confidence_reason TEXT;
      ALTER TABLE incidents ADD COLUMN IF NOT EXISTS confidence_breakdown JSONB DEFAULT '{}'::jsonb;
      ALTER TABLE incidents ADD COLUMN IF NOT EXISTS approval_status TEXT DEFAULT 'legacy';
      ALTER TABLE incidents ADD COLUMN IF NOT EXISTS approved_by INTEGER REFERENCES users(id) ON DELETE SET NULL;
      ALTER TABLE incidents ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ;
      ALTER TABLE source_items ADD COLUMN IF NOT EXISTS analyst_note TEXT;
      ALTER TABLE source_items ADD COLUMN IF NOT EXISTS reviewed_by INTEGER REFERENCES users(id) ON DELETE SET NULL;
      ALTER TABLE source_items ADD COLUMN IF NOT EXISTS reviewed_at TIMESTAMPTZ;
      ALTER TABLE source_items ADD COLUMN IF NOT EXISTS confidence_score INTEGER DEFAULT 0;
      ALTER TABLE source_items ADD COLUMN IF NOT EXISTS confidence_reason TEXT;
      ALTER TABLE source_items ADD COLUMN IF NOT EXISTS confidence_breakdown JSONB DEFAULT '{}'::jsonb;
      ALTER TABLE source_items ADD COLUMN IF NOT EXISTS source_family TEXT;
      ALTER TABLE source_items ADD COLUMN IF NOT EXISTS event_type TEXT;
      ALTER TABLE source_items ADD COLUMN IF NOT EXISTS event_date DATE;
      ALTER TABLE source_items ADD COLUMN IF NOT EXISTS event_date_confirmed BOOLEAN DEFAULT false;
      ALTER TABLE source_items ADD COLUMN IF NOT EXISTS event_state TEXT;
      ALTER TABLE source_items ADD COLUMN IF NOT EXISTS event_location TEXT;
      ALTER TABLE source_items ADD COLUMN IF NOT EXISTS event_lat REAL;
      ALTER TABLE source_items ADD COLUMN IF NOT EXISTS event_lon REAL;
      ALTER TABLE source_items ADD COLUMN IF NOT EXISTS verification_status TEXT DEFAULT 'unavailable';
      CREATE INDEX IF NOT EXISTS idx_source_items_event_match
        ON source_items(event_date, event_state, event_type);
      CREATE INDEX IF NOT EXISTS idx_source_items_family
        ON source_items(source_family);
      ALTER TABLE source_items ADD COLUMN IF NOT EXISTS classification_error TEXT;
      ALTER TABLE source_items ADD COLUMN IF NOT EXISTS classification_attempted_at TIMESTAMPTZ;
      ALTER TABLE source_items ADD COLUMN IF NOT EXISTS organization_id INTEGER REFERENCES organizations(id) ON DELETE SET NULL;
      ALTER TABLE osint_watchlists ADD COLUMN IF NOT EXISTS rule_type TEXT DEFAULT 'all_terms';
      ALTER TABLE osint_watchlists ADD COLUMN IF NOT EXISTS min_confidence INTEGER DEFAULT 0;
      ALTER TABLE osint_watchlists ADD COLUMN IF NOT EXISTS window_hours INTEGER DEFAULT 24;
      ALTER TABLE osint_alerts ADD COLUMN IF NOT EXISTS score INTEGER DEFAULT 0;
      ALTER TABLE osint_alerts ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW();
      ALTER TABLE devices ADD COLUMN IF NOT EXISTS organization_id INTEGER;
      ALTER TABLE devices ADD COLUMN IF NOT EXISTS unit_id INTEGER;
      ALTER TABLE devices ADD COLUMN IF NOT EXISTS imei TEXT;
      ALTER TABLE organization_memberships ADD COLUMN IF NOT EXISTS unit_id INTEGER;
      ALTER TABLE organization_memberships ADD COLUMN IF NOT EXISTS scope_level TEXT NOT NULL DEFAULT 'organization';
      ALTER TABLE users ADD COLUMN IF NOT EXISTS must_change_password BOOLEAN NOT NULL DEFAULT false;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS sessions_valid_after TIMESTAMPTZ;
      ALTER TABLE organization_units ALTER COLUMN type DROP NOT NULL;
      ALTER TABLE organization_units ALTER COLUMN type DROP DEFAULT;
      ALTER TABLE organizations ADD COLUMN IF NOT EXISTS pocstars_company_id TEXT;
      -- Concurrent audio sessions this tenant may hold, plus the seats reserved
      -- for platform operators so our monitoring never consumes theirs.
      -- devices.organization_id had no foreign key, so deleting an organization
      -- left its radios pointing at a row that no longer existed: invisible to
      -- every tenant and not in the unallocated pool either. SET NULL returns
      -- them to the pool, which is what "platform allocates" means anyway.
      UPDATE devices SET organization_id = NULL
       WHERE organization_id IS NOT NULL
         AND organization_id NOT IN (SELECT id FROM organizations);
      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM information_schema.table_constraints
           WHERE constraint_name = 'devices_organization_id_fkey'
        ) THEN
          ALTER TABLE devices
            ADD CONSTRAINT devices_organization_id_fkey
            FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE SET NULL;
        END IF;
      END $$;
      ALTER TABLE organizations ADD COLUMN IF NOT EXISTS radio_seats INTEGER NOT NULL DEFAULT 2;
      ALTER TABLE organizations ADD COLUMN IF NOT EXISTS platform_radio_seats INTEGER NOT NULL DEFAULT 1;
      ALTER TABLE organizations ADD COLUMN IF NOT EXISTS modules TEXT[] NOT NULL DEFAULT ARRAY['radio', 'vehicle', 'drone', 'osint', 'geofence'];
      ALTER TABLE organizations ALTER COLUMN modules SET DEFAULT ARRAY['radio', 'vehicle', 'drone', 'osint', 'geofence'];
      CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
      DO $$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM schema_migrations WHERE name = 'organization-geofence-module') THEN
          UPDATE organizations
             SET modules = array_append(COALESCE(modules, ARRAY[]::TEXT[]), 'geofence')
           WHERE NOT ('geofence' = ANY(COALESCE(modules, ARRAY[]::TEXT[])));
          INSERT INTO schema_migrations (name) VALUES ('organization-geofence-module');
        END IF;
      END $$;
      -- Vehicles split out of Radio. Anyone who could see vehicle radios
      -- under Radio keeps them, so nothing disappears on the day it ships.
      DO $$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM schema_migrations WHERE name = 'organization-vehicle-module') THEN
          UPDATE organizations
             SET modules = array_append(modules, 'vehicle')
           WHERE 'radio' = ANY(COALESCE(modules, ARRAY[]::TEXT[]))
             AND NOT ('vehicle' = ANY(modules));
          INSERT INTO schema_migrations (name) VALUES ('organization-vehicle-module');
        END IF;
      END $$;
      ALTER TABLE organizations ADD COLUMN IF NOT EXISTS pocstars_company_name TEXT;
      ALTER TABLE organizations ADD COLUMN IF NOT EXISTS pocstars_dispatcher_uid TEXT;
      ALTER TABLE organizations ADD COLUMN IF NOT EXISTS pocstars_last_sync_at TIMESTAMPTZ;
      ALTER TABLE organizations ADD COLUMN IF NOT EXISTS pocstars_last_sync_summary JSONB;
      ALTER TABLE organization_units ADD COLUMN IF NOT EXISTS pocstars_group_id TEXT;
      ALTER TABLE organization_units ADD COLUMN IF NOT EXISTS pocstars_group_name TEXT;
      ALTER TABLE devices ADD COLUMN IF NOT EXISTS pocstars_managed BOOLEAN NOT NULL DEFAULT false;
      ALTER TABLE devices ADD COLUMN IF NOT EXISTS pocstars_online BOOLEAN;
      ALTER TABLE devices ADD COLUMN IF NOT EXISTS pocstars_last_seen_at TIMESTAMPTZ;
      -- Online has two sources now. pocstars_watcher_online is what the tk4849
      -- presence watcher last said (NULL when it is not watching the radio);
      -- heartbeat_at is the handset's own status report, about every 15 s.
      -- pocstars_online stays the combined answer every screen reads. The
      -- watcher's view starts as today's answer, once, when the column appears.
      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM information_schema.columns
           WHERE table_name = 'devices' AND column_name = 'pocstars_watcher_online'
        ) THEN
          ALTER TABLE devices ADD COLUMN pocstars_watcher_online BOOLEAN;
          UPDATE devices SET pocstars_watcher_online = pocstars_online WHERE pocstars_managed;
        END IF;
      END $$;
      ALTER TABLE devices ADD COLUMN IF NOT EXISTS heartbeat_at TIMESTAMPTZ;
      ALTER TABLE devices ADD COLUMN IF NOT EXISTS battery_level SMALLINT;
      ALTER TABLE devices ADD COLUMN IF NOT EXISTS signal_level SMALLINT;
      -- Off: the company's tk4849 watcher is not signed in, and its radios'
      -- online status comes from heartbeats alone.
      ALTER TABLE organizations ADD COLUMN IF NOT EXISTS presence_watcher_enabled BOOLEAN NOT NULL DEFAULT true;
      ALTER TABLE devices ADD COLUMN IF NOT EXISTS pocstars_source_dispatcher_uid TEXT;
      ALTER TABLE pocstars_groups ADD COLUMN IF NOT EXISTS company_id TEXT;
      -- One talk group is one channel. Claiming used to be a deliberate act
      -- rare enough for a race not to matter; the sync now claims on every
      -- cycle, so a manual claim landing mid-sync could leave two rows for
      -- one group and radios following whichever was read first.
      CREATE UNIQUE INDEX IF NOT EXISTS channels_pocstars_group_id_key
        ON channels(pocstars_group_id) WHERE pocstars_group_id IS NOT NULL;
      -- The vendor company a radio belongs to. Group membership was the only
      -- handle on ownership before companies were imported, which left a radio
      -- in no group unattributable however well we knew its company.
      ALTER TABLE devices ADD COLUMN IF NOT EXISTS pocstars_company_id TEXT;
      -- Where a handset went when the vendor re-registered it under a new uid.
      -- The row is kept rather than deleted: its locations, recordings and SOS
      -- history all key on the old device_id and are still true of that period.
      ALTER TABLE devices ADD COLUMN IF NOT EXISTS pocstars_superseded_by TEXT;
      -- When the inventory sync stopped finding this radio on the network. A
      -- managed radio that vanishes is not the same thing as one that is
      -- switched off, and the console used to show them identically - so an
      -- orphan looked like a working handset somebody ought to re-save, which
      -- is exactly what operators did, fighting the sync in a loop. Set on the
      -- first sync that misses it, cleared the moment it is seen again.
      ALTER TABLE devices ADD COLUMN IF NOT EXISTS pocstars_missing_since TIMESTAMPTZ;
      -- The inventory sync used to file the vendor account in the IMEI column
      -- unconditionally, but 174 of this install's radios are smartphone app
      -- accounts shaped pttN@REALM.TSY. Those are not IMEIs and must not be
      -- matched on as though an operator could read one off a handset.
      UPDATE devices SET imei = NULL
       WHERE imei IS NOT NULL AND imei !~ '^[0-9]{14,16}$';
      -- Defensive: an IMEI identifies one handset, so a duplicate is a
      -- re-registration nobody reconciled. Keep it on the most recently seen
      -- row - the live handset - and clear the rest, so the index below can be
      -- created on an install that already carries one.
      UPDATE devices SET imei = NULL
       WHERE imei IS NOT NULL
         AND device_id NOT IN (
           SELECT DISTINCT ON (imei) device_id FROM devices
            WHERE imei IS NOT NULL
            ORDER BY imei, pocstars_last_seen_at DESC NULLS LAST, created_at DESC
         );
      CREATE UNIQUE INDEX IF NOT EXISTS uq_devices_imei
        ON devices(imei) WHERE imei IS NOT NULL;
      -- Set once, when a company is first imported, so a later rename in MOMAS
      -- is never mistaken for a hand-created organization.
      ALTER TABLE organizations ADD COLUMN IF NOT EXISTS pocstars_imported_at TIMESTAMPTZ;
      CREATE INDEX IF NOT EXISTS idx_devices_pocstars_company
        ON devices(pocstars_company_id);
      CREATE UNIQUE INDEX IF NOT EXISTS uq_organizations_pocstars_company
        ON organizations(pocstars_company_id)
        WHERE pocstars_company_id IS NOT NULL;
      CREATE UNIQUE INDEX IF NOT EXISTS uq_units_pocstars_group
        ON organization_units(pocstars_group_id)
        WHERE pocstars_group_id IS NOT NULL;
      CREATE UNIQUE INDEX IF NOT EXISTS uq_organizations_pocstars_dispatcher
        ON organizations(pocstars_dispatcher_uid)
        WHERE pocstars_dispatcher_uid IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_pocstars_membership_group
        ON pocstars_radio_group_memberships(group_id);
      CREATE UNIQUE INDEX IF NOT EXISTS uq_channels_pocstars_group
        ON channels(pocstars_group_id)
        WHERE pocstars_group_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_channels_organization
        ON channels(organization_id);
      UPDATE devices SET operator = NULL
       WHERE pocstars_managed = true AND operator IS NOT NULL AND operator = name;
      -- Units used to double as channels; move any existing vendor mapping onto
      -- a channel row so the tenant UI never has to show a vendor group id.
      INSERT INTO channels (organization_id, unit_id, name, pocstars_group_id)
      SELECT ou.organization_id, ou.id,
             COALESCE(ou.pocstars_group_name, ou.name),
             ou.pocstars_group_id
        FROM organization_units ou
       WHERE ou.pocstars_group_id IS NOT NULL
         AND NOT EXISTS (
           SELECT 1 FROM channels c WHERE c.pocstars_group_id = ou.pocstars_group_id
         );
      CREATE INDEX IF NOT EXISTS idx_devices_org ON devices(organization_id);
      CREATE INDEX IF NOT EXISTS idx_devices_unit ON devices(unit_id);
      CREATE INDEX IF NOT EXISTS idx_source_items_created ON source_items(created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_source_items_org ON source_items(organization_id);
    `);
  } catch (err) {
    console.warn("[DB] Column migration note:", err.message);
  }

  // The incident list counts evidence per incident on every map refresh. Kept
  // apart from the block above so a failed column migration cannot skip it.
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_source_items_incident
      ON source_items(incident_id) WHERE incident_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_incidents_date_id ON incidents(date DESC, id DESC);
  `).catch((err) => console.warn("[DB] Incident index note:", err.message));

  try {
    await pool.query(`
      ALTER TABLE sos_alerts ADD COLUMN IF NOT EXISTS acknowledged_at TIMESTAMPTZ;
      ALTER TABLE sos_alerts ADD COLUMN IF NOT EXISTS organization_id INTEGER REFERENCES organizations(id) ON DELETE SET NULL;
      ALTER TABLE sos_alerts ADD COLUMN IF NOT EXISTS unit_id INTEGER REFERENCES organization_units(id) ON DELETE SET NULL;
      ALTER TABLE sos_alerts ADD COLUMN IF NOT EXISTS pocstars_group_id TEXT;
      ALTER TABLE sos_alerts ADD COLUMN IF NOT EXISTS pocstars_group_name TEXT;
      ALTER TABLE sos_alerts ADD COLUMN IF NOT EXISTS upstream_status INTEGER;
      ALTER TABLE sos_alerts ADD COLUMN IF NOT EXISTS sync_status TEXT NOT NULL DEFAULT 'synced';
      ALTER TABLE sos_alerts ADD COLUMN IF NOT EXISTS last_sync_error TEXT;
      ALTER TABLE sos_alerts ADD COLUMN IF NOT EXISTS sync_attempts INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE sos_alerts ADD COLUMN IF NOT EXISTS acknowledged_by INTEGER REFERENCES users(id) ON DELETE SET NULL;
      ALTER TABLE sos_alerts ADD COLUMN IF NOT EXISTS resolved_by INTEGER REFERENCES users(id) ON DELETE SET NULL;
      ALTER TABLE sos_alerts ADD COLUMN IF NOT EXISTS resolution_note TEXT;
      ALTER TABLE sos_alerts ADD COLUMN IF NOT EXISTS upstream_processed_at TIMESTAMPTZ;
      ALTER TABLE sos_alerts ADD COLUMN IF NOT EXISTS upstream_closed_at TIMESTAMPTZ;
      ALTER TABLE sos_alerts ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
      -- The console is EPAIL Intelligence; older upstream-resolved alarms
      -- carried the sister company's name in their note. Matches nothing once run.
      UPDATE sos_alerts SET resolution_note='Resolved on the radio network outside EPAIL Intelligence.'
       WHERE resolution_note='Resolved on the radio network outside MOMAS.';
      UPDATE sos_alert_events SET note='Resolved on the radio network outside EPAIL Intelligence.'
       WHERE note='Resolved on the radio network outside MOMAS.';
      ALTER TABLE sos_alerts ADD COLUMN IF NOT EXISTS scope_captured_at TIMESTAMPTZ;
      CREATE INDEX IF NOT EXISTS idx_sos_org ON sos_alerts(organization_id, triggered_at DESC);
      CREATE INDEX IF NOT EXISTS idx_sos_unit ON sos_alerts(unit_id, triggered_at DESC);
      CREATE INDEX IF NOT EXISTS idx_sos_sync_status ON sos_alerts(sync_status);
      UPDATE sos_alerts s
         SET organization_id = COALESCE(s.organization_id, d.organization_id),
             unit_id = COALESCE(s.unit_id, d.unit_id),
             scope_captured_at = NOW()
        FROM devices d
       WHERE d.device_id = s.device_id
         AND s.scope_captured_at IS NULL;
      UPDATE sos_alerts
         SET scope_captured_at = NOW()
       WHERE scope_captured_at IS NULL;
      ALTER TABLE sos_alerts ALTER COLUMN scope_captured_at SET DEFAULT NOW();
    `);
  } catch (err) {
    console.warn("[DB] SOS migration note:", err.message);
  }

  // Measurement for the platform stats page. received_via says which path
  // delivered an alarm first (bridge push or the poll); consoles_at_receipt is
  // how many open consoles it was sent to at that moment - zero means the alarm
  // was stored but nobody was looking. platform_metrics holds hourly counts
  // (see metrics.ts) and security_events the detail behind rejected requests.
  try {
    await pool.query(`
      ALTER TABLE sos_alerts ADD COLUMN IF NOT EXISTS received_via TEXT;
      ALTER TABLE sos_alerts ADD COLUMN IF NOT EXISTS consoles_at_receipt INTEGER;
      CREATE INDEX IF NOT EXISTS idx_sos_created ON sos_alerts(created_at);
      CREATE INDEX IF NOT EXISTS idx_sos_events_created ON sos_alert_events(created_at);
      CREATE INDEX IF NOT EXISTS idx_scrape_logs_created ON scrape_logs(created_at);
      CREATE TABLE IF NOT EXISTS platform_metrics (
        bucket   TIMESTAMPTZ NOT NULL,
        key      TEXT NOT NULL,
        count    BIGINT NOT NULL DEFAULT 0,
        total_ms BIGINT NOT NULL DEFAULT 0,
        PRIMARY KEY (bucket, key)
      );
      CREATE TABLE IF NOT EXISTS security_events (
        id         BIGSERIAL PRIMARY KEY,
        type       TEXT NOT NULL,
        ip         TEXT,
        email      TEXT,
        path       TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_security_events_created ON security_events(created_at);
    `);
  } catch (err) {
    console.warn("[DB] Stats migration note:", err.message);
  }

  // Geofences split into zones and rules. A zone (the geofences row) is only a
  // place; a rule says who it watches, whether leaving or entering alarms, and
  // how loud. Each old fence becomes one "must stay inside" rule per asset it
  // watched, at red, because a breach rang the full siren before this change.
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS geofence_rules (
        id                     BIGSERIAL PRIMARY KEY,
        geofence_id            INTEGER NOT NULL REFERENCES geofences(id) ON DELETE CASCADE,
        organization_id        INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
        target_type            TEXT NOT NULL CHECK (target_type IN ('radio', 'drone', 'unit', 'channel')),
        target_id              TEXT NOT NULL,
        trigger                TEXT NOT NULL CHECK (trigger IN ('exit', 'enter')),
        level                  TEXT NOT NULL CHECK (level IN ('red', 'amber', 'yellow')),
        buffer_m               REAL NOT NULL DEFAULT 30,
        confirmations_required INTEGER NOT NULL DEFAULT 1,
        active                 BOOLEAN NOT NULL DEFAULT true,
        created_by             INTEGER REFERENCES users(id) ON DELETE SET NULL,
        created_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (geofence_id, target_type, target_id, trigger, level)
      );
      CREATE INDEX IF NOT EXISTS idx_geofence_rules_org ON geofence_rules(organization_id, active);

      -- One row per rule and asset. A unit or channel rule watches many assets.
      CREATE TABLE IF NOT EXISTS geofence_rule_states (
        rule_id          BIGINT NOT NULL REFERENCES geofence_rules(id) ON DELETE CASCADE,
        asset_type       TEXT NOT NULL,
        asset_id         TEXT NOT NULL,
        in_breach        BOOLEAN NOT NULL DEFAULT false,
        breach_count     INTEGER NOT NULL DEFAULT 0,
        last_lat         DOUBLE PRECISION,
        last_lon         DOUBLE PRECISION,
        last_observed_at TIMESTAMPTZ,
        updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (rule_id, asset_type, asset_id)
      );

      ALTER TABLE operational_alerts ADD COLUMN IF NOT EXISTS rule_id BIGINT REFERENCES geofence_rules(id) ON DELETE SET NULL;
      ALTER TABLE operational_alerts ADD COLUMN IF NOT EXISTS trigger TEXT NOT NULL DEFAULT 'exit';
      ALTER TABLE operational_alerts ADD COLUMN IF NOT EXISTS level TEXT NOT NULL DEFAULT 'red';
      ALTER TABLE geofence_assignments ADD COLUMN IF NOT EXISTS migrated_at TIMESTAMPTZ;

      -- Alarm steps: one radio may have an amber and a red rule on the same
      -- direction, so the level is part of what makes a rule unique.
      DO $$
      DECLARE old_name TEXT;
      BEGIN
        SELECT c.conname INTO old_name
          FROM pg_constraint c
         WHERE c.conrelid = 'geofence_rules'::regclass AND c.contype = 'u'
           AND (SELECT array_agg(a.attname::text ORDER BY a.attname)
                  FROM pg_attribute a
                 WHERE a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey))
               = ARRAY['geofence_id','target_id','target_type','trigger'];
        IF old_name IS NOT NULL THEN
          EXECUTE format('ALTER TABLE geofence_rules DROP CONSTRAINT %I', old_name);
        END IF;
      END $$;
      -- One reading past a line is enough by default; a rule can ask for more.
      ALTER TABLE geofence_rules ALTER COLUMN confirmations_required SET DEFAULT 1;
      CREATE UNIQUE INDEX IF NOT EXISTS uq_geofence_rule_step
        ON geofence_rules(geofence_id, target_type, target_id, trigger, level);
    `);

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`
        INSERT INTO geofence_rules
          (geofence_id, organization_id, target_type, target_id, trigger, level,
           buffer_m, confirmations_required, active, created_by)
        SELECT g.id, g.organization_id, ga.asset_type, ga.asset_id, 'exit', 'red',
               g.buffer_m, g.confirmations_required, g.active, g.created_by
          FROM geofence_assignments ga
          JOIN geofences g ON g.id = ga.geofence_id
         WHERE ga.migrated_at IS NULL
        ON CONFLICT DO NOTHING
      `);
      await client.query(`
        INSERT INTO geofence_rule_states
          (rule_id, asset_type, asset_id, in_breach, breach_count, last_lat, last_lon, last_observed_at)
        SELECT r.id, ga.asset_type, ga.asset_id, s.is_outside, s.outside_count,
               s.last_lat, s.last_lon, s.last_observed_at
          FROM geofence_assignments ga
          JOIN geofence_states s ON s.assignment_id = ga.id
          JOIN geofence_rules r ON r.geofence_id = ga.geofence_id AND r.target_type = ga.asset_type
                               AND r.target_id = ga.asset_id AND r.trigger = 'exit'
         WHERE ga.migrated_at IS NULL
        ON CONFLICT DO NOTHING
      `);
      await client.query(`
        UPDATE operational_alerts a SET rule_id = r.id
          FROM geofence_rules r
         WHERE a.rule_id IS NULL AND a.geofence_id = r.geofence_id
           AND r.target_type = a.asset_type AND r.target_id = a.asset_id AND r.trigger = 'exit'
      `);
      await client.query("UPDATE geofence_assignments SET migrated_at = NOW() WHERE migrated_at IS NULL");
      // Zones no longer switch monitoring on and off; each rule does.
      await client.query("UPDATE geofences SET active = true WHERE active = false");
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }

    // One open alarm per rule and asset. The old index was per fence, which
    // would stop a red and an amber rule on the same zone both firing.
    await pool.query(`
      DROP INDEX IF EXISTS uq_active_geofence_alert;
      CREATE UNIQUE INDEX IF NOT EXISTS uq_active_rule_alert
        ON operational_alerts(rule_id, asset_type, asset_id)
        WHERE status < 2 AND returned_at IS NULL AND rule_id IS NOT NULL;
    `);
  } catch (err) {
    console.warn("[DB] Geofence rule migration note:", err.message);
  }

  // Sign-in security for lost or captured phones (security/*.ts).
  //   user_devices: each browser a person signs in from, keyed by a random id
  //     the browser keeps (stored hashed). An admin approves or blocks them.
  //   user_sessions: each sign-in, so one can be ended from anywhere.
  //   security_policy: the platform's rules (platform_settings) and each
  //     organization's own, which may only be stricter.
  //   operational_alerts gains person alarms (panic sign-in, lost phone,
  //   unusual place); a platform staff member has no organization.
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS user_devices (
        id              BIGSERIAL PRIMARY KEY,
        user_id         INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        device_key_hash TEXT NOT NULL,
        label           TEXT,
        is_phone        BOOLEAN NOT NULL DEFAULT false,
        status          TEXT NOT NULL DEFAULT 'approved' CHECK (status IN ('pending', 'approved', 'blocked')),
        first_seen_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        last_seen_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        decided_by      INTEGER REFERENCES users(id) ON DELETE SET NULL,
        decided_at      TIMESTAMPTZ,
        UNIQUE (user_id, device_key_hash)
      );
      CREATE TABLE IF NOT EXISTS user_sessions (
        id             TEXT PRIMARY KEY,
        user_id        INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        device_id      BIGINT REFERENCES user_devices(id) ON DELETE SET NULL,
        label          TEXT,
        is_phone       BOOLEAN NOT NULL DEFAULT false,
        ip             TEXT,
        lat            DOUBLE PRECISION,
        lon            DOUBLE PRECISION,
        duress         BOOLEAN NOT NULL DEFAULT false,
        created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        last_seen_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        last_active_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        locked_at      TIMESTAMPTZ,
        pin_failures   INTEGER NOT NULL DEFAULT 0,
        ended_at       TIMESTAMPTZ,
        end_reason     TEXT,
        ended_by       INTEGER REFERENCES users(id) ON DELETE SET NULL
      );
      CREATE INDEX IF NOT EXISTS idx_user_sessions_user ON user_sessions(user_id, ended_at);
      CREATE TABLE IF NOT EXISTS platform_settings (
        key        TEXT PRIMARY KEY,
        value      JSONB NOT NULL,
        updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      ALTER TABLE organizations ADD COLUMN IF NOT EXISTS security_policy JSONB NOT NULL DEFAULT '{}'::jsonb;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS phone_allowed BOOLEAN NOT NULL DEFAULT true;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS app_pin_hash TEXT;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS duress_password_hash TEXT;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS duress_pin_hash TEXT;
      ALTER TABLE operational_alerts ALTER COLUMN organization_id DROP NOT NULL;
      ALTER TABLE operational_alerts DROP CONSTRAINT IF EXISTS operational_alerts_asset_type_check;
      ALTER TABLE operational_alerts ADD CONSTRAINT operational_alerts_asset_type_check
        CHECK (asset_type IN ('radio', 'drone', 'user'));
    `);
  } catch (err) {
    console.warn("[DB] Sign-in security migration note:", err.message);
  }

  console.log("[DB] PostgreSQL schema ready");

  await bootstrapPlatformAdmin();
}

// ── Queries ───────────────────────────────────────────────────────────────────

/** Insert one incident. Returns the inserted row, or null on duplicate. */
async function insertIncident(p) {
  const family = sourceFamily(p);
  const verificationStatus = p.verification_status || (p.verified ? "structured" : "unavailable");
  const eventDateConfirmed = p.event_date_confirmed === true || verificationStatus === "structured";
  const sourceItem = await upsertSourceItem({
    external_id: p.source_item_external_id || p.external_id,
    source_type: p.source_type,
    source: p.source,
    title: p.title,
    description: p.description,
    source_url: p.source_url,
    published_at: p.published_at || p.date,
    raw: {},
    status: "pending",
  });

  const { rows: configuredRows } = await queryWithRetry(
    `SELECT reliability_score
       FROM osint_sources
      WHERE enabled = TRUE
        AND source_type = $1
        AND (LOWER(name) = LOWER($2) OR locator = $3)
      ORDER BY reliability_score DESC
      LIMIT 1`,
    [p.source_type || "", p.source || "", p.source_url || ""],
  );
  const baseReliability = sourceReliability({
    ...p,
    source_reliability: configuredRows[0]?.reliability_score,
  });
  const { rows: historyRows } = await queryWithRetry(
    `SELECT COUNT(*)::int AS resolved,
            COUNT(*) FILTER (WHERE status IN ('incident', 'merged', 'linked'))::int AS approved
       FROM source_items
      WHERE source_family = $1
        AND reviewed_by IS NOT NULL
        AND status IN ('incident', 'merged', 'linked', 'dismissed', 'non_incident')`,
    [family],
  );
  const resolvedHistory = Number(historyRows[0]?.resolved || 0);
  const effectiveReliability = resolvedHistory
    ? Math.round((baseReliability * 5 + Number(historyRows[0]?.approved || 0) * 100) / (5 + resolvedHistory))
    : baseReliability;

  await queryWithRetry(
    `UPDATE source_items
        SET source_family = $2,
            event_type = $3,
            event_date = $4::DATE,
            event_date_confirmed = $5,
            event_state = $6,
            event_location = $7,
            event_lat = $8,
            event_lon = $9,
            verification_status = $10,
            classification_attempted_at = NOW(),
            updated_at = NOW()
      WHERE id = $1`,
    [
      sourceItem.id,
      family,
      p.type,
      p.date,
      eventDateConfirmed,
      p.state,
      p.claimed_location || p.location,
      p.lat,
      p.lon,
      verificationStatus,
    ],
  );

  // Reports of the same event from other outlets. The search is wide on
  // purpose - the same state, a week either side - and describeSameEvent
  // (osint/corroboration.ts) decides. A backfill passes assessed_at to judge a
  // report as of when it arrived, with only the reports that existed then.
  const assessedAt = p.assessed_at ? new Date(p.assessed_at) : new Date();
  const eventState = stateOf(p);
  const { rows: nearby } = eventState
    ? await queryWithRetry(
        `SELECT * FROM source_items
          WHERE id <> $1
            AND event_date BETWEEN COALESCE($2::DATE, $4::DATE) - INTERVAL '7 days'
                               AND COALESCE($2::DATE, $4::DATE) + INTERVAL '7 days'
            AND (LOWER(event_state) LIKE $3 || '%' OR COALESCE(event_state, '') = '')
            AND status NOT IN ('dismissed', 'non_incident')
            AND created_at <= $4
          ORDER BY created_at DESC
          LIMIT 200`,
        [sourceItem.id, p.date || null, eventState, assessedAt],
      )
    : { rows: [] };
  const candidate = { ...p, content_text: sourceItem.content_text };
  const dbCorroborators = nearby.filter((item) => describeSameEvent(candidate, reportAsCandidate(item)));
  const corroborators = [
    ...dbCorroborators.map(reportAsCandidate),
    ...(Array.isArray(p.corroborating_sources) ? p.corroborating_sources : []),
  ];
  const assessment = assessIncidentCandidate({
    ...p,
    source_reliability: effectiveReliability,
    verification_status: verificationStatus,
    event_date_confirmed: eventDateConfirmed,
  }, corroborators, assessedAt);

  // The classifier's answer is kept with the report, so it can be published
  // later without classifying it again - when a second outlet finally
  // corroborates it, for instance.
  const classification = {
    external_id: p.external_id,
    title: p.title,
    description: p.description,
    date: p.date,
    location: p.location,
    claimed_location: p.claimed_location || null,
    state: p.state,
    lat: p.lat,
    lon: p.lon,
    type: p.type,
    severity: p.severity,
    fatalities: p.fatalities,
    victims: p.victims,
    source: p.source,
    source_url: p.source_url,
    source_type: p.source_type,
    published_at: p.published_at || null,
    event_date_confirmed: eventDateConfirmed,
    verification_status: verificationStatus,
    source_reliability: effectiveReliability,
  };
  await queryWithRetry(
    `UPDATE source_items
        SET confidence_score = $2,
            confidence_reason = $3,
            confidence_breakdown = $4::jsonb,
            source_family = $5,
            status = CASE WHEN $6 THEN 'needs_review' ELSE status END,
            processed_at = CASE WHEN $6 THEN NOW() ELSE processed_at END,
            raw = COALESCE(raw, '{}'::jsonb) || jsonb_build_object('classification', $7::jsonb),
            updated_at = NOW()
      WHERE id = $1`,
    [
      sourceItem.id,
      assessment.score,
      assessment.reason,
      JSON.stringify(assessment.breakdown),
      assessment.sourceFamily,
      assessment.requiresHumanApproval,
      JSON.stringify(classification),
    ],
  );

  // Another outlet's report of this event is already an incident: this one is
  // more evidence for it, not a second incident.
  const published = dbCorroborators.find((item) => item.incident_id);
  if (published) {
    const incident = await attachReportToIncident(sourceItem.id, published.incident_id, {
      source: p.source,
      source_url: p.source_url,
      fatalities: p.fatalities,
      victims: p.victims,
      verification_status: verificationStatus,
    });
    if (incident) return { ...incident, linked: true };
  }

  const humanApproved = p.approval_status === "human_approved";
  if (assessment.score < AUTO_APPROVAL_THRESHOLD && !humanApproved) {
    // Not enough on its own, but it may be the second source an earlier
    // report was waiting for.
    await promoteCorroboratedReport({ ...candidate, id: sourceItem.id, created_at: assessedAt }, dbCorroborators, assessedAt);
    return null;
  }

  return publishIncident(p, assessment, sourceItem.id, dbCorroborators.map((item) => item.id), humanApproved);
}

/** A stored report in the shape the scoring and matching code reads. */
function reportAsCandidate(item) {
  return {
    ...item,
    date: item.event_date?.toISOString?.().slice(0, 10) || item.event_date,
    state: item.event_state,
    lat: item.event_lat,
    lon: item.event_lon,
    claimed_location: item.event_location,
    type: item.event_type,
  };
}

/** Insert an incident from a report and attach the reports that corroborate it. */
async function publishIncident(p, assessment, sourceItemId, linkedIds, humanApproved) {
  const result = await queryWithRetry(
    `
    INSERT INTO incidents
      (external_id, title, description, date, location, state, lat, lon,
       type, severity, fatalities, victims, source, source_url, source_type, verified,
       confidence_score, confidence_reason, confidence_breakdown,
       approval_status, approved_by, approved_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,NOW())
    ON CONFLICT (external_id) DO NOTHING
    RETURNING *
  `,
    [
      p.external_id,
      p.title,
      p.description,
      p.date,
      p.location,
      p.state,
      p.lat,
      p.lon,
      p.type,
      p.severity,
      p.fatalities,
      p.victims,
      p.source,
      p.source_url,
      p.source_type,
      1,
      assessment.score,
      assessment.reason,
      JSON.stringify(assessment.breakdown),
      humanApproved ? "human_approved" : "auto_approved",
      p.approved_by || null,
    ],
  );
  const row = result.rows[0] || null;
  if (row) {
    await queryWithRetry(
      `UPDATE source_items
          SET incident_id = $2,
              status = CASE WHEN id = $1 THEN 'incident' ELSE 'linked' END,
              processed_at = NOW(),
              updated_at = NOW()
        WHERE id = $1 OR id = ANY($3::int[])`,
      [sourceItemId, row.id, linkedIds],
    );
    await createAuditLog({
      organization_id: null,
      actor_user_id: p.approved_by || null,
      action: humanApproved ? "osint.human_approved" : "osint.auto_approved",
      target_type: "incident",
      target_id: row.id,
      metadata: {
        evidence_score: assessment.score,
        independent_sources: assessment.breakdown.independent_sources,
        source_families: assessment.breakdown.source_families,
      },
    }).catch(() => null);
    bus.emit("incident:new", row);
  }
  return row;
}

/** Attach a report to an incident another outlet's report already created. */
async function attachReportToIncident(sourceItemId, incidentId, report) {
  await queryWithRetry(
    `UPDATE source_items
        SET incident_id = $2, status = 'linked', processed_at = NOW(), updated_at = NOW()
      WHERE id = $1`,
    [sourceItemId, incidentId],
  );
  await mergeIntoIncident(incidentId, report);
  return refreshIncidentConfidence(incidentId);
}

/**
 * A new report that cannot publish on its own may complete an earlier one:
 * the earlier report had everything but a second outlet, and now has it. The
 * earlier report is re-scored with the newcomer as corroboration, and the
 * first that clears the bar is published from its stored classification.
 */
async function promoteCorroboratedReport(newReport, matches, assessedAt) {
  for (const earlier of matches) {
    const stored = earlier.raw?.classification;
    if (earlier.status !== "needs_review" || earlier.incident_id || !stored) continue;
    const earlierCandidate = reportAsCandidate(earlier);
    const support = [newReport, ...matches.filter((item) => item.id !== earlier.id).map(reportAsCandidate)]
      .filter((other) => describeSameEvent(earlierCandidate, other));
    const assessment = assessIncidentCandidate({
      ...earlierCandidate,
      ...stored,
      source_reliability: stored.source_reliability,
    }, support, assessedAt);
    if (assessment.score < AUTO_APPROVAL_THRESHOLD) continue;
    await queryWithRetry(
      `UPDATE source_items
          SET confidence_score = $2, confidence_reason = $3, confidence_breakdown = $4::jsonb, updated_at = NOW()
        WHERE id = $1`,
      [earlier.id, assessment.score, assessment.reason, JSON.stringify(assessment.breakdown)],
    );
    return publishIncident(
      stored,
      assessment,
      earlier.id,
      support.map((item) => item.id).filter(Boolean),
      false,
    );
  }
  return null;
}

/** Log a scrape run. */
async function logScrape(p) {
  await pool.query(
    `
    INSERT INTO scrape_logs (source, status, items_found, items_added, error)
    VALUES ($1,$2,$3,$4,$5)
  `,
    [
      p.source,
      p.status,
      p.items_found ?? 0,
      p.items_added ?? 0,
      p.error ?? null,
    ],
  );
}

async function upsertSourceItem(p) {
  const result = await queryWithRetry(
    `
    INSERT INTO source_items
      (external_id, source_type, source, title, description, content_text,
       source_url, published_at, raw, status)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
    ON CONFLICT (external_id) DO UPDATE SET
      source_type  = EXCLUDED.source_type,
      source       = COALESCE(EXCLUDED.source, source_items.source),
      title        = COALESCE(EXCLUDED.title, source_items.title),
      description  = COALESCE(EXCLUDED.description, source_items.description),
      content_text = COALESCE(NULLIF(EXCLUDED.content_text, ''), source_items.content_text),
      source_url   = COALESCE(EXCLUDED.source_url, source_items.source_url),
      published_at = COALESCE(EXCLUDED.published_at, source_items.published_at),
      raw          = CASE
                       WHEN EXCLUDED.raw = '{}'::jsonb THEN source_items.raw
                       ELSE EXCLUDED.raw
                     END,
      updated_at   = NOW()
    RETURNING *, (xmax = 0) AS _inserted
  `,
    [
      p.external_id,
      p.source_type,
      p.source ?? null,
      p.title ?? null,
      p.description ?? null,
      p.content_text ?? null,
      p.source_url ?? null,
      p.published_at ?? null,
      p.raw ?? {},
      p.status ?? "pending",
    ],
  );
  return result.rows[0] || null;
}

async function upsertSourceItems(items) {
  const rows = [];
  for (const item of items) rows.push(await upsertSourceItem(item));
  return rows;
}

async function markSourceItemProcessed(externalId, { status, incident_id = null, content_text = null }) {
  const { rows } = await queryWithRetry(
    `
    UPDATE source_items
       SET status = $2::TEXT,
           incident_id = COALESCE($3::INTEGER, incident_id),
           content_text = COALESCE(NULLIF($4::TEXT, ''), content_text),
           classification_error = NULL,
           classification_attempted_at = NOW(),
           processed_at = NOW(),
           updated_at = NOW()
     WHERE external_id = $1
     RETURNING id, incident_id
  `,
    [externalId, status, incident_id, content_text],
  );
  const row = rows[0];
  if (row) await refreshSourceItemConfidence(row.id).catch(() => null);
  if (row?.incident_id) await refreshIncidentConfidence(row.incident_id).catch(() => null);
}

async function markSourceItemClassificationFailed(externalId, error = "Classifier unavailable", contentText = null) {
  const { rows } = await queryWithRetry(
    `UPDATE source_items
        SET status = 'classification_failed',
            content_text = COALESCE(NULLIF($3::TEXT, ''), content_text),
            classification_error = $2,
            classification_attempted_at = NOW(),
            processed_at = NULL,
            updated_at = NOW()
      WHERE external_id = $1
      RETURNING id`,
    [externalId, String(error || "Classifier unavailable").slice(0, 1000), contentText],
  );
  return rows[0] ?? null;
}

function normalizeSourceItemStatus(status) {
  const value = String(status || "").trim().toLowerCase().replace(/[-\s]+/g, "_");
  if (!value || value === "all") return "all";
  if (value === "nonincident") return "non_incident";
  if (value === "needsreview") return "needs_review";
  return value;
}

function addSourceItemStatusCondition(conds, vals, i, status) {
  const normalized = normalizeSourceItemStatus(status);
  if (!normalized || normalized === "all") return i;
  if (normalized === "attention") {
    conds.push(`si.status = 'needs_review'`);
    return i;
  }
  if (normalized === "incident") {
    conds.push(`(si.status IN ('incident', 'merged', 'linked') OR si.incident_id IS NOT NULL)`);
    return i;
  }
  if (normalized === "non_incident") {
    conds.push(`si.status IN ('non_incident', 'non-incident', 'non incident')`);
    return i;
  }
  conds.push(`si.status = $${i++}`);
  vals.push(normalized);
  return i;
}

async function listSourceItems({
  status,
  source_type,
  q,
  limit = 100,
  offset = 0,
  organizationId = null,
}: any = {}) {
  const conds = ["1=1"];
  const vals = [];
  let i = 1;

  if (organizationId) {
    conds.push(`(si.organization_id IS NULL OR si.organization_id = $${i++})`);
    vals.push(organizationId);
  }
  i = addSourceItemStatusCondition(conds, vals, i, status);
  if (source_type && source_type !== "all") {
    conds.push(`si.source_type = $${i++}`);
    vals.push(source_type);
  }
  if (q) {
    conds.push(`(
      si.title ILIKE $${i}
      OR si.description ILIKE $${i}
      OR si.content_text ILIKE $${i}
      OR si.source ILIKE $${i}
    )`);
    vals.push(`%${q}%`);
    i++;
  }

  vals.push(Math.min(Number(limit) || 50, 200), Number(offset) || 0);
  const { rows } = await queryWithRetry(
    `
    SELECT si.id,
           si.external_id,
           si.source_type,
           si.source,
           si.title,
           si.description,
           si.source_url,
           si.published_at,
           si.status,
           si.incident_id,
           si.processed_at,
           si.created_at,
           si.updated_at,
           si.analyst_note,
           si.reviewed_at,
           si.confidence_score,
           si.confidence_reason,
           si.confidence_breakdown,
           si.verification_status,
           si.event_type,
           si.event_date,
           si.event_date_confirmed,
           si.event_state,
           si.event_location,
           si.source_family,
           i.title AS incident_title,
           i.date AS incident_date,
           u.email AS reviewed_by_email
      FROM source_items si
      LEFT JOIN incidents i ON i.id = si.incident_id
      LEFT JOIN users u ON u.id = si.reviewed_by
     WHERE ${conds.join(" AND ")}
     ORDER BY si.created_at DESC, si.id DESC
     LIMIT $${i++} OFFSET $${i}
  `,
    vals,
  );
  return rows;
}

async function countSourceItems({ status, source_type, q, organizationId = null }: any = {}) {
  const conds = ["1=1"];
  const vals = [];
  let i = 1;

  if (organizationId) {
    conds.push(`(si.organization_id IS NULL OR si.organization_id = $${i++})`);
    vals.push(organizationId);
  }
  i = addSourceItemStatusCondition(conds, vals, i, status);
  if (source_type && source_type !== "all") {
    conds.push(`si.source_type = $${i++}`);
    vals.push(source_type);
  }
  if (q) {
    conds.push(`(
      si.title ILIKE $${i}
      OR si.description ILIKE $${i}
      OR si.content_text ILIKE $${i}
      OR si.source ILIKE $${i}
    )`);
    vals.push(`%${q}%`);
    i++;
  }

  const { rows } = await queryWithRetry(
    `SELECT COUNT(*)::int AS total FROM source_items si WHERE ${conds.join(" AND ")}`,
    vals,
  );
  return rows[0] || { total: 0 };
}

async function getSourceItem(id, organizationId = null) {
  const { rows } = await queryWithRetry(
    `SELECT si.*, i.title AS incident_title, i.date AS incident_date, u.email AS reviewed_by_email
       FROM source_items si
       LEFT JOIN incidents i ON i.id = si.incident_id
       LEFT JOIN users u ON u.id = si.reviewed_by
      WHERE si.id = $1
        AND ($2::INTEGER IS NULL OR si.organization_id IS NULL OR si.organization_id = $2)`,
    [id, organizationId],
  );
  return rows[0] ?? null;
}

async function updateSourceItemReview(id, { status, analyst_note, reviewed_by, confidence_score, confidence_reason, organization_id = null }) {
  const { rows } = await queryWithRetry(
    `
    UPDATE source_items
       SET status = COALESCE($2::TEXT, status),
           analyst_note = $3::TEXT,
           reviewed_by = COALESCE($4::INTEGER, reviewed_by),
           reviewed_at = NOW(),
           confidence_score = COALESCE($5::INTEGER, confidence_score),
           confidence_reason = COALESCE($6::TEXT, confidence_reason),
           organization_id = COALESCE(organization_id, $7::INTEGER),
           processed_at = CASE
             WHEN COALESCE($2::TEXT, status) IN ('dismissed', 'linked', 'incident', 'merged', 'non_incident')
             THEN NOW()
             ELSE processed_at
           END,
           updated_at = NOW()
     WHERE id = $1
       AND ($7::INTEGER IS NULL OR organization_id IS NULL OR organization_id = $7)
     RETURNING *
  `,
    [
      id,
      status || null,
      analyst_note ?? null,
      reviewed_by || null,
      Number.isInteger(confidence_score) ? confidence_score : null,
      confidence_reason || null,
      organization_id,
    ],
  );
  const row = rows[0] ?? null;
  if (row) {
    const refreshed = await refreshSourceItemConfidence(row.id).catch(() => null);
    if (row.incident_id) await refreshIncidentConfidence(row.incident_id).catch(() => null);
    return refreshed || row;
  }
  return null;
}

async function linkSourceItemToIncident(
  id,
  incidentId,
  { analyst_note, reviewed_by, organization_id = null }: any = {},
) {
  const { rows } = await queryWithRetry(
    `
    UPDATE source_items
       SET status = 'linked',
           incident_id = $2,
           analyst_note = COALESCE($3::TEXT, analyst_note),
           reviewed_by = COALESCE($4::INTEGER, reviewed_by),
           reviewed_at = NOW(),
           organization_id = COALESCE(organization_id, $5::INTEGER),
           processed_at = NOW(),
           updated_at = NOW()
     WHERE id = $1
       AND ($5::INTEGER IS NULL OR organization_id IS NULL OR organization_id = $5)
     RETURNING *
  `,
    [id, incidentId, analyst_note ?? null, reviewed_by || null, organization_id],
  );
  const row = rows[0] ?? null;
  if (row) {
    await refreshSourceItemConfidence(row.id).catch(() => null);
    await refreshIncidentConfidence(incidentId).catch(() => null);
  }
  return row;
}

async function bootstrapPlatformAdmin() {
  if (!env.EPAIL_ADMIN_EMAIL || !env.EPAIL_ADMIN_PASSWORD) return;
  const existing = await getUserByEmail(env.EPAIL_ADMIN_EMAIL);
  if (existing) return;
  const password_hash = await (Bun as any).password.hash(env.EPAIL_ADMIN_PASSWORD, {
    algorithm: "bcrypt",
    cost: 10,
  });
  await pool.query(
    `INSERT INTO users (email, name, password_hash, platform_role)
     VALUES ($1, $2, $3, 'admin')`,
    [env.EPAIL_ADMIN_EMAIL.toLowerCase(), "EPAIL Admin", password_hash],
  );
  console.log(`[DB] Bootstrapped EPAIL admin user ${env.EPAIL_ADMIN_EMAIL}`);
}

/** Get incidents with optional filters + pagination. */
async function getIncidents({
  state,
  type,
  severity,
  from,
  to,
  limit = 100,
  offset = 0,
  allowedStates,
  allStates = true,
}: any = {}) {
  const conds = ["1=1"];
  const vals = [];
  let i = 1;

  if (state) {
    conds.push(`state    = $${i++}`);
    vals.push(state);
  }
  if (type) {
    conds.push(`type     = $${i++}`);
    vals.push(type);
  }
  if (severity) {
    conds.push(`severity = $${i++}`);
    vals.push(severity);
  }
  if (from) {
    conds.push(`date    >= $${i++}`);
    vals.push(from);
  }
  if (to) {
    conds.push(`date    <= $${i++}`);
    vals.push(to);
  }
  if (!allStates) {
    const states = Array.isArray(allowedStates) ? allowedStates.filter(Boolean) : [];
    if (!states.length) {
      conds.push("1=0");
    } else {
      conds.push(`state = ANY($${i++})`);
      vals.push(states);
    }
  }

  vals.push(Math.min(Number(limit) || 100, 500), Number(offset) || 0);

  // Page the incidents first, then count evidence for that page only. Joining
  // a GROUP BY over source_items aggregated the whole scraped archive on every
  // request, however few incidents came back.
  const { rows } = await queryWithRetry(
    `
    WITH page AS (
      SELECT i.*
        FROM incidents i
       WHERE ${conds.join(" AND ")}
       ORDER BY i.date DESC, i.id DESC
       LIMIT $${i++} OFFSET $${i}
    )
    SELECT page.*,
           COALESCE(ev.evidence_count, 0)::int AS evidence_count,
           COALESCE(ev.source_count, 0)::int AS evidence_source_count
      FROM page
      LEFT JOIN LATERAL (
        SELECT COUNT(*)::int AS evidence_count,
               COUNT(DISTINCT COALESCE(source_type, '') || ':' || COALESCE(source, ''))::int AS source_count
          FROM source_items
         WHERE incident_id = page.id
      ) ev ON true
     ORDER BY page.date DESC, page.id DESC
  `,
    vals,
  );

  return rows;
}

/** Count + aggregate incidents matching the same filters. */
async function countIncidents({ state, type, severity, from, to, allowedStates, allStates = true }: any = {}) {
  const conds = ["1=1"];
  const vals = [];
  let i = 1;

  if (state)    { conds.push(`state    = $${i++}`); vals.push(state); }
  if (type)     { conds.push(`type     = $${i++}`); vals.push(type); }
  if (severity) { conds.push(`severity = $${i++}`); vals.push(severity); }
  if (from)     { conds.push(`date    >= $${i++}`); vals.push(from); }
  if (to)       { conds.push(`date    <= $${i++}`); vals.push(to); }
  if (!allStates) {
    const states = Array.isArray(allowedStates) ? allowedStates.filter(Boolean) : [];
    if (!states.length) {
      conds.push("1=0");
    } else {
      conds.push(`state = ANY($${i++})`);
      vals.push(states);
    }
  }

  const { rows } = await queryWithRetry(
    `SELECT
       COUNT(*)::int                       AS total,
       COALESCE(SUM(fatalities), 0)::int   AS sum_fatalities,
       COALESCE(SUM(victims),    0)::int   AS sum_victims
     FROM incidents WHERE ${conds.join(" AND ")}`,
    vals,
  );
  return rows[0];
}

/** Check which external_ids already exist (for dedup before LLM classification). */
async function existingExternalIds(ids) {
  if (!ids.length) return new Set();
  const { rows } = await pool.query(
    `SELECT external_id FROM incidents WHERE external_id = ANY($1)`,
    [ids],
  );
  return new Set(rows.map((r) => r.external_id));
}

/**
 * The stored id for each of these article links, where one exists. Lets a
 * scraper keep an article's original id when the way ids are built changes,
 * instead of treating every stored article as new.
 */
async function externalIdsByUrl(urls) {
  const clean = [...new Set(urls.filter(Boolean))];
  if (!clean.length) return new Map();
  const { rows } = await pool.query(
    `SELECT DISTINCT ON (source_url) source_url, external_id
       FROM source_items
      WHERE source_url = ANY($1)
      ORDER BY source_url, created_at ASC`,
    [clean],
  );
  return new Map(rows.map((row) => [row.source_url, row.external_id]));
}

/** An article link without tracking parameters or fragment, for comparing. */
function articleUrl(url) {
  return String(url || "").split("#")[0].split("?")[0].replace(/\/$/, "").toLowerCase();
}

/**
 * Links among these that another stored report already carries - the same
 * publisher article reached through a different feed (Punch via its own RSS
 * with tracking parameters, and again via NewsAPI without). Compared without
 * query strings; returns the matching links in that form.
 */
async function processedSourceUrls(urls, exceptIds = []) {
  const clean = [...new Set(urls.filter(Boolean).map(articleUrl))].filter(Boolean);
  if (!clean.length) return new Set();
  const { rows } = await pool.query(
    `SELECT DISTINCT rtrim(lower(split_part(split_part(source_url, '#', 1), '?', 1)), '/') AS url
       FROM source_items
      WHERE rtrim(lower(split_part(split_part(source_url, '#', 1), '?', 1)), '/') = ANY($1)
        AND processed_at IS NOT NULL
        AND NOT (external_id = ANY($2))`,
    [clean, exceptIds],
  );
  return new Set(rows.map((row) => row.url));
}

async function existingProcessedSourceItemIds(ids) {
  if (!ids.length) return new Set();
  const { rows } = await pool.query(
    `SELECT external_id FROM source_items
      WHERE external_id = ANY($1)
        AND processed_at IS NOT NULL
        AND status IN ('incident', 'merged', 'non_incident', 'dismissed', 'linked', 'needs_review')`,
    [ids],
  );
  return new Set(rows.map((r) => r.external_id));
}

/** Find incidents matching a fingerprint within the dedup window. */
async function findMatchingIncidents({ date, state, type }) {
  const { rows } = await pool.query(
    `SELECT id, date, state, type, fatalities, victims, title, description,
            report_count, sources, severity
     FROM incidents
     WHERE date >= $1::DATE - INTERVAL '1 day'
       AND date <= $1::DATE + INTERVAL '1 day'
       AND type = $2::TEXT
       AND (state IS NULL OR LOWER(state) = $3::TEXT OR $3::TEXT IS NULL)
     ORDER BY date DESC, report_count DESC`,
    [date, type, state?.toLowerCase() || null],
  );
  return rows;
}

/**
 * Merge a new report into an existing incident.
 * Updates report_count, sources array, and takes the max casualty count.
 * Returns true if merged successfully.
 */
async function mergeIntoIncident(incidentId, { source, source_url, fatalities, victims, verification_status }) {
  if (!["confirmed", "structured", "human_approved"].includes(String(verification_status || ""))) {
    return false;
  }
  const result = await queryWithRetry(
    `UPDATE incidents
     SET report_count = report_count + 1,
        sources = jsonb_build_array(
          jsonb_build_object('source', $2::TEXT, 'url', $3::TEXT)
        ) || sources,
        fatalities = GREATEST(fatalities, $4::INTEGER),
        victims = GREATEST(victims, $5::INTEGER),
         updated_at = NOW()
     WHERE id = $1
     RETURNING id`,
    [incidentId, source, source_url, fatalities || 0, victims || 0],
  );
  return result.rowCount > 0;
}

/** Aggregate stats + breakdowns for the dashboard. */
async function getStats(scope: any = {}) {
  const conds = ["1=1"];
  const vals = [];
  let i = 1;
  if (!scope.allStates) {
    const states = Array.isArray(scope.allowedStates) ? scope.allowedStates.filter(Boolean) : [];
    if (!states.length) {
      conds.push("1=0");
    } else {
      conds.push(`state = ANY($${i++})`);
      vals.push(states);
    }
  }
  const where = conds.join(" AND ");
  const {
    rows: [stats],
  } = await pool.query(`
    SELECT
      COUNT(*)::int                                                  AS total,
      COALESCE(SUM(fatalities), 0)::int                             AS total_fatalities,
      COALESCE(SUM(victims),    0)::int                             AS total_victims,
      COUNT(*) FILTER (WHERE severity = 'RED')::int                 AS red_count,
      COUNT(*) FILTER (WHERE severity = 'ORANGE')::int              AS orange_count,
      COUNT(*) FILTER (WHERE severity = 'YELLOW')::int              AS yellow_count,
      COUNT(*) FILTER (WHERE severity = 'BLUE')::int                AS blue_count,
      COUNT(*) FILTER (WHERE source_type = 'acled')::int            AS acled_count,
      COUNT(*) FILTER (WHERE source_type = 'rss')::int              AS rss_count,
      COUNT(DISTINCT state) FILTER (WHERE state IS NOT NULL)::int   AS states_affected
    FROM incidents WHERE ${where}
  `, vals);

  const { rows: byState } = await pool.query(`
    SELECT state, COUNT(*)::int AS count, COALESCE(SUM(fatalities),0)::int AS fatalities
    FROM incidents WHERE state IS NOT NULL AND ${where}
    GROUP BY state ORDER BY count DESC LIMIT 15
  `, vals);

  const { rows: byType } = await pool.query(`
    SELECT type, COUNT(*)::int AS count
    FROM incidents WHERE ${where} GROUP BY type ORDER BY count DESC
  `, vals);

  const { rows: last30 } = await pool.query(`
    SELECT date::text, COUNT(*)::int AS count
    FROM incidents
    WHERE date >= NOW() - INTERVAL '30 days' AND ${where}
    GROUP BY date ORDER BY date
  `, vals);

  const { rows: logs } = await pool.query(`
    SELECT * FROM scrape_logs ORDER BY created_at DESC LIMIT 20
  `);

  return { stats, byState, byType, last30, logs };
}

/** Get a single incident by id. */
async function getById(id) {
  const { rows } = await pool.query("SELECT * FROM incidents WHERE id = $1", [
    id,
  ]);
  return rows[0] ?? null;
}

/**
 * An incident, but only when it falls inside the caller's state scope.
 *
 * getById stays unscoped for internal callers - evidence confidence refresh,
 * OSINT promotion - which act on an incident they already resolved. Route
 * handlers must use this instead: incident ids are SERIAL, so a detail read
 * that skips the same predicate the list applies lets any tenant walk the
 * entire corpus by counting upwards.
 */
async function getIncidentInScope(id, scope: any = {}) {
  const { allStates = true, allowedStates } = scope || {};
  const values: any[] = [id];
  let condition = "";
  if (!allStates) {
    const states = Array.isArray(allowedStates) ? allowedStates.filter(Boolean) : [];
    if (!states.length) return null;
    values.push(states);
    condition = " AND state = ANY($2)";
  }
  const { rows } = await pool.query(
    `SELECT * FROM incidents WHERE id = $1${condition}`,
    values,
  );
  return rows[0] ?? null;
}

async function getIncidentEvidence(incidentId) {
  const { rows } = await queryWithRetry(
    `SELECT si.*, u.email AS reviewed_by_email
       FROM source_items si
       LEFT JOIN users u ON u.id = si.reviewed_by
      WHERE si.incident_id = $1
      ORDER BY COALESCE(si.published_at, si.created_at) DESC, si.id DESC`,
    [incidentId],
  );
  return rows;
}

async function refreshSourceItemConfidence(id) {
  const item = await getSourceItem(id);
  if (!item) return null;
  const confidence = scoreEvidenceItem(item);
  const { rows } = await queryWithRetry(
    `UPDATE source_items
        SET confidence_score = $2,
            confidence_reason = $3,
            confidence_breakdown = $4::jsonb,
            updated_at = NOW()
      WHERE id = $1
      RETURNING *`,
    [id, confidence.score, confidence.reason, JSON.stringify(confidence.breakdown || {})],
  );
  return rows[0] ?? null;
}

async function refreshIncidentConfidence(incidentId) {
  const incident = await getById(incidentId);
  if (!incident) return null;
  const evidence = await getIncidentEvidence(incidentId);
  const scoredEvidence = [];
  for (const item of evidence) {
    if (!Number(item.confidence_score)) {
      scoredEvidence.push((await refreshSourceItemConfidence(item.id)) || item);
    } else {
      scoredEvidence.push(item);
    }
  }
  const confidence = scoreIncident(incident, scoredEvidence);
  const { rows } = await queryWithRetry(
    `UPDATE incidents
        SET confidence_score = $2,
            confidence_reason = $3,
            confidence_breakdown = $4::jsonb,
            updated_at = NOW()
      WHERE id = $1
      RETURNING *`,
    [incidentId, confidence.score, confidence.reason, JSON.stringify(confidence.breakdown || {})],
  );
  return rows[0] ?? null;
}

async function listOsintSources() {
  const { rows } = await queryWithRetry(
    `SELECT * FROM osint_sources ORDER BY enabled DESC, source_type, name`,
  );
  return rows;
}

async function upsertOsintSource(p) {
  const { rows } = await queryWithRetry(
    `INSERT INTO osint_sources
       (name, source_type, locator, keywords, reliability_score, cadence_minutes, enabled, notes)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
     ON CONFLICT (source_type, locator) DO UPDATE SET
       name = EXCLUDED.name,
       keywords = EXCLUDED.keywords,
       reliability_score = EXCLUDED.reliability_score,
       cadence_minutes = EXCLUDED.cadence_minutes,
       enabled = EXCLUDED.enabled,
       notes = EXCLUDED.notes,
       updated_at = NOW()
     RETURNING *`,
    [
      p.name,
      p.source_type,
      p.locator,
      p.keywords || "",
      Math.max(0, Math.min(100, Number(p.reliability_score ?? 50))),
      Math.max(1, Number(p.cadence_minutes || 30)),
      p.enabled !== false,
      p.notes || null,
    ],
  );
  return rows[0];
}

async function deleteOsintSource(id) {
  const { rowCount } = await queryWithRetry(
    `DELETE FROM osint_sources WHERE id = $1`,
    [id],
  );
  return rowCount > 0;
}

async function discoveredOsintSources() {
  const { rows } = await queryWithRetry(
    `SELECT source_type,
            COALESCE(source, source_type) AS name,
            COALESCE(source, source_type) AS locator,
            COUNT(*)::int AS item_count,
            MAX(created_at) AS last_seen
       FROM source_items
      GROUP BY source_type, COALESCE(source, source_type)
      ORDER BY item_count DESC
      LIMIT 100`,
  );
  return rows;
}

async function listWatchlists({ organizationId = null } = {}) {
  const vals = [];
  const conds = ["1=1"];
  if (organizationId) {
    vals.push(organizationId);
    conds.push(`(organization_id = $${vals.length} OR organization_id IS NULL)`);
  }
  const { rows } = await queryWithRetry(
    `SELECT * FROM osint_watchlists
      WHERE ${conds.join(" AND ")}
      ORDER BY enabled DESC, updated_at DESC, id DESC`,
    vals,
  );
  return rows;
}

async function upsertWatchlist(p) {
  if (p.id) {
    const { rows } = await queryWithRetry(
      `UPDATE osint_watchlists
          SET name = COALESCE($2, name),
              query_text = COALESCE($3, query_text),
              severity = COALESCE($4, severity),
              enabled = COALESCE($5, enabled),
              rule_type = COALESCE($6, rule_type),
              min_confidence = COALESCE($7, min_confidence),
              window_hours = COALESCE($8, window_hours),
              updated_at = NOW()
        WHERE id = $1
          AND ($9::INTEGER IS NULL OR organization_id = $9)
        RETURNING *`,
      [
        p.id,
        p.name || null,
        p.query_text || null,
        p.severity || null,
        typeof p.enabled === "boolean" ? p.enabled : null,
        p.rule_type || null,
        Number.isFinite(Number(p.min_confidence)) ? Number(p.min_confidence) : null,
        Number.isFinite(Number(p.window_hours)) ? Number(p.window_hours) : null,
        p.organization_id || null,
      ],
    );
    return rows[0] ?? null;
  }
  const { rows } = await queryWithRetry(
    `INSERT INTO osint_watchlists
       (organization_id, name, query_text, severity, enabled, created_by, rule_type, min_confidence, window_hours)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
     RETURNING *`,
    [
      p.organization_id || null,
      p.name,
      p.query_text,
      p.severity || "YELLOW",
      p.enabled !== false,
      p.created_by || null,
      p.rule_type || "all_terms",
      Math.max(0, Math.min(100, Number(p.min_confidence || 0))),
      Math.max(1, Number(p.window_hours || 24)),
    ],
  );
  return rows[0];
}

async function deleteWatchlist(id, organizationId = null) {
  const { rowCount } = await queryWithRetry(
    `DELETE FROM osint_watchlists
      WHERE id = $1
        AND ($2::INTEGER IS NULL OR organization_id = $2)`,
    [id, organizationId],
  );
  return rowCount > 0;
}

async function upsertOsintEntities(sourceItemId, entities) {
  const rows = [];
  for (const entity of entities || []) {
    const result = await queryWithRetry(
      `INSERT INTO osint_entities (source_item_id, entity_type, value, confidence)
       VALUES ($1,$2,$3,$4)
       ON CONFLICT (source_item_id, entity_type, value) DO UPDATE SET
         confidence = GREATEST(osint_entities.confidence, EXCLUDED.confidence)
       RETURNING *`,
      [sourceItemId, entity.entity_type, entity.value, entity.confidence || 70],
    );
    if (result.rows[0]) rows.push(result.rows[0]);
  }
  return rows;
}

async function listEntitiesForSourceItem(sourceItemId) {
  const { rows } = await queryWithRetry(
    `SELECT * FROM osint_entities WHERE source_item_id = $1 ORDER BY entity_type, value`,
    [sourceItemId],
  );
  return rows;
}

async function listOsintEntities({ q, entity_type, limit = 100 }: any = {}) {
  const conds = ["1=1"];
  const vals = [];
  let i = 1;
  if (q) {
    conds.push(`value ILIKE $${i++}`);
    vals.push(`%${q}%`);
  }
  if (entity_type && entity_type !== "all") {
    conds.push(`entity_type = $${i++}`);
    vals.push(entity_type);
  }
  vals.push(Math.min(Number(limit) || 100, 500));
  const { rows } = await queryWithRetry(
    `SELECT entity_type, value, COUNT(*)::int AS mentions, MAX(created_at) AS last_seen
       FROM osint_entities
      WHERE ${conds.join(" AND ")}
      GROUP BY entity_type, value
      ORDER BY mentions DESC, last_seen DESC
      LIMIT $${i}`,
    vals,
  );
  return rows;
}

async function upsertOsintAlert({ watchlist_id, source_item_id, title, reason, score = 0 }) {
  const { rows } = await queryWithRetry(
    `INSERT INTO osint_alerts (watchlist_id, source_item_id, title, reason, score)
     VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (watchlist_id, source_item_id) DO UPDATE SET
       title = EXCLUDED.title,
       reason = EXCLUDED.reason,
       score = EXCLUDED.score,
       matched_at = NOW(),
       updated_at = NOW()
     RETURNING *, xmax = 0 AS created`,
    [watchlist_id, source_item_id, title || null, reason || null, score || 0],
  );
  return rows[0];
}

async function listOsintAlerts({ status = "new", limit = 100, organizationId = null } = {}) {
  const vals = [];
  const conds = ["1=1"];
  let i = 1;
  if (status && status !== "all") {
    conds.push(`a.status = $${i++}`);
    vals.push(status);
  }
  if (organizationId) {
    conds.push(`w.organization_id = $${i++}`);
    vals.push(organizationId);
  }
  vals.push(Math.min(Number(limit) || 100, 500));
  const { rows } = await queryWithRetry(
    `SELECT a.*, w.name AS watchlist_name, w.severity AS watchlist_severity,
            si.source_type, si.source, si.source_url, si.published_at
       FROM osint_alerts a
       LEFT JOIN osint_watchlists w ON w.id = a.watchlist_id
       LEFT JOIN source_items si ON si.id = a.source_item_id
      WHERE ${conds.join(" AND ")}
      ORDER BY a.matched_at DESC
      LIMIT $${i}`,
    vals,
  );
  return rows;
}

async function updateOsintAlertStatus(id, status, organizationId = null) {
  const { rows } = await queryWithRetry(
    `UPDATE osint_alerts a
        SET status = $2,
            updated_at = NOW()
       FROM osint_watchlists w
      WHERE a.id = $1
        AND w.id = a.watchlist_id
        AND ($3::INTEGER IS NULL OR w.organization_id = $3)
     RETURNING a.*`,
    [id, status, organizationId],
  );
  return rows[0] ?? null;
}

async function recentSourceItems({ hours = 24, limit = 500 } = {}) {
  const { rows } = await queryWithRetry(
    `SELECT * FROM source_items
      WHERE created_at >= NOW() - ($1::TEXT || ' hours')::INTERVAL
      ORDER BY created_at DESC
      LIMIT $2`,
    [String(Math.max(1, Number(hours || 24))), Math.min(Number(limit) || 500, 1000)],
  );
  return rows;
}

async function getSourceAnalytics() {
  const { rows } = await queryWithRetry(
    `SELECT
       COALESCE(source_type, 'unknown') AS source_type,
       COALESCE(source, source_type, 'unknown') AS source,
       COUNT(*)::int AS item_count,
       COUNT(*) FILTER (WHERE incident_id IS NOT NULL)::int AS evidence_count,
       COUNT(*) FILTER (WHERE status IN ('incident', 'merged', 'linked'))::int AS useful_count,
       COUNT(*) FILTER (WHERE status IN ('dismissed', 'non_incident'))::int AS rejected_count,
       ROUND(AVG(NULLIF(confidence_score, 0)))::int AS avg_confidence,
       MAX(created_at) AS last_seen
     FROM source_items
     GROUP BY COALESCE(source_type, 'unknown'), COALESCE(source, source_type, 'unknown')
     ORDER BY useful_count DESC, item_count DESC
     LIMIT 100`,
  );
  return rows;
}

async function getAdvancedSourceAnalytics() {
  const [sources, trendsResult, alertsResult] = await Promise.all([
    getSourceAnalytics(),
    queryWithRetry(
      `SELECT date_trunc('day', created_at)::date::text AS day,
              COALESCE(source_type, 'unknown') AS source_type,
              COUNT(*)::int AS items,
              COUNT(*) FILTER (WHERE incident_id IS NOT NULL)::int AS evidence
         FROM source_items
        WHERE created_at >= NOW() - INTERVAL '30 days'
        GROUP BY date_trunc('day', created_at)::date, COALESCE(source_type, 'unknown')
        ORDER BY day`,
    ),
    queryWithRetry(
      `SELECT COALESCE(si.source_type, 'unknown') AS source_type,
              COALESCE(si.source, si.source_type, 'unknown') AS source,
              COUNT(a.*)::int AS alert_count,
              ROUND(AVG(NULLIF(a.score, 0)))::int AS avg_alert_score
         FROM osint_alerts a
         LEFT JOIN source_items si ON si.id = a.source_item_id
        GROUP BY COALESCE(si.source_type, 'unknown'), COALESCE(si.source, si.source_type, 'unknown')
        ORDER BY alert_count DESC
        LIMIT 100`,
    ),
  ]);

  const alertMap = new Map(
    alertsResult.rows.map((row) => [`${row.source_type}:${row.source}`, row]),
  );
  const enriched = sources.map((source) => {
    const usefulRate = Number(source.item_count) ? Math.round((Number(source.useful_count) / Number(source.item_count)) * 100) : 0;
    const rejectionRate = Number(source.item_count) ? Math.round((Number(source.rejected_count) / Number(source.item_count)) * 100) : 0;
    const alert: any = alertMap.get(`${source.source_type}:${source.source}`);
    const reliabilityIndex = Math.max(
      0,
      Math.min(
        100,
        Math.round(
          (Number(source.avg_confidence || 0) * 0.45) +
          (usefulRate * 0.35) +
          (Math.min(Number(source.evidence_count || 0), 20) * 1) -
          (rejectionRate * 0.25),
        ),
      ),
    );
    return {
      ...source,
      useful_rate: usefulRate,
      rejection_rate: rejectionRate,
      alert_count: alert?.alert_count || 0,
      avg_alert_score: alert?.avg_alert_score || 0,
      reliability_index: reliabilityIndex,
    };
  });

  return { sources: enriched, trends: trendsResult.rows };
}

async function getOsintPipelineHealth() {
  const { rows } = await queryWithRetry(
    `SELECT
       (SELECT MAX(created_at) FROM scrape_logs) AS last_scrape_at,
       (SELECT MAX(created_at) FROM source_items) AS last_collected_at,
       (SELECT MAX(created_at) FROM incidents) AS last_incident_at,
       (SELECT COUNT(*)::int FROM source_items
         WHERE status = 'classification_failed'
           AND updated_at >= NOW() - INTERVAL '24 hours') AS classification_failures_24h,
       (SELECT COUNT(*)::int FROM source_items
         WHERE created_at >= NOW() - INTERVAL '24 hours') AS collected_24h,
       (SELECT COUNT(*)::int FROM incidents
         WHERE created_at >= NOW() - INTERVAL '24 hours') AS incidents_24h`,
  );
  return rows[0] ?? null;
}

// Entity-centric link graph. The backbone is entity↔entity *co-occurrence*
// (two entities mentioned in the same source item are likely related), so
// actors/orgs/locations form the structure. Incidents stay as anchors. Sources
// are demoted to provenance — kept as an attribute on each node, and only drawn
// as nodes when `includeSources` is set (the optional overlay).
async function getOsintGraph({ limit = 80, minEdge = 2, includeSources = false } = {}) {
  const max = Math.min(Number(limit) || 80, 150);
  const minWeight = Math.max(1, Math.min(Number(minEdge) || 2, 10));
  const edgeCap = 400;

  // Top entities by mention volume — these become the node set and bound the
  // pairwise co-occurrence below.
  const { rows: entityRows } = await queryWithRetry(
    `SELECT e.entity_type, e.value, COUNT(*)::int AS mentions,
            ARRAY_AGG(DISTINCT COALESCE(si.source, si.source_type, 'unknown')) AS sources,
            ARRAY_AGG(DISTINCT si.incident_id) FILTER (WHERE si.incident_id IS NOT NULL) AS incident_ids
       FROM osint_entities e
       JOIN source_items si ON si.id = e.source_item_id
      GROUP BY e.entity_type, e.value
      ORDER BY mentions DESC
      LIMIT $1`,
    [max],
  );

  // Co-occurrence pairs restricted to those same top entities. ROW(...) < ROW(...)
  // yields each unordered pair once and excludes self-pairs; weight = number of
  // distinct items the pair shares.
  const { rows: pairRows } = await queryWithRetry(
    `WITH ranked AS (
       SELECT entity_type, value
         FROM osint_entities
        GROUP BY entity_type, value
        ORDER BY COUNT(*) DESC
        LIMIT $1
     ),
     kept AS (
       SELECT e.source_item_id, e.entity_type, e.value
         FROM osint_entities e
         JOIN ranked r ON r.entity_type = e.entity_type AND r.value = e.value
     )
     SELECT a.entity_type AS a_type, a.value AS a_value,
            b.entity_type AS b_type, b.value AS b_value,
            COUNT(DISTINCT a.source_item_id)::int AS weight
       FROM kept a
       JOIN kept b
         ON a.source_item_id = b.source_item_id
        AND ROW(a.entity_type, a.value) < ROW(b.entity_type, b.value)
      GROUP BY a.entity_type, a.value, b.entity_type, b.value
     HAVING COUNT(DISTINCT a.source_item_id) >= $2
      ORDER BY weight DESC
      LIMIT $3`,
    [max, minWeight, edgeCap],
  );

  const nodes: any[] = [];
  const edges: any[] = [];
  const nodeIds = new Set<string>();

  function addNode(id: string, label: string, type: string, weight = 1, extra: any = {}) {
    if (nodeIds.has(id)) return;
    nodeIds.add(id);
    nodes.push({ id, label, type, weight, ...extra });
  }

  const entityNodeId = (type: string, value: string) => `entity:${type}:${value}`;

  for (const row of entityRows) {
    const id = entityNodeId(row.entity_type, row.value);
    addNode(id, row.value, row.entity_type, Number(row.mentions || 1), {
      sources: row.sources || [], // provenance kept on the node, not as a hub
    });
    for (const incidentId of row.incident_ids || []) {
      const incidentNodeId = `incident:${incidentId}`;
      addNode(incidentNodeId, `Incident #${incidentId}`, "incident", 2);
      edges.push({ source: id, target: incidentNodeId, type: "supports", weight: 1 });
    }
  }

  // Co-occurrence backbone — both endpoints are guaranteed present (drawn above).
  for (const row of pairRows) {
    edges.push({
      source: entityNodeId(row.a_type, row.a_value),
      target: entityNodeId(row.b_type, row.b_value),
      type: "related",
      weight: Number(row.weight || 1),
    });
  }

  // Optional provenance overlay: re-introduce source nodes + mention edges.
  if (includeSources) {
    for (const row of entityRows) {
      const id = entityNodeId(row.entity_type, row.value);
      for (const source of row.sources || []) {
        const sourceId = `source:${source}`;
        addNode(sourceId, source, "source", 1);
        edges.push({ source: sourceId, target: id, type: "mentions", weight: Number(row.mentions || 1) });
      }
    }
  }

  return { nodes, edges };
}

// ── SOS alerts ────────────────────────────────────────────────────────────────

// SELECT clause shared by all SOS reads — joins registered device fields
const SOS_WITH_DEVICE_COLS = `
  s.*,
  d.name        AS dev_name,
  d.company     AS dev_company,
  d.operator    AS dev_operator,
  d.device_type AS dev_type,
  d.notes       AS dev_notes,
  o.name        AS organization_name,
  ou.name       AS unit_name,
  acknowledged_user.name  AS acknowledged_by_name,
  acknowledged_user.email AS acknowledged_by_email,
  resolved_user.name      AS resolved_by_name,
  resolved_user.email     AS resolved_by_email
`;

function sosScopeSql(scope: any = {}, alias = "s", startIndex = 1) {
  const vals: any[] = [];
  const conds: string[] = [];
  if (scope.organizationId) {
    conds.push(`${alias}.organization_id = $${startIndex + vals.length}`);
    vals.push(scope.organizationId);
  }
  if (scope.unitId) {
    conds.push(`${alias}.unit_id = $${startIndex + vals.length}`);
    vals.push(scope.unitId);
  }
  // An alarm belongs to the module of the device that raised it.
  const byModule = deviceTypeCondition(
    scope.modules,
    `(SELECT md.device_type FROM devices md WHERE md.device_id = ${alias}.device_id)`,
  );
  if (byModule) conds.push(byModule);
  return { vals, conds };
}

const SOS_JOINS = `
  LEFT JOIN devices d ON d.device_id = s.device_id
  LEFT JOIN organizations o ON o.id = s.organization_id
  LEFT JOIN organization_units ou ON ou.id = s.unit_id
  LEFT JOIN users acknowledged_user ON acknowledged_user.id = s.acknowledged_by
  LEFT JOIN users resolved_user ON resolved_user.id = s.resolved_by
`;

async function getSosAlert(sos_msg_id, scope: any = {}) {
  const scoped = sosScopeSql(scope, "s", 2);
  const { rows } = await pool.query(
    `SELECT ${SOS_WITH_DEVICE_COLS}
       FROM sos_alerts s
       ${SOS_JOINS}
      WHERE s.sos_msg_id = $1
        ${scoped.conds.length ? `AND ${scoped.conds.join(" AND ")}` : ""}`,
    [sos_msg_id, ...scoped.vals],
  );
  return rows[0] ?? null;
}

async function insertSosAlert({
  sos_msg_id,
  device_id,
  device_name,
  triggered_at,
  location_lat,
  location_lon,
  location_raw,
  pocstars_group_id = null,
  pocstars_group_name = null,
  upstream_status = null,
  received_via = null,
}: any) {
  const { rows } = await pool.query(
    `INSERT INTO sos_alerts (
       sos_msg_id, device_id, device_name, triggered_at,
       location_lat, location_lon, location_raw,
       organization_id, unit_id, pocstars_group_id, pocstars_group_name,
       upstream_status, received_via
     )
     VALUES (
       $1,$2,$3,$4,$5,$6,$7,
       (SELECT organization_id FROM devices WHERE device_id=$2),
       (SELECT unit_id FROM devices WHERE device_id=$2),
       $8,$9,$10,$11
     )
     ON CONFLICT (sos_msg_id) DO UPDATE
       SET device_name = COALESCE(EXCLUDED.device_name, sos_alerts.device_name),
           location_lat = COALESCE(EXCLUDED.location_lat, sos_alerts.location_lat),
           location_lon = COALESCE(EXCLUDED.location_lon, sos_alerts.location_lon),
           location_raw = COALESCE(EXCLUDED.location_raw, sos_alerts.location_raw),
           pocstars_group_id = COALESCE(EXCLUDED.pocstars_group_id, sos_alerts.pocstars_group_id),
           pocstars_group_name = COALESCE(EXCLUDED.pocstars_group_name, sos_alerts.pocstars_group_name),
           upstream_status = COALESCE(EXCLUDED.upstream_status, sos_alerts.upstream_status),
           updated_at = NOW()
       WHERE (sos_alerts.location_lat IS NULL AND EXCLUDED.location_lat IS NOT NULL)
          OR (sos_alerts.location_lon IS NULL AND EXCLUDED.location_lon IS NOT NULL)
          OR (sos_alerts.location_raw IS NULL AND EXCLUDED.location_raw IS NOT NULL)
          OR (sos_alerts.pocstars_group_id IS NULL AND EXCLUDED.pocstars_group_id IS NOT NULL)
          OR (sos_alerts.pocstars_group_name IS NULL AND EXCLUDED.pocstars_group_name IS NOT NULL)
          OR (EXCLUDED.upstream_status IS NOT NULL AND EXCLUDED.upstream_status IS DISTINCT FROM sos_alerts.upstream_status)
     RETURNING id, sos_msg_id, xmax = 0 AS inserted`,
    [
      sos_msg_id,
      device_id,
      device_name,
      triggered_at,
      location_lat ?? null,
      location_lon ?? null,
      location_raw ?? null,
      pocstars_group_id ? String(pocstars_group_id) : null,
      pocstars_group_name || null,
      upstream_status ?? null,
      received_via,
    ],
  );
  if (!rows[0]?.inserted) return null; // duplicate or location backfill
  await pool.query(
    `INSERT INTO sos_alert_events (sos_alert_id, event_type, metadata)
     VALUES ($1, 'received', $2::jsonb)`,
    [
      rows[0].id,
      JSON.stringify({
        source: "pocstars",
        upstream_status: upstream_status ?? null,
        pocstars_group_id: pocstars_group_id ? String(pocstars_group_id) : null,
      }),
    ],
  );
  return getSosAlert(rows[0].sos_msg_id);
}

/** How many open consoles a new alarm was sent to. Zero means nobody saw it arrive. */
async function noteSosConsoles(sosAlertId: number, consoles: number) {
  await pool.query(`UPDATE sos_alerts SET consoles_at_receipt = $2 WHERE id = $1`, [sosAlertId, consoles]);
}

/**
 * Advance an existing MOMAS alarm when POCSTARS reports that it was processed
 * or closed outside this application. Upstream state is authoritative only in
 * the forward direction: a stale vendor row must never reopen a locally
 * resolved alarm.
 *
 * Processing/resolved rows that MOMAS never imported are intentionally ignored
 * so enabling reconciliation does not backfill the entire POCSTARS archive.
 */
/** MOMAS's own status for each of these vendor alarm ids, in one round trip. */
async function sosStatusesByMsgId(sosMsgIds: number[]) {
  const ids = [...new Set(sosMsgIds.filter((id) => Number.isFinite(id)))];
  const statuses = new Map<number, number>();
  if (!ids.length) return statuses;
  const { rows } = await pool.query(
    `SELECT sos_msg_id, status FROM sos_alerts WHERE sos_msg_id = ANY($1::int[])`,
    [ids],
  );
  for (const row of rows) statuses.set(Number(row.sos_msg_id), Number(row.status));
  return statuses;
}

/** Alarms MOMAS still shows as open or in progress, newest first. */
async function openSosMsgIds(limit = 1000) {
  const { rows } = await pool.query(
    `SELECT sos_msg_id FROM sos_alerts WHERE status < 2 ORDER BY triggered_at DESC LIMIT $1`,
    [limit],
  );
  return rows.map((row) => Number(row.sos_msg_id));
}

async function reconcileSosAlert({
  sos_msg_id,
  upstream_status,
  processed_at = null,
  closed_at = null,
  processor_id = null,
  processor_name = null,
}) {
  const nextStatus = Number(upstream_status);
  if (![1, 2].includes(nextStatus)) return null;

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows: existingRows } = await client.query(
      `SELECT id, status
         FROM sos_alerts
        WHERE sos_msg_id=$1
        FOR UPDATE`,
      [sos_msg_id],
    );
    const existing = existingRows[0];
    if (!existing || Number(existing.status) >= nextStatus) {
      await client.query("ROLLBACK");
      return null;
    }

    const eventType = nextStatus === 2 ? "resolved_upstream" : "response_started_upstream";
    const resolutionNote = nextStatus === 2 ? "Resolved on the radio network outside EPAIL Intelligence." : null;
    await client.query(
      `UPDATE sos_alerts
          SET status=$2,
              upstream_status=$2,
              sync_status='synced',
              acknowledged_at=CASE
                WHEN $2 >= 1 THEN COALESCE(acknowledged_at, $3::timestamptz, NOW())
                ELSE acknowledged_at
              END,
              upstream_processed_at=CASE
                WHEN $2 >= 1 THEN COALESCE(upstream_processed_at, $3::timestamptz, NOW())
                ELSE upstream_processed_at
              END,
              resolved_at=CASE
                WHEN $2 = 2 THEN COALESCE(resolved_at, $4::timestamptz, NOW())
                ELSE resolved_at
              END,
              upstream_closed_at=CASE
                WHEN $2 = 2 THEN COALESCE(upstream_closed_at, $4::timestamptz, NOW())
                ELSE upstream_closed_at
              END,
              resolution_note=CASE
                WHEN $2 = 2 THEN COALESCE(resolution_note, $5)
                ELSE resolution_note
              END,
              last_sync_error=NULL,
              updated_at=NOW()
        WHERE id=$1`,
      [existing.id, nextStatus, processed_at, closed_at, resolutionNote],
    );
    await client.query(
      `INSERT INTO sos_alert_events (sos_alert_id, event_type, note, metadata)
       VALUES ($1,$2,$3,$4::jsonb)`,
      [
        existing.id,
        eventType,
        resolutionNote,
        JSON.stringify({
          source: "pocstars_reconciliation",
          upstream_status: nextStatus,
          processor_id: processor_id == null ? null : String(processor_id),
          processor_name: processor_name || null,
        }),
      ],
    );
    await client.query("COMMIT");
    return getSosAlert(sos_msg_id);
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

const SOS_REQUEST_EVENTS = {
  process: "response_requested",
  close: "resolution_requested",
  reopen: "reopen_requested",
};

/** Status an alarm must be in before the given action may be attempted. */
const SOS_REQUIRED_STATUS = { process: 0, close: 1, reopen: 2 };

async function beginSosAction(sos_msg_id, action, actor_user_id, scope: any = {}) {
  const alert = await getSosAlert(sos_msg_id, scope);
  if (!alert) return { state: "not_found", alert: null };
  if (Number(alert.status) !== SOS_REQUIRED_STATUS[action]) {
    return { state: "invalid_status", alert };
  }
  if (alert.sync_status === "syncing") return { state: "syncing", alert };

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query(
      `UPDATE sos_alerts
          SET sync_status='syncing',
              last_sync_error=NULL,
              sync_attempts=sync_attempts+1,
              updated_at=NOW()
        WHERE id=$1 AND sync_status <> 'syncing'
        RETURNING *`,
      [alert.id],
    );
    if (!rows[0]) {
      await client.query("ROLLBACK");
      return { state: "syncing", alert };
    }
    await client.query(
      `INSERT INTO sos_alert_events (sos_alert_id, actor_user_id, event_type, metadata)
       VALUES ($1,$2,$3,$4::jsonb)`,
      [
        alert.id,
        actor_user_id || null,
        SOS_REQUEST_EVENTS[action],
        JSON.stringify({ upstream_operation: action }),
      ],
    );
    await client.query("COMMIT");
    return { state: "ready", alert: await getSosAlert(sos_msg_id, scope) };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

const SOS_COMPLETION_SQL = {
  process: `UPDATE sos_alerts
               SET status=1,
                   upstream_status=1,
                   sync_status='synced',
                   acknowledged_at=COALESCE(acknowledged_at, NOW()),
                   acknowledged_by=COALESCE(acknowledged_by, $2),
                   upstream_processed_at=NOW(),
                   last_sync_error=NULL,
                   updated_at=NOW()
             WHERE sos_msg_id=$1
             RETURNING id`,
  close: `UPDATE sos_alerts
             SET status=2,
                 upstream_status=2,
                 sync_status='synced',
                 resolved_at=NOW(),
                 resolved_by=$2,
                 resolution_note=$3,
                 upstream_closed_at=NOW(),
                 last_sync_error=NULL,
                 updated_at=NOW()
           WHERE sos_msg_id=$1
           RETURNING id`,
  // Reopening rewinds the alarm to "in progress" and clears the resolution.
  // The discarded outcome is kept on the reopen event so the record stays whole.
  reopen: `UPDATE sos_alerts
              SET status=1,
                  upstream_status=1,
                  sync_status='synced',
                  resolved_at=NULL,
                  resolved_by=NULL,
                  resolution_note=NULL,
                  upstream_closed_at=NULL,
                  upstream_processed_at=NOW(),
                  acknowledged_by=COALESCE(acknowledged_by, $2),
                  last_sync_error=NULL,
                  updated_at=NOW()
            WHERE sos_msg_id=$1 AND status=2
            RETURNING id`,
};

const SOS_COMPLETION_EVENTS = { process: "response_started", close: "resolved", reopen: "reopened" };

async function completeSosAction(
  sos_msg_id,
  action,
  actor_user_id,
  { note = null, upstreamResponse = null, previousNote = null }: any = {},
) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query<{ id: number }>(
      SOS_COMPLETION_SQL[action],
      action === "close"
        ? [sos_msg_id, actor_user_id || null, note || null]
        : [sos_msg_id, actor_user_id || null],
    );
    if (!rows[0]) {
      await client.query("ROLLBACK");
      return null;
    }
    await client.query(
      `INSERT INTO sos_alert_events (sos_alert_id, actor_user_id, event_type, note, metadata)
       VALUES ($1,$2,$3,$4,$5::jsonb)`,
      [
        rows[0].id,
        actor_user_id || null,
        SOS_COMPLETION_EVENTS[action],
        note || null,
        JSON.stringify({
          upstream_operation: action,
          upstream_response: upstreamResponse,
          ...(action === "reopen" ? { discarded_resolution_note: previousNote || null } : {}),
        }),
      ],
    );
    await client.query("COMMIT");
    return getSosAlert(sos_msg_id);
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

/**
 * `message` is operator-facing and is what the UI renders; `detail` is the raw
 * upstream text, kept on the event for administrators and debugging only.
 */
async function failSosAction(sos_msg_id, action, actor_user_id, message, detail = null) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query(
      `UPDATE sos_alerts
          SET sync_status='failed',
              last_sync_error=$2,
              updated_at=NOW()
        WHERE sos_msg_id=$1
        RETURNING id`,
      [sos_msg_id, String(message).slice(0, 1000)],
    );
    if (rows[0]) {
      await client.query(
        `INSERT INTO sos_alert_events (sos_alert_id, actor_user_id, event_type, metadata)
         VALUES ($1,$2,'sync_failed',$3::jsonb)`,
        [
          rows[0].id,
          actor_user_id || null,
          JSON.stringify({
            upstream_operation: action,
            error: String(message).slice(0, 1000),
            detail: detail ? String(detail).slice(0, 1000) : null,
          }),
        ],
      );
    }
    await client.query("COMMIT");
    return getSosAlert(sos_msg_id);
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function listSosEvents(sos_msg_id, scope: any = {}) {
  const alert = await getSosAlert(sos_msg_id, scope);
  if (!alert) return null;
  const { rows } = await pool.query(
    `SELECT e.*, u.name AS actor_name, u.email AS actor_email
       FROM sos_alert_events e
       LEFT JOIN users u ON u.id=e.actor_user_id
      WHERE e.sos_alert_id=$1
      ORDER BY e.created_at ASC`,
    [alert.id],
  );
  return { alert, events: rows };
}

/**
 * Shared scope + search/date predicate for the alarm list and its counts, so a
 * badge count can never describe a different population than the rows below it.
 * `includeStatus: false` leaves the status axis open for FILTER aggregates.
 */
function sosFilterSql(scope: any = {}, filters: any = {}, { includeStatus = true } = {}) {
  const scoped = sosScopeSql(scope);
  const vals = [...scoped.vals];
  const conds = [...scoped.conds];
  if (includeStatus) {
    const status = filters.status || "all";
    if (status === "open") conds.push("s.status < 2");
    if (status === "new") conds.push("s.status = 0");
    if (status === "in_progress") conds.push("s.status = 1");
    if (status === "resolved") conds.push("s.status = 2");
    if (status === "sync_failed") conds.push("s.sync_status = 'failed'");
  }
  if (filters.search) {
    vals.push(`%${String(filters.search).trim()}%`);
    conds.push(`(
      s.device_id ILIKE $${vals.length}
      OR COALESCE(s.device_name, '') ILIKE $${vals.length}
      OR COALESCE(d.name, '') ILIKE $${vals.length}
      OR COALESCE(d.operator, '') ILIKE $${vals.length}
      OR COALESCE(o.name, '') ILIKE $${vals.length}
      OR COALESCE(ou.name, '') ILIKE $${vals.length}
      OR COALESCE(s.pocstars_group_name, '') ILIKE $${vals.length}
    )`);
  }
  if (filters.from) {
    vals.push(filters.from);
    conds.push(`s.triggered_at >= $${vals.length}::timestamptz`);
  }
  if (filters.to) {
    vals.push(filters.to);
    conds.push(`s.triggered_at < ($${vals.length}::date + INTERVAL '1 day')`);
  }
  return { vals, where: conds.length ? `WHERE ${conds.join(" AND ")}` : "" };
}

async function listSosAlerts(scope: any = {}, filters: any = {}) {
  const { vals, where } = sosFilterSql(scope, filters);
  vals.push(Math.min(Math.max(Number(filters.limit) || 200, 1), 500));
  const { rows } = await pool.query(`
    SELECT ${SOS_WITH_DEVICE_COLS}
      FROM sos_alerts s
      ${SOS_JOINS}
      ${where}
     ORDER BY s.triggered_at DESC
     LIMIT $${vals.length}
  `, vals);
  return rows;
}

async function countSosAlerts(scope: any = {}, filters: any = {}) {
  const { vals, where } = sosFilterSql(scope, filters, { includeStatus: false });
  const { rows } = await pool.query(`
    SELECT COUNT(*)::int                                          AS all,
           COUNT(*) FILTER (WHERE s.status < 2)::int              AS open,
           COUNT(*) FILTER (WHERE s.status = 0)::int              AS new,
           COUNT(*) FILTER (WHERE s.status = 1)::int              AS in_progress,
           COUNT(*) FILTER (WHERE s.status = 2)::int              AS resolved,
           COUNT(*) FILTER (WHERE s.sync_status = 'failed')::int  AS sync_failed
      FROM sos_alerts s
      ${SOS_JOINS}
      ${where}
  `, vals);
  return rows[0];
}

async function allSosMsgIds(scope: any = {}) {
  const scoped = sosScopeSql(scope);
  const { rows } = await pool.query(
    `SELECT sos_msg_id FROM sos_alerts s
     ${scoped.conds.length ? `WHERE ${scoped.conds.join(" AND ")}` : ""}`,
    scoped.vals,
  );
  return new Set(rows.map((r) => r.sos_msg_id));
}

// ── Device registry ───────────────────────────────────────────────────────────

// One device's type, for live pushes that must respect the Radio/Vehicle
// modules without re-running a scoped query per listener.
async function deviceTypeOf(deviceId: unknown) {
  if (deviceId === undefined || deviceId === null || deviceId === "") return null;
  const { rows } = await pool.query("SELECT device_type FROM devices WHERE device_id = $1", [String(deviceId)]);
  return rows[0]?.device_type ?? null;
}

async function listDevices(scope: any = {}) {
  const vals = [];
  const conds = ["1=1"];
  if (scope.organizationId) {
    conds.push(`d.organization_id = $${vals.length + 1}`);
    vals.push(scope.organizationId);
  }
  if (scope.unitId) {
    conds.push(`d.unit_id = $${vals.length + 1}`);
    vals.push(scope.unitId);
  } else if (scope.assignedOnly) {
    conds.push("d.unit_id IS NOT NULL");
  }
  const byModule = deviceTypeCondition(scope.modules, "d.device_type");
  if (byModule) conds.push(byModule);
  const { rows } = await pool.query(
    `SELECT d.*,
            -- A radio the network no longer lists and that was never traced to
            -- a replacement uid. Superseded rows are excluded deliberately:
            -- those handsets are still in service under a new id, and their old
            -- row is history rather than something to go and clean up.
            (d.pocstars_managed
              AND d.pocstars_missing_since IS NOT NULL
              AND d.pocstars_superseded_by IS NULL) AS pocstars_orphaned,
            o.name AS organization_name,
            o.pocstars_company_id,
            o.pocstars_company_name,
            ou.name AS unit_name,
            ou.type AS unit_type,
            ou.pocstars_group_id,
            ou.pocstars_group_name,
            COALESCE(
              (SELECT json_agg(json_build_object('id', c.id, 'name', c.name) ORDER BY c.name)
                 FROM channel_devices cd
                 JOIN channels c ON c.id = cd.channel_id
                WHERE cd.device_id = d.device_id AND c.active),
              '[]'::json
            ) AS channels,
            -- The talk groups the radio network itself has the radio in, so a
            -- radio on no claimed channel can still say where it is listening.
            -- Temporary private-call groups (type 2) are left out.
            COALESCE(
              (SELECT json_agg(COALESCE(m.group_name, m.group_id) ORDER BY m.group_name)
                 FROM pocstars_radio_group_memberships m
                WHERE m.device_id = d.device_id
                  AND m.group_type IS DISTINCT FROM 2),
              '[]'::json
            ) AS talk_groups
       FROM devices d
       LEFT JOIN organizations o ON o.id = d.organization_id
       LEFT JOIN organization_units ou ON ou.id = d.unit_id
      WHERE ${conds.join(" AND ")}
      ORDER BY d.created_at DESC`,
    vals,
  );
  return rows;
}

// Channels the caller may live-monitor. Platform admins see every org's
// channels; org members see their own; unit-scoped members only channels
// pinned to their unit (or org-wide ones). Channels are never cross-org.
async function listMonitorableChannels(scope: any = {}) {
  // Channels carry handhelds and vehicles together, so either module opens them.
  if (!hasRadioNetwork(scope.modules)) return [];
  const vals: any[] = [];
  const conds = ["c.active", "c.pocstars_group_id IS NOT NULL"];
  if (scope.organizationId) {
    conds.push(`c.organization_id = $${vals.length + 1}`);
    vals.push(scope.organizationId);
  }
  if (scope.unitId) {
    conds.push(`(c.unit_id IS NULL OR c.unit_id = $${vals.length + 1})`);
    vals.push(scope.unitId);
  }
  const { rows } = await pool.query(
    `SELECT c.id, c.name, c.organization_id, c.unit_id, c.pocstars_group_id,
            o.name AS organization_name,
            ou.name AS unit_name,
            (SELECT COUNT(*)::int FROM channel_devices cd
               JOIN devices d ON d.device_id = cd.device_id
              WHERE cd.channel_id = c.id AND d.active AND d.pocstars_online) AS online_count
       FROM channels c
       JOIN organizations o ON o.id = c.organization_id
       LEFT JOIN organization_units ou ON ou.id = c.unit_id
      WHERE ${conds.join(" AND ")}
      ORDER BY o.name, c.name`,
    vals,
  );
  return rows;
}

// The vendor company id is not carried by the voice protocol, so it is
// recovered once from a claimed channel and cached on the organization.
async function getOrganizationCompanyId(organizationId: number) {
  const { rows } = await pool.query(
    "SELECT pocstars_company_id FROM organizations WHERE id = $1",
    [organizationId],
  );
  const stored = rows[0]?.pocstars_company_id;
  return stored ? Number(stored) : null;
}

// Which other MOMAS organization already claims this vendor company. Two
// tenants sharing one company would share its dispatcher seats, so anything
// one created would be visible to the other.
async function organizationsSharingCompanyId(companyId: number, exceptOrganizationId: number) {
  const { rows } = await pool.query(
    `SELECT id, name FROM organizations
      WHERE pocstars_company_id = $1 AND id <> $2`,
    [String(companyId), exceptOrganizationId],
  );
  return rows;
}

async function setOrganizationCompanyId(organizationId: number, companyId: number) {
  await pool.query(
    "UPDATE organizations SET pocstars_company_id = $2, updated_at = NOW() WHERE id = $1",
    [organizationId, String(companyId)],
  );
}

async function anyClaimedGroupId(organizationId: number) {
  const { rows } = await pool.query(
    `SELECT pocstars_group_id FROM channels
      WHERE organization_id = $1 AND pocstars_group_id IS NOT NULL
      ORDER BY id LIMIT 1`,
    [organizationId],
  );
  return rows[0]?.pocstars_group_id ? Number(rows[0].pocstars_group_id) : null;
}

async function markChannelProvisioned(channelId: number, groupId: number) {
  const { rows } = await pool.query(
    `UPDATE channels
        SET pocstars_group_id = $2, provision_state = 'ready', updated_at = NOW()
      WHERE id = $1
      RETURNING *`,
    [channelId, String(groupId)],
  );
  return rows[0] ?? null;
}

async function listChannels(organizationId: number) {
  const { rows } = await pool.query(
    `SELECT c.*, ou.name AS unit_name,
            (SELECT COUNT(*)::int FROM channel_devices cd WHERE cd.channel_id = c.id) AS device_count,
            (SELECT COUNT(*)::int FROM channel_devices cd
               JOIN devices d ON d.device_id = cd.device_id
              WHERE cd.channel_id = c.id AND d.active AND d.pocstars_online) AS online_count
       FROM channels c
       LEFT JOIN organization_units ou ON ou.id = c.unit_id
      WHERE c.organization_id = $1
      ORDER BY c.active DESC, c.name`,
    [organizationId],
  );
  return rows;
}

async function getChannel(channelId: number) {
  const { rows } = await pool.query("SELECT * FROM channels WHERE id = $1", [channelId]);
  return rows[0] ?? null;
}

// A newly created channel has no vendor group yet: it is provisioned into
// POCSTARS separately, and cannot carry audio until it is.
async function createChannel({ organization_id, name, unit_id }: {
  organization_id: number; name: string; unit_id?: number | null;
}) {
  const { rows } = await pool.query(
    `INSERT INTO channels (organization_id, unit_id, name, provision_state)
     VALUES ($1,$2,$3,'pending')
     RETURNING *`,
    [organization_id, unit_id || null, name],
  );
  return rows[0];
}

async function updateChannel(channelId: number, { name, unit_id, active }: any) {
  const { rows } = await pool.query(
    `UPDATE channels
        SET name = COALESCE($2, name),
            unit_id = CASE WHEN $3::boolean THEN $4 ELSE unit_id END,
            active = COALESCE($5, active),
            updated_at = NOW()
      WHERE id = $1
      RETURNING *`,
    [channelId, name ?? null, unit_id !== undefined, unit_id ?? null, active ?? null],
  );
  return rows[0] ?? null;
}

async function deleteChannel(channelId: number) {
  const { rowCount } = await pool.query("DELETE FROM channels WHERE id = $1", [channelId]);
  return rowCount > 0;
}

async function listChannelDevices(channelId: number) {
  const { rows } = await pool.query(
    `SELECT d.device_id, d.name, d.pocstars_online, d.active
       FROM channel_devices cd
       JOIN devices d ON d.device_id = cd.device_id
      WHERE cd.channel_id = $1
      ORDER BY d.name`,
    [channelId],
  );
  return rows;
}

// Membership changes are validated against the channel's own organization so a
// tenant can only ever arrange radios that were allocated to it.
async function setChannelDevice(channelId: number, deviceId: string, member: boolean) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows: channels } = await client.query(
      "SELECT organization_id FROM channels WHERE id = $1 FOR UPDATE",
      [channelId],
    );
    const channel = channels[0];
    if (!channel) throw new Error("That channel could not be found.");
    const { rows: devices } = await client.query(
      "SELECT organization_id FROM devices WHERE device_id = $1",
      [deviceId],
    );
    const device = devices[0];
    if (!device) throw new Error("That radio could not be found.");
    if (Number(device.organization_id) !== Number(channel.organization_id)) {
      throw new Error("That radio belongs to a different organization.");
    }
    if (member) {
      await client.query(
        `INSERT INTO channel_devices (channel_id, device_id) VALUES ($1,$2)
         ON CONFLICT DO NOTHING`,
        [channelId, deviceId],
      );
    } else {
      await client.query(
        "DELETE FROM channel_devices WHERE channel_id = $1 AND device_id = $2",
        [channelId, deviceId],
      );
    }
    await client.query("COMMIT");
    return true;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

// Platform-admin allocation: a radio is a physical handset and belongs to
// exactly one organization. Moving it clears its channel memberships, which
// belong to the previous owner.
async function allocateDeviceToOrganization(deviceId: string, organizationId: number | null) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query(
      `UPDATE devices SET organization_id = $2, unit_id = NULL
        WHERE device_id = $1 RETURNING *`,
      [deviceId, organizationId],
    );
    if (!rows[0]) throw new Error("That radio could not be found.");
    await client.query("DELETE FROM channel_devices WHERE device_id = $1", [deviceId]);
    await client.query("COMMIT");
    return rows[0];
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

// Vendor group ids a radio currently carries in MOMAS. Needed when a platform
// admin rewrites memberships: the network move only adds, so channels dropped
// from the same company have to be left explicitly afterwards.
async function getDeviceChannelGroups(deviceId: string) {
  const { rows } = await pool.query(
    `SELECT c.id AS channel_id, c.pocstars_group_id
       FROM channel_devices cd
       JOIN channels c ON c.id = cd.channel_id
      WHERE cd.device_id = $1`,
    [deviceId],
  );
  return rows as Array<{ channel_id: number; pocstars_group_id: string | null }>;
}

// A platform picker hands back MOMAS channel ids. They must all belong to the
// target organization and already be live on the radio network - a pending
// channel has no vendor group to put the radio on.
async function validateOrganizationChannels(channelIds: number[], organizationId: number) {
  const ids = [...new Set(channelIds.map(Number).filter((id) => Number.isSafeInteger(id) && id > 0))];
  if (!ids.length) return [];
  const { rows } = await pool.query(
    "SELECT id, name, organization_id, pocstars_group_id FROM channels WHERE id = ANY($1)",
    [ids],
  );
  if (rows.length !== ids.length) throw new Error("One of the selected channels could not be found.");
  const foreign = rows.find((row: any) => Number(row.organization_id) !== Number(organizationId));
  if (foreign) throw new Error(`Channel ${foreign.name} belongs to a different organization.`);
  const pending = rows.find((row: any) => !row.pocstars_group_id);
  if (pending) throw new Error(`Channel ${pending.name} is not live on the radio network yet.`);
  return rows as Array<{ id: number; name: string; pocstars_group_id: string }>;
}

// Rewrite a radio's memberships to exactly the picked set. The radio must
// already sit in the organization the channels belong to - allocate first.
async function setDeviceChannels(deviceId: string, channelIds: number[]) {
  const ids = [...new Set(channelIds.map(Number).filter((id) => Number.isSafeInteger(id) && id > 0))];
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows: devices } = await client.query(
      "SELECT organization_id FROM devices WHERE device_id = $1",
      [deviceId],
    );
    if (!devices[0]) throw new Error("That radio could not be found.");
    if (ids.length) {
      const { rows: channels } = await client.query(
        "SELECT id, organization_id FROM channels WHERE id = ANY($1)",
        [ids],
      );
      if (channels.length !== ids.length) throw new Error("One of the selected channels could not be found.");
      const foreign = channels.find(
        (row: any) => Number(row.organization_id) !== Number(devices[0].organization_id),
      );
      if (foreign) throw new Error("That radio belongs to a different organization.");
    }
    await client.query("DELETE FROM channel_devices WHERE device_id = $1", [deviceId]);
    for (const id of ids) {
      await client.query(
        "INSERT INTO channel_devices (channel_id, device_id) VALUES ($1,$2) ON CONFLICT DO NOTHING",
        [id, deviceId],
      );
    }
    await client.query("COMMIT");
    return ids;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function hasPocstarsDispatchers() {
  const { rows } = await pool.query("SELECT 1 FROM pocstars_dispatchers LIMIT 1");
  return Boolean(rows[0]);
}

// Vendor companies an organization already records. Every organization created
// since per-tenant provisioning has one; the platform's original company
// predates that and is recovered from a registry group instead.
async function listOrganizationCompanyIds() {
  const { rows } = await pool.query(
    `SELECT DISTINCT pocstars_company_id AS company_id
       FROM organizations
      WHERE pocstars_company_id ~ '^[0-9]+$'`,
  );
  return rows.map((row: any) => Number(row.company_id));
}

// Companies belonging to organizations MOMAS actually operates. A discovered
// organization is another tenant's control room that the sync found on this
// shared install; we can see it, and that is all. Anything that writes into a
// company - a dispatcher seat above all - has to ask this rather than
// listOrganizationCompanyIds, which answers with the whole install.
// The companies whose tk4849 watcher should run. includeWatcherOff widens it to
// every company MOMAS operates, whether or not the watcher is switched on.
async function listOperatedCompanyIds({ includeWatcherOff = false } = {}) {
  const { rows } = await pool.query(
    `SELECT DISTINCT pocstars_company_id AS company_id
       FROM organizations
      WHERE pocstars_company_id ~ '^[0-9]+$'
        AND status IS DISTINCT FROM 'discovered'
        AND (presence_watcher_enabled OR $1)`,
    [includeWatcherOff],
  );
  return rows.map((row: any) => Number(row.company_id));
}

// Every slug already spoken for. The company import needs these before it can
// derive slugs of its own, because a vendor company named after an
// organization somebody already created by hand is the ordinary case, not the
// exceptional one.
async function listOrganizationSlugs() {
  const { rows } = await pool.query("SELECT slug FROM organizations");
  return rows.map((row: any) => String(row.slug));
}

// A vendor company IS an organization on this platform, so discovery writes the
// organizations table directly rather than a shadow registry that would then
// have to be kept in step with it. Landing them here also closes the
// enumeration loop: listOrganizationCompanyIds feeds the next sync, so a
// company only has to be discovered once.
//
// Two rules make this safe to run on every sync:
//   - It only ever inserts. Once a company is an organization here, its name,
//     seats and status are things a human sets in MOMAS, and the vendor is not
//     the authority on any of them - a rename in our UI must not be reverted by
//     a five-minute sync.
//   - It lands the organization as 'discovered', never 'active'. Importing a
//     company is not the same as taking responsibility for operating it.
async function importPocstarsCompanies(companies: Array<{
  companyId: number;
  name: string;
  slug: string;
  radioSeats: number;
  platformRadioSeats: number;
}>) {
  const imported: any[] = [];
  let skipped = 0;
  if (!Array.isArray(companies) || !companies.length) return { imported, skipped };

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    for (const company of companies) {
      // ON CONFLICT carries no target on purpose: the company id and the slug
      // both have unique indexes, and either one already being taken means the
      // same thing here - somebody got there first, leave their row alone.
      const { rows } = await client.query(
        `INSERT INTO organizations (
           name, slug, status, all_states, pocstars_company_id, pocstars_company_name,
           radio_seats, platform_radio_seats, pocstars_imported_at
         )
         VALUES ($1,$2,'discovered',false,$3,$4,$5,$6,NOW())
         ON CONFLICT DO NOTHING
         RETURNING *`,
        [
          company.name,
          company.slug,
          String(company.companyId),
          company.name,
          Math.max(1, Number(company.radioSeats) || 2),
          Math.max(0, Number(company.platformRadioSeats) || 0),
        ],
      );
      if (rows[0]) imported.push(rows[0]);
      else skipped += 1;
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
  return { imported, skipped };
}

// Which organization owns each vendor company, for attributing a radio that
// sits in no group at all.
async function organizationIdsByCompanyId() {
  const { rows } = await pool.query(
    `SELECT id, pocstars_company_id AS company_id
       FROM organizations
      WHERE pocstars_company_id ~ '^[0-9]+$'`,
  );
  return new Map<string, number>(
    rows.map((row: any) => [String(row.company_id), Number(row.id)]),
  );
}

// Group ids the registry has seen. Their vendor company is the only handle we
// have on a company no organization records.
async function listRegistryGroupIds() {
  const { rows } = await pool.query(
    "SELECT group_id FROM pocstars_groups WHERE active ORDER BY group_id",
  );
  return rows
    .map((row: any) => Number(row.group_id))
    .filter((groupId: number) => Number.isSafeInteger(groupId) && groupId > 0);
}

// Presence-only refresh from a voice-plane snapshot. The database plane cannot
// see who is online, so this exists to fill that one gap and does nothing else:
// no allocation, no membership, no stale-marking. That restraint matters - the
// voice plane enumerates fewer radios than the database plane does, so running
// a full sync from it would deactivate any radio it cannot see.
// A presence delta pushed by the radio network, applied as it arrives. Unknown
// radios are ignored rather than created: the five-minute inventory sync owns
// which devices exist, and a handset that appears here but not there is one
// belonging to another tenant of this shared install.
// A handset reports its status about every 15 s, with gaps of up to a minute
// seen on the live network. Past this without a report, the heartbeat no longer
// counts as online.
const HEARTBEAT_FRESH_SQL = "INTERVAL '75 seconds'";

// What the tk4849 watcher saw, folded into the combined online answer: a radio
// is online when the watcher says so or its heartbeat is fresh. Radios of an
// organization that has switched the watcher off are left to heartbeats alone.
// One statement for the whole batch, however many radios it carries.
async function applyWatcherPresence(
  entries: Array<{ uid: number | string; online: boolean }>,
  queryable: { query: typeof pool.query } = pool,
) {
  const latest = new Map<string, boolean>();
  for (const entry of entries) {
    const id = String(entry.uid);
    if (/^\d+$/.test(id)) latest.set(id, Boolean(entry.online));
  }
  if (!latest.size) return 0;
  const result = await queryable.query(
    `WITH v AS (
       SELECT * FROM unnest($1::text[], $2::boolean[]) AS v(id, online)
     ), next AS (
       SELECT d.device_id, v.online,
              v.online OR COALESCE(d.heartbeat_at > NOW() - ${HEARTBEAT_FRESH_SQL}, false) AS combined
         FROM devices d
         JOIN v ON v.id = d.device_id
         LEFT JOIN organizations o ON o.id = d.organization_id
        WHERE d.pocstars_managed
          AND COALESCE(o.presence_watcher_enabled, true)
     )
     UPDATE devices d
        SET pocstars_watcher_online = next.online,
            pocstars_online = next.combined,
            pocstars_last_seen_at = CASE WHEN next.online THEN NOW() ELSE d.pocstars_last_seen_at END
       FROM next
      WHERE d.device_id = next.device_id
        AND (d.pocstars_watcher_online IS DISTINCT FROM next.online
             OR d.pocstars_online IS DISTINCT FROM next.combined)`,
    [[...latest.keys()], [...latest.values()]],
  );
  return result.rowCount || 0;
}

async function applyPocstarsPresence(entries: Array<{ uid: number; online: boolean }>) {
  return applyWatcherPresence(entries);
}

async function refreshPocstarsPresence(inventory: any) {
  if (!Array.isArray(inventory?.radios)) {
    throw new Error("The radio network returned an invalid presence snapshot.");
  }
  // Other dispatcher consoles appear in group membership but are not devices,
  // exactly as in the full sync.
  const entries = inventory.radios
    .filter((radio: any) => /^\d+$/.test(String(radio.id || "")) && Number(radio.role) !== 3)
    .map((radio: any) => ({ uid: String(radio.id), online: Boolean(radio.online) }));
  const devicesUpdated = await applyWatcherPresence(entries);
  return {
    radiosSeen: inventory.radios.length,
    devicesUpdated,
    online: entries.filter((entry: any) => entry.online).length,
    observedAt: inventory.observedAt || new Date().toISOString(),
  };
}

// Handset heartbeats from the bridge. A recent one makes the radio online
// whatever the watcher says; an old one (from the bridge's catch-up read) only
// records battery and signal. Older reports never overwrite newer ones.
async function applyHeartbeats(beats: Array<{ uid: string; battery: number | null; signal: number | null; at: number }>) {
  const latest = new Map<string, { at: number; battery: number | null; signal: number | null }>();
  for (const beat of beats) {
    const id = String(beat.uid);
    if (!/^\d+$/.test(id) || !Number.isFinite(beat.at)) continue;
    const known = latest.get(id);
    if (!known || beat.at > known.at) latest.set(id, beat);
  }
  if (!latest.size) return { updated: 0, cameOnline: [] as string[] };
  const ids = [...latest.keys()];
  const values = [...latest.values()];
  const { rows } = await pool.query(
    `WITH v AS (
       SELECT id, to_timestamp(at / 1000.0) AS at, battery, signal
         FROM unnest($1::text[], $2::float8[], $3::int[], $4::int[]) AS v(id, at, battery, signal)
     ), before AS (
       SELECT d.device_id, d.pocstars_online AS was_online
         FROM devices d JOIN v ON v.id = d.device_id
        WHERE d.pocstars_managed
     )
     UPDATE devices d
        SET heartbeat_at = v.at,
            battery_level = v.battery,
            signal_level = v.signal,
            pocstars_online = CASE WHEN v.at > NOW() - ${HEARTBEAT_FRESH_SQL} THEN true ELSE d.pocstars_online END,
            pocstars_last_seen_at = GREATEST(d.pocstars_last_seen_at, v.at)
       FROM v, before
      WHERE d.device_id = v.id AND before.device_id = d.device_id
        AND (d.heartbeat_at IS NULL OR d.heartbeat_at < v.at)
      RETURNING d.device_id, before.was_online, d.pocstars_online`,
    [ids, values.map((v) => v.at), values.map((v) => v.battery), values.map((v) => v.signal)],
  );
  return {
    updated: rows.length,
    cameOnline: rows.filter((row: any) => row.pocstars_online && !row.was_online).map((row: any) => String(row.device_id)),
  };
}

// The other half of heartbeat presence: a radio that has stopped reporting, and
// that the watcher does not vouch for, goes offline. Radios that have never sent
// a heartbeat are left to the watcher entirely.
async function sweepStaleHeartbeats() {
  const { rows } = await pool.query(
    `UPDATE devices
        SET pocstars_online = false
      WHERE pocstars_managed
        AND pocstars_online
        AND NOT COALESCE(pocstars_watcher_online, false)
        AND heartbeat_at IS NOT NULL
        AND heartbeat_at < NOW() - ${HEARTBEAT_FRESH_SQL}
      RETURNING device_id`,
  );
  return rows.map((row: any) => String(row.device_id));
}

async function presenceWatcherEnabled(organizationId: number) {
  const { rows } = await pool.query(
    "SELECT presence_watcher_enabled FROM organizations WHERE id = $1",
    [organizationId],
  );
  return rows[0]?.presence_watcher_enabled !== false;
}

// Switching the watcher off hands the organization's radios to heartbeats at
// once: whatever the watcher last said is dropped, so a radio it alone kept
// online does not stay online forever.
async function setPresenceWatcherEnabled(organizationId: number, enabled: boolean) {
  const { rows } = await pool.query(
    `UPDATE organizations SET presence_watcher_enabled = $2, updated_at = NOW()
      WHERE id = $1
      RETURNING id, name, pocstars_company_id, presence_watcher_enabled`,
    [organizationId, enabled],
  );
  if (!rows[0]) return null;
  if (!enabled) {
    await pool.query(
      `UPDATE devices
          SET pocstars_watcher_online = NULL,
              pocstars_online = COALESCE(heartbeat_at > NOW() - ${HEARTBEAT_FRESH_SQL}, false)
        WHERE organization_id = $1 AND pocstars_managed`,
      [organizationId],
    );
  }
  return rows[0];
}

async function getPocstarsDispatcherName(dispatcherUid: string) {
  const { rows } = await pool.query(
    "SELECT name FROM pocstars_dispatchers WHERE dispatcher_uid = $1",
    [String(dispatcherUid)],
  );
  return rows[0]?.name ? String(rows[0].name) : null;
}

// Platform-pool inventory sync. POCSTARS has no tenant concept, so the whole
// visible network lands in a platform-level registry: groups go to
// pocstars_groups, radios become pool devices (organization_id NULL) until a
// platform admin assigns their group — or the radio itself — to an
// organization. Radios whose group is already assigned follow it automatically.
//
// The whole network is ~700 radios across every tenant. This used to walk them
// one at a time - four to six statements each, several thousand in all, every
// one a round trip to the database - inside a single transaction. A run took
// about nineteen minutes and held row locks on the devices table throughout,
// so presence updates queued behind it for minutes at a time. It now reads and
// locks what it needs in a few queries, decides each radio in memory with
// exactly the rules below, and writes the outcome in a handful of bulk
// statements. Same decisions, same order, about twenty round trips.
async function syncPocstarsPlatformInventory(inventory: any) {
  const dispatcherUid = String(inventory?.dispatcher?.id || "");
  if (!dispatcherUid || !Array.isArray(inventory?.groups) || !Array.isArray(inventory?.radios)) {
    throw new Error("The radio network returned an invalid inventory snapshot.");
  }
  // Who is online is a property of the voice plane. A snapshot taken from the
  // vendor database knows which handsets exist and which channels they sit on
  // but nothing about presence, so it must leave the presence columns as it
  // found them rather than reporting the whole fleet offline.
  const presenceKnown = inventory.presenceKnown !== false;

  const groups = inventory.groups
    .map((group: any) => ({
      id: String(group.id || ""),
      name: String(group.name || `Group ${group.id}`),
      type: Number(group.type || 0),
      // The vendor company that owns the talk group. This is what lets a
      // channel find its organization without anybody claiming it by hand.
      companyId: /^\d+$/.test(String(group.companyId || "")) ? String(group.companyId) : null,
    }))
    .filter((group: any) => /^\d+$/.test(group.id));
  // One row per group for the bulk writes, folded the way repeated sequential
  // upserts would have left it: the last name and type win, and the company
  // is the last one the vendor actually named.
  const groupRows = new Map<string, any>();
  for (const group of groups) {
    const earlier = groupRows.get(group.id);
    groupRows.set(group.id, { ...group, companyId: group.companyId ?? earlier?.companyId ?? null });
  }
  const uniqueGroups = [...groupRows.values()];

  // Read-only and untouched by this sync, so it is resolved once, up front.
  // Which organization owns each vendor company. A radio that sits in no
  // claimed group used to be unattributable however well we knew its company;
  // now that companies are organizations here, it is not.
  const organizationByCompany = await organizationIdsByCompanyId();

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      `INSERT INTO pocstars_dispatchers (dispatcher_uid, name)
       VALUES ($1,$2)
       ON CONFLICT (dispatcher_uid) DO UPDATE SET name = EXCLUDED.name`,
      [dispatcherUid, String(inventory.dispatcher?.name || dispatcherUid)],
    );

    let groupsCreated = 0;
    if (uniqueGroups.length) {
      const { rows } = await client.query(
        `INSERT INTO pocstars_groups (group_id, name, type, source_dispatcher_uid, company_id, active, last_seen_at)
         SELECT g.id, g.name, g.type, $5, g.company_id, true, NOW()
           FROM unnest($1::text[], $2::text[], $3::int[], $4::text[]) AS g(id, name, type, company_id)
         ON CONFLICT (group_id) DO UPDATE SET
           name = EXCLUDED.name,
           type = EXCLUDED.type,
           source_dispatcher_uid = EXCLUDED.source_dispatcher_uid,
           company_id = COALESCE(EXCLUDED.company_id, pocstars_groups.company_id),
           active = true,
           last_seen_at = NOW()
         RETURNING (xmax = 0) AS inserted`,
        [
          uniqueGroups.map((group) => group.id),
          uniqueGroups.map((group) => group.name),
          uniqueGroups.map((group) => group.type),
          uniqueGroups.map((group) => group.companyId),
          dispatcherUid,
        ],
      );
      groupsCreated = rows.filter((row: any) => row.inserted).length;
      // Keep an already-claimed channel's name in step with the vendor.
      await client.query(
        `UPDATE channels c
            SET name = g.name, updated_at = NOW()
           FROM unnest($1::text[], $2::text[]) AS g(id, name)
          WHERE c.pocstars_group_id = g.id AND c.name IS DISTINCT FROM g.name`,
        [uniqueGroups.map((group) => group.id), uniqueGroups.map((group) => group.name)],
      );
    }
    // Every snapshot entry that was not a first sighting counted as an update.
    const groupsUpdated = groups.length - groupsCreated;
    const seenGroupIds = groups.map((group: any) => group.id);
    if (seenGroupIds.length) {
      await client.query(
        `UPDATE pocstars_groups SET active = false
          WHERE source_dispatcher_uid = $1 AND NOT (group_id = ANY($2::text[]))`,
        [dispatcherUid, seenGroupIds],
      );
    }

    // Channels follow their vendor company, exactly as radios do. Every company
    // the sync enumerates is already an organization here, so a talk group's
    // owner is known without anybody claiming it by hand - and claiming each
    // one by hand is the whole job this removes.
    //
    // Two rules, both borrowed from the radio path because the reasoning is the
    // same. A channel row that already exists is a decision somebody made here
    // and is never touched, so an operator's assignment always outranks the
    // company. And a group whose company maps to no organization is left in the
    // registry unclaimed rather than guessed at.
    const claims = new Map<string, { organizationId: number; name: string }>();
    for (const group of groups) {
      if (!group.companyId || claims.has(group.id)) continue;
      const organizationId = organizationByCompany.get(group.companyId);
      if (!organizationId) continue;
      claims.set(group.id, { organizationId, name: group.name || `Channel ${group.id}` });
    }
    let channelsClaimed = 0;
    if (claims.size) {
      const { rowCount } = await client.query(
        // DO NOTHING is the rule, not an optimisation: a group already claimed
        // belongs to whoever claimed it, whether that was an operator or an
        // earlier cycle, and it is also what makes this safe against a manual
        // claim landing while the sync is mid-run.
        `INSERT INTO channels (organization_id, name, pocstars_group_id, provision_state)
         SELECT c.organization_id, c.name, c.group_id, 'ready'
           FROM unnest($1::int[], $2::text[], $3::text[]) WITH ORDINALITY AS c(organization_id, name, group_id, ord)
          ORDER BY c.ord
         ON CONFLICT (pocstars_group_id) WHERE pocstars_group_id IS NOT NULL
         DO NOTHING`,
        [
          [...claims.values()].map((claim) => claim.organizationId),
          [...claims.values()].map((claim) => claim.name),
          [...claims.keys()],
        ],
      );
      channelsClaimed = rowCount || 0;
    }

    // Channels already claimed by an organization - including any just claimed
    // above, so a newly discovered channel carries its radios on this same run
    // rather than the next one. Radios in these groups follow the owner.
    const { rows: claimedChannels } = await client.query(
      `SELECT id, organization_id, unit_id, pocstars_group_id FROM channels
        WHERE pocstars_group_id IS NOT NULL`,
    );
    const unitByGroup = new Map<string, { channelId: number; unitId: number | null; organizationId: number }>();
    for (const channel of claimedChannels) {
      unitByGroup.set(String(channel.pocstars_group_id), {
        channelId: Number(channel.id),
        unitId: channel.unit_id ? Number(channel.unit_id) : null,
        organizationId: Number(channel.organization_id),
      });
    }

    const membershipsByRadio = new Map<string, string[]>();
    const groupById = new Map<string, any>(groups.map((group: any) => [group.id, group]));
    for (const membership of inventory.memberships || []) {
      const radioId = String(membership.radioId || "");
      const groupId = String(membership.groupId || "");
      if (!/^\d+$/.test(radioId) || !groupById.has(groupId)) continue;
      const current = membershipsByRadio.get(radioId) || [];
      if (!current.includes(groupId)) current.push(groupId);
      membershipsByRadio.set(radioId, current);
    }

    // Every row any radio could touch, read and locked once: the radios
    // themselves, and the rows holding their IMEIs, which are the only rows
    // the re-flash rule below can retire.
    const radioIds = inventory.radios
      .map((radio: any) => String(radio.id || ""))
      .filter((radioId: string) => /^\d+$/.test(radioId));
    const radioImeis = inventory.radios
      .map((radio: any) => (radio.imei ? String(radio.imei).trim() : ""))
      .filter(Boolean);
    const { rows: lockedRows } = await client.query(
      `SELECT * FROM devices
        WHERE device_id = ANY($1::text[])
           OR (imei = ANY($2::text[]) AND pocstars_managed = true)
        ORDER BY device_id
          FOR UPDATE`,
      [radioIds, radioImeis],
    );
    // The working copy every decision reads from and writes to, so each radio
    // sees exactly what the one before it left behind.
    const rowsById = new Map<string, any>(lockedRows.map((row: any) => [String(row.device_id), { ...row }]));
    const presentAtStart = new Set<string>(rowsById.keys());
    const upserted = new Set<string>();
    const superseded = new Set<string>();

    let radiosCreated = 0;
    let radiosUpdated = 0;
    let radiosSuperseded = 0;
    let pooled = 0;
    let dispatchersSkipped = 0;
    const seenRadioIds: string[] = [];

    for (const radio of inventory.radios) {
      const radioId = String(radio.id || "");
      if (!/^\d+$/.test(radioId)) continue;
      // Other dispatcher consoles show up in group membership; they are not
      // field radios and must not be imported as devices.
      if (Number(radio.role) === 3) {
        dispatchersSkipped += 1;
        continue;
      }
      const existing = rowsById.get(radioId);
      const membershipIds = membershipsByRadio.get(radioId) || [];
      const radioCompanyId = /^\d+$/.test(String(radio.companyId || ""))
        ? String(radio.companyId)
        : null;
      const radioImei = radio.imei ? String(radio.imei).trim() : null;

      // IMEI-first reconciliation. The vendor issues a fresh uid when a handset
      // is re-flashed or re-provisioned, and the uid is what every MOMAS row
      // keys on - so without this the same physical radio arrives as a brand
      // new pool device while its old row goes stale, and an organization
      // silently loses a handset it is still holding in its hand.
      //
      // Only the MOMAS-side facts move across. The history stays with the old
      // device_id, which is the honest record: the vendor considers it a
      // different user, and those locations and recordings really were made
      // under it. The uid remains the storage key; the IMEI is how we recognise
      // the hardware behind two of them.
      let predecessor: any = null;
      if (!existing && radioImei) {
        for (const row of rowsById.values()) {
          if (row.imei === radioImei && String(row.device_id) !== radioId && row.pocstars_managed === true) {
            predecessor = row;
            break;
          }
        }
      }
      const prior = existing || predecessor;

      let organizationId: number | null = prior?.organization_id
        ? Number(prior.organization_id)
        : null;
      let unitId: number | null = prior?.unit_id ? Number(prior.unit_id) : null;

      if (organizationId) {
        // Assigned radio: keep its organization. Re-derive the unit only from
        // groups mapped inside that same organization, preserving a still-valid
        // assignment first.
        const validUnitIds = membershipIds
          .map((groupId) => unitByGroup.get(groupId))
          .filter((entry) => entry && entry.organizationId === organizationId)
          .map((entry) => entry!.unitId);
        if (!unitId || !validUnitIds.includes(unitId)) {
          unitId = validUnitIds[0] ?? unitId ?? null;
        }
      } else {
        // Pool radio: follow an assigned group if one exists, otherwise stay
        // platform-level until an admin decides.
        const assignedGroupId = membershipIds
          .slice()
          .sort((left, right) => {
            const typeDifference = Number(groupById.get(left)?.type || 0) - Number(groupById.get(right)?.type || 0);
            return typeDifference || Number(left) - Number(right);
          })
          .find((groupId) => unitByGroup.has(groupId));
        if (assignedGroupId) {
          const target = unitByGroup.get(assignedGroupId)!;
          organizationId = target.organizationId;
          unitId = target.unitId;
        } else {
          // The vendor company, second and not first. A claimed channel is a
          // decision somebody made here, and it must keep outranking the
          // company the radio happens to sit in - otherwise importing a company
          // would quietly pull radios back off the channels an operator had
          // already given them away on.
          //
          // Where it does apply, this is what stops another tenant's handsets
          // from sitting in our allocatable pool looking like spare hardware.
          const companyOrganizationId = radioCompanyId
            ? organizationByCompany.get(radioCompanyId)
            : undefined;
          if (companyOrganizationId) organizationId = companyOrganizationId;
          else pooled += 1;
        }
      }

      // An IMEI identifies one handset, so it has to be released by the old row
      // before the new one can take it. Both rows are written in the same
      // transaction below, so a failure leaves the old row intact and still
      // owning the radio, instead of two rows owning it or neither.
      if (predecessor) {
        Object.assign(predecessor, {
          imei: null,
          active: false,
          pocstars_online: false,
          pocstars_superseded_by: radioId,
        });
        superseded.add(String(predecessor.device_id));
        radiosSuperseded += 1;
      }

      if (existing) {
        // What the upsert's ON CONFLICT clause did to a row already there.
        Object.assign(existing, {
          organization_id: organizationId,
          unit_id: unitId,
          name: String(radio.name || `Radio ${radioId}`),
          device_type: existing.device_type ?? "handheld",
          active: true,
          // Seen again: whatever made it disappear before, it is back, and a
          // stale marker here would keep flagging a working radio as an orphan.
          pocstars_missing_since: null,
          pocstars_managed: true,
          pocstars_online: presenceKnown ? Boolean(radio.online) : existing.pocstars_online,
          pocstars_source_dispatcher_uid: dispatcherUid,
          // Only the database plane carries the IMEI (the voice plane's contact
          // list has no account), so keep the known value when a sync omits it.
          imei: radioImei ?? existing.imei,
          // A radio's company changes when a platform admin reassigns it, and
          // the vendor is the authority on where it ended up.
          pocstars_company_id: radioCompanyId ?? existing.pocstars_company_id,
        });
        radiosUpdated += 1;
      } else {
        rowsById.set(radioId, {
          device_id: radioId,
          organization_id: organizationId,
          unit_id: unitId,
          name: String(radio.name || `Radio ${radioId}`),
          // Inherited only when this row is replacing a re-registered handset;
          // null on an ordinary radio.
          operator: predecessor?.operator || null,
          device_type: predecessor?.device_type || "handheld",
          notes: predecessor?.notes || null,
          active: true,
          pocstars_missing_since: null,
          pocstars_managed: true,
          pocstars_online: presenceKnown ? Boolean(radio.online) : null,
          pocstars_source_dispatcher_uid: dispatcherUid,
          imei: radioImei,
          pocstars_company_id: radioCompanyId,
          pocstars_superseded_by: null,
        });
        radiosCreated += 1;
      }
      upserted.add(radioId);
      seenRadioIds.push(radioId);
    }

    // Write the outcome. Rows that were here already are updated in place
    // (they are locked, so the working copy is exactly what they hold); rows
    // first seen this run are inserted. Columns this sync never sets are left
    // alone, and the seen-at stamps are taken from the database clock.
    const changed = [...rowsById.values()].filter(
      (row) => presentAtStart.has(String(row.device_id))
        && (upserted.has(String(row.device_id)) || superseded.has(String(row.device_id))),
    );
    if (changed.length) {
      await client.query(
        `UPDATE devices d SET
           organization_id = v.organization_id,
           unit_id = v.unit_id,
           name = v.name,
           device_type = v.device_type,
           active = v.active,
           pocstars_missing_since = CASE WHEN v.seen THEN NULL ELSE d.pocstars_missing_since END,
           pocstars_managed = v.pocstars_managed,
           pocstars_online = v.pocstars_online,
           pocstars_last_seen_at = CASE WHEN v.seen AND $14::boolean THEN NOW() ELSE d.pocstars_last_seen_at END,
           pocstars_source_dispatcher_uid = v.source_uid,
           imei = v.imei,
           pocstars_company_id = v.company_id,
           pocstars_superseded_by = v.superseded_by
         FROM unnest($1::text[], $2::int[], $3::int[], $4::text[], $5::text[], $6::boolean[],
                     $7::boolean[], $8::boolean[], $9::text[], $10::text[], $11::text[], $12::text[],
                     $13::boolean[])
           AS v(device_id, organization_id, unit_id, name, device_type, active,
                pocstars_managed, pocstars_online, source_uid, imei, company_id, superseded_by, seen)
        WHERE d.device_id = v.device_id`,
        [
          changed.map((row) => String(row.device_id)),
          changed.map((row) => row.organization_id ?? null),
          changed.map((row) => row.unit_id ?? null),
          changed.map((row) => row.name ?? null),
          changed.map((row) => row.device_type ?? null),
          changed.map((row) => row.active ?? null),
          changed.map((row) => row.pocstars_managed ?? null),
          changed.map((row) => row.pocstars_online ?? null),
          changed.map((row) => row.pocstars_source_dispatcher_uid ?? null),
          changed.map((row) => row.imei ?? null),
          changed.map((row) => row.pocstars_company_id ?? null),
          changed.map((row) => row.pocstars_superseded_by ?? null),
          changed.map((row) => upserted.has(String(row.device_id))),
          presenceKnown,
        ],
      );
    }
    const created = [...rowsById.values()].filter((row) => !presentAtStart.has(String(row.device_id)));
    if (created.length) {
      // ON CONFLICT covers a radio that someone added by hand between the read
      // above and this write; it updates exactly as the sync always has.
      await client.query(
        `INSERT INTO devices (
           device_id, organization_id, unit_id, name, company, operator,
           device_type, notes, active, pocstars_managed, pocstars_online,
           pocstars_last_seen_at, pocstars_source_dispatcher_uid, imei,
           pocstars_company_id, pocstars_superseded_by
         )
         SELECT v.device_id, v.organization_id, v.unit_id, v.name, NULL, v.operator,
                v.device_type, v.notes, v.active, true, v.pocstars_online,
                CASE WHEN $15::boolean THEN NOW() ELSE NULL END,
                v.source_uid, v.imei, v.company_id, v.superseded_by
           FROM unnest($1::text[], $2::int[], $3::int[], $4::text[], $5::text[], $6::text[],
                       $7::text[], $8::boolean[], $9::boolean[], $10::text[], $11::text[],
                       $12::text[], $13::text[], $14::int[])
             AS v(device_id, organization_id, unit_id, name, operator, device_type,
                  notes, active, pocstars_online, source_uid, imei, company_id, superseded_by, ord)
          ORDER BY v.ord
         ON CONFLICT (device_id) DO UPDATE SET
           organization_id = EXCLUDED.organization_id,
           unit_id = EXCLUDED.unit_id,
           name = EXCLUDED.name,
           operator = devices.operator,
           device_type = COALESCE(devices.device_type, EXCLUDED.device_type),
           active = true,
           pocstars_missing_since = NULL,
           pocstars_managed = true,
           pocstars_online = CASE WHEN $15::boolean THEN EXCLUDED.pocstars_online ELSE devices.pocstars_online END,
           pocstars_last_seen_at = CASE WHEN $15::boolean THEN NOW() ELSE devices.pocstars_last_seen_at END,
           pocstars_source_dispatcher_uid = EXCLUDED.pocstars_source_dispatcher_uid,
           imei = COALESCE(EXCLUDED.imei, devices.imei),
           pocstars_company_id = COALESCE(EXCLUDED.pocstars_company_id, devices.pocstars_company_id)`,
        [
          created.map((row) => String(row.device_id)),
          created.map((row) => row.organization_id ?? null),
          created.map((row) => row.unit_id ?? null),
          created.map((row) => row.name ?? null),
          created.map((row) => row.operator ?? null),
          created.map((row) => row.device_type ?? null),
          created.map((row) => row.notes ?? null),
          created.map((row) => row.active ?? null),
          created.map((row) => row.pocstars_online ?? null),
          created.map((row) => row.pocstars_source_dispatcher_uid ?? null),
          created.map((row) => row.imei ?? null),
          created.map((row) => row.pocstars_company_id ?? null),
          created.map((row) => row.pocstars_superseded_by ?? null),
          created.map((_, index) => index),
          presenceKnown,
        ],
      );
    }

    // Mirror vendor group membership onto the claimed channels of the radio's
    // own organization, so a tenant's channel list reflects the radio network
    // without anyone re-entering it.
    const touchedRadioIds = [...upserted];
    if (touchedRadioIds.length) {
      await client.query(
        `DELETE FROM channel_devices cd USING channels c
          WHERE cd.channel_id = c.id AND cd.device_id = ANY($1::text[])
            AND c.pocstars_group_id IS NOT NULL`,
        [touchedRadioIds],
      );
      const channelPairs: Array<[number, string]> = [];
      const membershipRows: Array<[string, string, string | null, number | null]> = [];
      for (const radioId of touchedRadioIds) {
        const organizationId = rowsById.get(radioId)?.organization_id
          ? Number(rowsById.get(radioId).organization_id)
          : null;
        const membershipIds = membershipsByRadio.get(radioId) || [];
        if (organizationId) {
          for (const groupId of membershipIds) {
            const target = unitByGroup.get(groupId);
            if (!target || target.organizationId !== organizationId) continue;
            channelPairs.push([target.channelId, radioId]);
          }
        }
        for (const groupId of membershipIds) {
          const group = groupById.get(groupId);
          membershipRows.push([radioId, groupId, group?.name || null, group?.type ?? null]);
        }
      }
      if (channelPairs.length) {
        await client.query(
          `INSERT INTO channel_devices (channel_id, device_id)
           SELECT * FROM unnest($1::int[], $2::text[])
           ON CONFLICT DO NOTHING`,
          [channelPairs.map((pair) => pair[0]), channelPairs.map((pair) => pair[1])],
        );
      }
      await client.query(
        "DELETE FROM pocstars_radio_group_memberships WHERE device_id = ANY($1::text[])",
        [touchedRadioIds],
      );
      if (membershipRows.length) {
        await client.query(
          `INSERT INTO pocstars_radio_group_memberships (
             device_id, group_id, group_name, group_type, last_seen_at
           )
           SELECT m.device_id, m.group_id, m.group_name, m.group_type, NOW()
             FROM unnest($1::text[], $2::text[], $3::text[], $4::int[])
               AS m(device_id, group_id, group_name, group_type)`,
          [
            membershipRows.map((row) => row[0]),
            membershipRows.map((row) => row[1]),
            membershipRows.map((row) => row[2]),
            membershipRows.map((row) => row[3]),
          ],
        );
      }
    }

    const staleParams: any[] = [dispatcherUid];
    let staleSql = `
      UPDATE devices
         SET active = false,
             pocstars_online = false,
             -- COALESCE, so this records when the radio first went missing
             -- rather than when the most recent sync noticed it again. The
             -- console reports the age of the disappearance, and a radio that
             -- has been gone a week should not look like it went this minute.
             pocstars_missing_since = COALESCE(pocstars_missing_since, NOW())
       WHERE pocstars_managed = true
         AND pocstars_source_dispatcher_uid = $1`;
    if (seenRadioIds.length) {
      staleParams.push(seenRadioIds);
      staleSql += " AND NOT (device_id = ANY($2::text[]))";
    }
    const staleResult = await client.query(staleSql, staleParams);

    const summary = {
      dispatcher: inventory.dispatcher,
      groupsFound: groups.length,
      groupsCreated,
      groupsUpdated,
      radiosFound: inventory.radios.length,
      radiosCreated,
      radiosUpdated,
      radiosMarkedInactive: staleResult.rowCount,
      // Handsets the vendor re-registered under a new uid, recognised by IMEI
      // and carried across rather than left behind as a stale row.
      radiosSuperseded,
      dispatchersSkipped,
      pooled,
      channelsClaimed,
      companiesImported: inventory.companiesImported || [],
      source: String(inventory.source || "voice"),
      presenceKnown,
      observedAt: inventory.observedAt || new Date().toISOString(),
    };
    await client.query(
      `UPDATE pocstars_dispatchers
          SET last_sync_at = NOW(), last_sync_summary = $2::jsonb
        WHERE dispatcher_uid = $1`,
      [dispatcherUid, JSON.stringify(summary)],
    );
    await client.query("COMMIT");
    return summary;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

// Platform-admin choice: attach a POCSTARS group to an organization as a unit
// and pull that group's pool radios into it.
// Claiming a group for an organization. The channel takes the vendor group's
// name and nothing else: the group id is the identity, and the inventory sync
// copies the vendor's name back over this row every cycle, so a local label
// chosen here would quietly revert within minutes. Renaming is done through
// PUT /api/org/channels/:id, which renames on the network first.
async function assignPocstarsGroupToOrganization({ group_id, organization_id, group_company_id }: {
  group_id: string;
  organization_id: number;
  // The vendor company that actually owns this talk group. Supplied by the
  // caller because only the bridge can resolve it.
  group_company_id?: number | null;
}) {
  const groupId = String(group_id);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows: groups } = await client.query(
      "SELECT * FROM pocstars_groups WHERE group_id = $1 FOR UPDATE",
      [groupId],
    );
    const group = groups[0];
    if (!group) throw new Error("That channel is not in the registry. Run a sync first.");
    const { rows: organizations } = await client.query(
      "SELECT id, name FROM organizations WHERE id = $1",
      [organization_id],
    );
    if (!organizations[0]) throw new Error("The selected organization could not be found.");

    const { rows: existingChannels } = await client.query(
      `SELECT c.id, c.organization_id, o.name AS organization_name
         FROM channels c JOIN organizations o ON o.id = c.organization_id
        WHERE c.pocstars_group_id = $1`,
      [groupId],
    );
    const existingChannel = existingChannels[0];
    if (existingChannel && Number(existingChannel.organization_id) !== Number(organization_id)) {
      throw new Error(`Channel ${group.name} is already claimed by ${existingChannel.organization_name}.`);
    }

    // An organization must own the company its channels live in, or its
    // dispatcher seats are leased from a company that cannot reach them - the
    // seat signs in fine and then has no membership of the group it was asked
    // to monitor. Creating an organization provisions it a company up front,
    // which is right for a new customer and wrong for one that already has an
    // estate on the network: the provisioned company is a placeholder, and the
    // first inherited channel is what reveals where the organization really is.
    const claimedCompanyId = Number(group_company_id);
    if (Number.isSafeInteger(claimedCompanyId) && claimedCompanyId > 0) {
      const { rows: orgRows } = await client.query(
        "SELECT pocstars_company_id FROM organizations WHERE id = $1",
        [organization_id],
      );
      const ownCompanyId = Number(orgRows[0]?.pocstars_company_id) || null;

      if (ownCompanyId && ownCompanyId !== claimedCompanyId) {
        // Is the organization's own company still an empty placeholder? Only
        // then is it safe to correct silently.
        const { rows: inUse } = await client.query(
          `SELECT
             (SELECT COUNT(*) FROM devices d
               WHERE d.organization_id = $1 AND d.pocstars_managed) AS radios,
             (SELECT COUNT(*) FROM channels c
               WHERE c.organization_id = $1 AND c.pocstars_group_id IS NOT NULL
                 AND c.pocstars_group_id <> $2) AS channels`,
          [organization_id, groupId],
        );
        const holdsSomething = Number(inUse[0]?.radios || 0) > 0 || Number(inUse[0]?.channels || 0) > 0;
        if (holdsSomething) {
          throw new Error(
            `${organizations[0].name} already has radios on company ${ownCompanyId}, but `
            + `${group.name} belongs to company ${claimedCompanyId}. Move the channel or the radios first.`,
          );
        }
        await client.query(
          "UPDATE organizations SET pocstars_company_id = $2, updated_at = NOW() WHERE id = $1",
          [organization_id, String(claimedCompanyId)],
        );
      } else if (!ownCompanyId) {
        await client.query(
          "UPDATE organizations SET pocstars_company_id = $2, updated_at = NOW() WHERE id = $1",
          [organization_id, String(claimedCompanyId)],
        );
      }
    }

    let channelId: number;
    if (existingChannel) {
      channelId = Number(existingChannel.id);
    } else {
      const { rows } = await client.query(
        `INSERT INTO channels (organization_id, name, pocstars_group_id, provision_state)
         VALUES ($1,$2,$3,'ready')
         RETURNING id`,
        [organization_id, group.name || `Channel ${groupId}`, groupId],
      );
      channelId = Number(rows[0].id);
    }

    // Claim this group's unallocated radios for the organization, then mirror
    // their membership onto the new channel.
    const { rows: moved } = await client.query(
      `UPDATE devices d
          SET organization_id = $2
         FROM pocstars_radio_group_memberships m
        WHERE m.device_id = d.device_id
          AND m.group_id = $1
          AND d.organization_id IS NULL
        RETURNING d.device_id`,
      [groupId, organization_id],
    );
    await client.query(
      `INSERT INTO channel_devices (channel_id, device_id)
       SELECT $1, d.device_id
         FROM pocstars_radio_group_memberships m
         JOIN devices d ON d.device_id = m.device_id
        WHERE m.group_id = $2 AND d.organization_id = $3
       ON CONFLICT DO NOTHING`,
      [channelId, groupId, organization_id],
    );

    await client.query("COMMIT");
    return {
      group_id: groupId,
      group_name: group.name,
      organization_id: Number(organization_id),
      channel_id: channelId,
      radiosMoved: moved.length,
    };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

// Release a channel back to the registry. Assignment was one-way, so a channel
// pointed at the wrong company could only be corrected in the database. This is
// the inverse of assignPocstarsGroupToOrganization: the claim record goes, and
// the radios it pulled in go back to the unallocated pool. The talk group on
// the radio network is untouched - releasing a claim is not retiring a channel.
async function unassignPocstarsGroup(group_id: string) {
  const groupId = String(group_id);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows: channels } = await client.query(
      `SELECT c.id, c.name, c.organization_id, o.name AS organization_name
         FROM channels c
         JOIN organizations o ON o.id = c.organization_id
        WHERE c.pocstars_group_id = $1
        FOR UPDATE OF c`,
      [groupId],
    );
    const channel = channels[0];
    if (!channel) throw new Error("That channel is not assigned to any company.");

    // Only radios this group brought in. A handset that also sits on another
    // channel the company still holds stays where it is.
    const { rows: released } = await client.query(
      `UPDATE devices d
          SET organization_id = NULL, unit_id = NULL
        WHERE d.organization_id = $2
          AND EXISTS (
            SELECT 1 FROM pocstars_radio_group_memberships m
             WHERE m.device_id = d.device_id AND m.group_id = $1)
          AND NOT EXISTS (
            SELECT 1 FROM pocstars_radio_group_memberships m2
              JOIN channels c2 ON c2.pocstars_group_id = m2.group_id
             WHERE m2.device_id = d.device_id
               AND c2.organization_id = $2
               AND c2.pocstars_group_id <> $1)
        RETURNING d.device_id`,
      [groupId, channel.organization_id],
    );
    for (const device of released) {
      await client.query("DELETE FROM channel_devices WHERE device_id = $1", [device.device_id]);
    }
    await client.query("DELETE FROM channels WHERE id = $1", [channel.id]);
    await client.query("COMMIT");
    return {
      group_id: groupId,
      channel_id: Number(channel.id),
      channel_name: channel.name,
      organization_id: Number(channel.organization_id),
      organization_name: channel.organization_name,
      radiosReleased: released.length,
    };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function listPocstarsRegistry() {
  const [{ rows: dispatchers }, { rows: groups }, { rows: pool_radios }] = await Promise.all([
    pool.query("SELECT * FROM pocstars_dispatchers ORDER BY dispatcher_uid"),
    pool.query(
      // Assignment lives on channels - units carried it before channels
      // existed, and the migration above moved every mapping across. Reading
      // units here meant a successful assignment still displayed as
      // unassigned, so the button looked broken and got pressed again.
      `SELECT g.*,
              c.id AS channel_id,
              c.name AS channel_name,
              c.unit_id,
              ou.name AS unit_name,
              c.organization_id,
              o.name AS organization_name,
              (SELECT COUNT(*)::int FROM pocstars_radio_group_memberships m WHERE m.group_id = g.group_id) AS radio_count
         FROM pocstars_groups g
         LEFT JOIN channels c ON c.pocstars_group_id = g.group_id
         LEFT JOIN organizations o ON o.id = c.organization_id
         LEFT JOIN organization_units ou ON ou.id = c.unit_id
        ORDER BY g.active DESC, g.name`,
    ),
    pool.query(
      `SELECT d.device_id, d.name, d.active, d.pocstars_online, d.pocstars_last_seen_at,
              COALESCE(
                (SELECT json_agg(json_build_object('group_id', m.group_id, 'group_name', m.group_name))
                   FROM pocstars_radio_group_memberships m WHERE m.device_id = d.device_id),
                '[]'::json
              ) AS memberships
         FROM devices d
        WHERE d.pocstars_managed = true AND d.organization_id IS NULL
        ORDER BY d.pocstars_online DESC NULLS LAST, d.name`,
    ),
  ]);
  return { dispatchers, groups, pool_radios };
}

// The whole radio estate in one read, for the platform's "who owns what" view.
// Membership comes from the vendor sync rather than channel_devices, because a
// group can hold radios that were added outside MOMAS - that is exactly what the
// view has to show.
async function listRadioNetwork() {
  const [{ rows: organizations }, { rows: channels }, { rows: foreign }, { rows: radios }] = await Promise.all([
    pool.query(
      `SELECT o.id, o.name, o.status, o.radio_seats, o.pocstars_company_id,
              COUNT(d.device_id)::int AS radio_count,
              COUNT(d.device_id) FILTER (WHERE d.pocstars_online)::int AS online_count
         FROM organizations o
         LEFT JOIN devices d ON d.organization_id = o.id AND d.pocstars_managed AND d.active
        GROUP BY o.id
        ORDER BY COUNT(d.device_id) DESC, o.name`,
    ),
    pool.query(
      `SELECT c.id, c.name, c.organization_id, c.unit_id, ou.name AS unit_name,
              c.pocstars_group_id, c.provision_state,
              COUNT(m.device_id)::int AS radio_count,
              COUNT(m.device_id) FILTER (WHERE d.pocstars_online)::int AS online_count
         FROM channels c
         LEFT JOIN organization_units ou ON ou.id = c.unit_id
         LEFT JOIN pocstars_radio_group_memberships m ON m.group_id = c.pocstars_group_id
         LEFT JOIN devices d ON d.device_id = m.device_id
        WHERE c.active
        GROUP BY c.id, ou.name
        ORDER BY c.name`,
    ),
    pool.query(
      `SELECT c.id AS channel_id, d.organization_id, COUNT(*)::int AS radio_count
         FROM channels c
         JOIN pocstars_radio_group_memberships m ON m.group_id = c.pocstars_group_id
         JOIN devices d ON d.device_id = m.device_id
        WHERE c.active AND d.organization_id IS DISTINCT FROM c.organization_id
        GROUP BY c.id, d.organization_id`,
    ),
    pool.query(
      `SELECT d.device_id, d.name, d.imei, d.organization_id, d.pocstars_online, d.pocstars_last_seen_at,
              COALESCE(array_agg(c.id ORDER BY c.name) FILTER (WHERE c.id IS NOT NULL), '{}') AS channel_ids
         FROM devices d
         LEFT JOIN pocstars_radio_group_memberships m ON m.device_id = d.device_id
         LEFT JOIN channels c ON c.pocstars_group_id = m.group_id AND c.active
        WHERE d.pocstars_managed AND d.active
        GROUP BY d.device_id
        ORDER BY d.name`,
    ),
  ]);
  return { organizations, channels, foreign, radios };
}

async function upsertDevice({ device_id, name, company, operator, device_type, notes, active, organization_id, unit_id }) {
  const { rows } = await pool.query(
    `INSERT INTO devices (device_id, organization_id, unit_id, name, company, operator, device_type, notes, active)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
     ON CONFLICT (device_id) DO UPDATE SET
       organization_id = EXCLUDED.organization_id,
       unit_id     = EXCLUDED.unit_id,
       name        = EXCLUDED.name,
       company     = EXCLUDED.company,
       operator    = EXCLUDED.operator,
       device_type = EXCLUDED.device_type,
       notes       = EXCLUDED.notes,
       -- On a radio the network owns, "active" means "the vendor still lists
       -- it", which is not something a person editing a form can know. Letting
       -- the form write it produced a fight nobody could win: the sync marked a
       -- vanished radio inactive, saving any other field on it set active back
       -- to true, and the next sync marked it inactive again. Hand-created
       -- devices have no such authority behind them and stay editable.
       active      = CASE WHEN devices.pocstars_managed THEN devices.active
                          ELSE EXCLUDED.active END
     RETURNING *`,
    [device_id, organization_id || null, unit_id || null, name || null, company || null, operator || null, device_type || null, notes || null, active ?? true],
  );
  return rows[0];
}

// A radio that was just created on the radio network. Unlike upsertDevice this
// marks the row pocstars_managed, so the inventory sync reconciles it like any
// other radio instead of leaving it as a hand-entered row that never resolves.
async function upsertPocstarsDevice({
  device_id, organization_id, unit_id, name, operator, device_type, notes, imei,
}) {
  const { rows } = await pool.query(
    `INSERT INTO devices (
       device_id, organization_id, unit_id, name, operator, device_type, notes,
       imei, active, pocstars_managed, pocstars_online
     )
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,true,true,NULL)
     ON CONFLICT (device_id) DO UPDATE SET
       organization_id = EXCLUDED.organization_id,
       unit_id         = EXCLUDED.unit_id,
       name            = EXCLUDED.name,
       operator        = EXCLUDED.operator,
       device_type     = EXCLUDED.device_type,
       notes           = EXCLUDED.notes,
       imei            = COALESCE(EXCLUDED.imei, devices.imei),
       active          = true,
       pocstars_managed = true
     RETURNING *`,
    [device_id, organization_id || null, unit_id || null, name || null,
     operator || null, device_type || "handheld", notes || null,
     imei ? String(imei).trim() : null],
  );
  return rows[0];
}

async function getDevice(device_id) {
  const { rows } = await pool.query("SELECT * FROM devices WHERE device_id = $1", [device_id]);
  return rows[0] ?? null;
}

async function updateDeviceFields(device_id, { name, operator, device_type = undefined, notes, active }: any) {
  const { rows } = await pool.query(
    `UPDATE devices SET
       name        = COALESCE($2, name),
       operator    = COALESCE($3, operator),
       device_type = COALESCE($4, device_type),
       notes       = COALESCE($5, notes),
       -- Same rule as upsertDevice: the sync owns "active" on a managed radio.
       active      = CASE WHEN pocstars_managed THEN active
                          ELSE COALESCE($6, active) END
     WHERE device_id = $1
     RETURNING *`,
    [device_id, name ?? null, operator ?? null, device_type ?? null, notes ?? null, active ?? null],
  );
  return rows[0] ?? null;
}

// One statement for the whole selection; returns how many rows changed.
async function setDeviceTypes(deviceIds: string[], deviceType: string) {
  const { rowCount } = await pool.query(
    `UPDATE devices SET device_type = $2
      WHERE device_id = ANY($1::text[]) AND device_type IS DISTINCT FROM $2`,
    [deviceIds, deviceType],
  );
  return rowCount ?? 0;
}

async function deleteDevice(device_id) {
  const { rowCount } = await pool.query(
    "DELETE FROM devices WHERE device_id = $1",
    [device_id],
  );
  return rowCount > 0;
}

// ── Drone registry ────────────────────────────────────────────────────────────

async function listDrones(scope: any = {}) {
  const vals = [];
  const conds = ["1=1"];
  if (scope.organizationId) {
    conds.push(`d.organization_id = $${vals.length + 1}`);
    vals.push(scope.organizationId);
  }
  if (scope.unitId) {
    conds.push(`d.unit_id = $${vals.length + 1}`);
    vals.push(scope.unitId);
  } else if (scope.assignedOnly) {
    // Same rule as radios: members who don't manage the org see only drones
    // placed in a unit.
    conds.push("d.unit_id IS NOT NULL");
  }
  const { rows } = await pool.query(
    `SELECT d.*, o.name AS organization_name, ou.name AS unit_name, ou.type AS unit_type
       FROM drones d
       LEFT JOIN organizations o ON o.id = d.organization_id
       LEFT JOIN organization_units ou ON ou.id = d.unit_id
      WHERE ${conds.join(" AND ")}
      ORDER BY d.sysid ASC`,
    vals,
  );
  return rows;
}

async function upsertDrone({ sysid, name, registration, model, operator, notes, active, organization_id, unit_id }) {
  const { rows } = await pool.query(
    `INSERT INTO drones (sysid, organization_id, unit_id, name, registration, model, operator, notes, active)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
     ON CONFLICT (sysid) DO UPDATE SET
       organization_id = EXCLUDED.organization_id,
       unit_id      = EXCLUDED.unit_id,
       name         = EXCLUDED.name,
       registration = EXCLUDED.registration,
       model        = EXCLUDED.model,
       operator     = EXCLUDED.operator,
       notes        = EXCLUDED.notes,
       active       = EXCLUDED.active
     RETURNING *`,
    [
      sysid,
      organization_id || null,
      unit_id || null,
      name || null,
      registration || null,
      model || null,
      operator || null,
      notes || null,
      active ?? true,
    ],
  );
  return rows[0];
}

async function getDrone(sysid) {
  const { rows } = await pool.query("SELECT * FROM drones WHERE sysid = $1", [sysid]);
  return rows[0] ?? null;
}

async function updateDroneFields(sysid, { name, registration, model, operator, notes, active }) {
  const { rows } = await pool.query(
    `UPDATE drones SET
       name         = COALESCE($2, name),
       registration = COALESCE($3, registration),
       model        = COALESCE($4, model),
       operator     = COALESCE($5, operator),
       notes        = COALESCE($6, notes),
       active       = COALESCE($7, active)
     WHERE sysid = $1
     RETURNING *`,
    [sysid, name ?? null, registration ?? null, model ?? null, operator ?? null, notes ?? null, active ?? null],
  );
  return rows[0] ?? null;
}

async function deleteDrone(sysid) {
  const { rowCount } = await pool.query("DELETE FROM drones WHERE sysid = $1", [sysid]);
  return rowCount > 0;
}

// ── Drone telemetry (last-known position) ──────────────────────────────────────

/** Persist the latest telemetry snapshot for one drone. */
async function upsertDroneTelemetry(s) {
  await pool.query(
    `INSERT INTO drone_telemetry
       (sysid, lat, lon, alt_m, relative_alt_m, heading_deg, ground_speed_ms,
        satellites, gps_fix, armed, mav_type, system_status, custom_mode,
        battery_pct, battery_voltage, first_seen, last_seen, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,
             to_timestamp($16/1000.0), to_timestamp($17/1000.0), NOW())
     ON CONFLICT (sysid) DO UPDATE SET
       lat = EXCLUDED.lat, lon = EXCLUDED.lon, alt_m = EXCLUDED.alt_m,
       relative_alt_m = EXCLUDED.relative_alt_m, heading_deg = EXCLUDED.heading_deg,
       ground_speed_ms = EXCLUDED.ground_speed_ms, satellites = EXCLUDED.satellites,
       gps_fix = EXCLUDED.gps_fix, armed = EXCLUDED.armed, mav_type = EXCLUDED.mav_type,
       system_status = EXCLUDED.system_status, custom_mode = EXCLUDED.custom_mode,
       battery_pct = EXCLUDED.battery_pct, battery_voltage = EXCLUDED.battery_voltage,
       last_seen = EXCLUDED.last_seen, updated_at = NOW()`,
    [
      s.sysid, s.lat, s.lon, s.alt_m, s.relative_alt_m, s.heading_deg,
      s.ground_speed_ms, s.satellites, s.gps_fix, s.armed, s.mav_type,
      s.system_status, s.custom_mode, s.battery_pct, s.battery_voltage,
      s.first_seen, s.last_seen,
    ],
  );
}

/** Load all persisted telemetry snapshots, with epoch-ms timestamps. */
async function listDroneTelemetry() {
  const { rows } = await pool.query(
    `SELECT *,
            (EXTRACT(EPOCH FROM first_seen) * 1000)::bigint AS first_seen_ms,
            (EXTRACT(EPOCH FROM last_seen)  * 1000)::bigint AS last_seen_ms
       FROM drone_telemetry`,
  );
  return rows;
}

// ── Radio position history ─────────────────────────────────────────────────────

/** Store new radio fixes. A fix already stored for that GPS time is skipped. */
async function insertRadioPositions(rows) {
  if (!rows.length) return;
  const vals = [];
  const tuples = rows.map((row) => {
    vals.push(row.device_id, row.lat, row.lon, row.observed_at, row.received_at);
    const n = vals.length;
    return `($${n - 4}, $${n - 3}, $${n - 2}, $${n - 1}, $${n})`;
  });
  await pool.query(
    `INSERT INTO radio_positions (device_id, lat, lon, observed_at, received_at)
     VALUES ${tuples.join(", ")}
     ON CONFLICT (device_id, observed_at) DO NOTHING`,
    vals,
  );
}

/** The newest stored fix per radio, so a restart does not make every fix look new. */
async function latestRadioPositions() {
  const { rows } = await pool.query(
    `SELECT DISTINCT ON (device_id) device_id, lat, lon, observed_at, received_at
       FROM radio_positions
      ORDER BY device_id, observed_at DESC`,
  );
  return rows;
}

/** One radio's fixes since a moment, oldest first. */
async function listRadioTrack(deviceId, since) {
  const { rows } = await pool.query(
    `SELECT lat, lon, observed_at, received_at
       FROM radio_positions
      WHERE device_id = $1 AND received_at >= $2
      ORDER BY observed_at ASC
      LIMIT 5000`,
    [deviceId, since],
  );
  return rows;
}

/**
 * Several radios' fixes since a moment, in one query, oldest first, with at
 * most about `maxPoints` per radio. One limit across every radio kept the
 * oldest rows, so with many alarmed radios the newest part of each route -
 * the part that matters - was the part cut. Each radio keeps its last
 * `RECENT_FULL` fixes in full and every n-th fix before that.
 */
const RECENT_FULL = 120;
async function listRadioTracks(deviceIds, since, maxPoints = 600) {
  const { rows } = await pool.query(
    `SELECT device_id, lat, lon, observed_at, received_at
       FROM (
         SELECT device_id, lat, lon, observed_at, received_at,
                row_number() OVER (PARTITION BY device_id ORDER BY observed_at DESC) AS age_rank,
                count(*) OVER (PARTITION BY device_id) AS total
           FROM radio_positions
          WHERE device_id = ANY($1) AND received_at >= $2
       ) ranked
      WHERE age_rank <= $3
         OR age_rank % GREATEST(1, CEIL((total - $3)::numeric / GREATEST(1, $4 - $3)))::int = 0
      ORDER BY device_id, observed_at ASC`,
    [deviceIds, since, RECENT_FULL, maxPoints],
  );
  return rows;
}

/** One radio's fixes taken between two moments, for replaying a shift. */
async function listRadioTrackBetween(deviceId, from, to) {
  const { rows } = await pool.query(
    `SELECT lat, lon, observed_at
       FROM radio_positions
      WHERE device_id = $1 AND observed_at >= $2 AND observed_at <= $3
      ORDER BY observed_at ASC
      LIMIT 25000`,
    [deviceId, from, to],
  );
  return rows;
}

/**
 * Every radio that reported between two moments: how many fixes, when, where
 * on average, and how far apart its fixes spread (metres, the larger of the
 * north-south and east-west extent). The spread is what tells a radio that
 * went somewhere from one that sat on a desk drifting. deviceIds null means
 * every radio.
 */
async function radioReplaySummary(deviceIds, from, to) {
  const { rows } = await pool.query(
    `SELECT device_id, count(*)::int AS fixes,
            min(observed_at) AS first_at, max(observed_at) AS last_at,
            avg(lat) AS lat, avg(lon) AS lon,
            111320 * greatest(max(lat) - min(lat), (max(lon) - min(lon)) * cos(radians(avg(lat)))) AS extent_m
       FROM radio_positions
      WHERE observed_at >= $1 AND observed_at <= $2 AND ($3::text[] IS NULL OR device_id = ANY($3::text[]))
      GROUP BY device_id`,
    [from, to, deviceIds],
  );
  return rows;
}

/**
 * Fixes for several radios between two moments, thinned to at most one per
 * radio per bucketSec, oldest first. A day of 3-second fixes is more than a
 * browser needs to draw a route; one every 15-30 s still follows the roads.
 */
async function radioReplayTracks(deviceIds, from, to, bucketSec) {
  const { rows } = await pool.query(
    `SELECT DISTINCT ON (device_id, floor(extract(epoch FROM observed_at) / $4))
            device_id, lat, lon, observed_at
       FROM radio_positions
      WHERE observed_at >= $1 AND observed_at <= $2 AND device_id = ANY($3::text[])
      ORDER BY device_id, floor(extract(epoch FROM observed_at) / $4), observed_at
      LIMIT 200000`,
    [from, to, deviceIds, bucketSec],
  );
  return rows;
}

/**
 * Where radios have been: fixes since a moment, binned into a grid of roughly
 * cellM-metre squares, with when each square was last visited and by how many
 * radios. deviceIds null means every radio.
 */
async function radioCoverage(deviceIds, since, cellDeg) {
  const { rows } = await pool.query(
    `SELECT floor(lat / $3)::bigint AS gy, floor(lon / $3)::bigint AS gx,
            count(*)::int AS fixes, count(DISTINCT device_id)::int AS radios,
            max(observed_at) AS last_at
       FROM radio_positions
      WHERE observed_at >= $1 AND ($2::text[] IS NULL OR device_id = ANY($2::text[]))
      GROUP BY 1, 2
      LIMIT 20000`,
    [since, deviceIds, cellDeg],
  );
  return rows;
}

/** Reports waiting for review, newest first, for grouping into events. */
async function listReviewQueue(organizationId = null) {
  const { rows } = await queryWithRetry(
    `SELECT * FROM source_items
      WHERE status = 'needs_review'
        AND created_at > NOW() - INTERVAL '60 days'
        AND ($1::int IS NULL OR organization_id IS NULL OR organization_id = $1)
      ORDER BY created_at DESC
      LIMIT 1000`,
    [organizationId],
  );
  return rows;
}

/** Recent fixes for many radios at once, so a map that opens can start playing. */
async function listRecentRadioPoints(deviceIds, since) {
  const { rows } = await pool.query(
    `SELECT device_id, lat, lon, observed_at
       FROM radio_positions
      WHERE received_at >= $1 AND ($2::text[] IS NULL OR device_id = ANY($2::text[]))
      ORDER BY observed_at ASC
      LIMIT 20000`,
    [since, deviceIds],
  );
  return rows;
}

async function pruneRadioPositions(before) {
  const { rowCount } = await pool.query("DELETE FROM radio_positions WHERE received_at < $1", [before]);
  return rowCount;
}

// ── Organizations / users ────────────────────────────────────────────────────

function slugify(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

async function getUserByEmail(email) {
  const { rows } = await pool.query("SELECT * FROM users WHERE lower(email) = lower($1)", [email]);
  return rows[0] ?? null;
}

async function getUserById(id) {
  const { rows } = await pool.query(
    `SELECT id, email, name, platform_role, must_change_password, status, created_at, sessions_valid_after,
            phone_allowed, app_pin_hash IS NOT NULL AS has_app_pin, duress_password_hash IS NOT NULL AS has_panic_password,
            duress_pin_hash IS NOT NULL AS has_panic_pin
       FROM users WHERE id = $1`,
    [id],
  );
  return rows[0] ?? null;
}

async function getMembershipsForUser(userId) {
  const { rows } = await pool.query(
    `SELECT m.organization_id, m.role, m.unit_id, m.scope_level,
            o.name, o.slug, o.status, o.all_states, o.modules,
            u.name AS unit_name, u.type AS unit_type, u.state AS unit_state,
            COUNT(os.state)::int AS state_count
       FROM organization_memberships m
       JOIN organizations o ON o.id = m.organization_id
       LEFT JOIN organization_units u ON u.id = m.unit_id
       LEFT JOIN organization_states os ON os.organization_id = o.id
      WHERE m.user_id = $1
      GROUP BY m.organization_id, m.role, m.unit_id, m.scope_level, o.name, o.slug, o.status, o.all_states, o.modules, u.name, u.type, u.state
      ORDER BY o.name`,
    [userId],
  );
  return rows;
}

async function getMembership(organizationId, userId) {
  const { rows } = await pool.query(
    `SELECT m.*, u.name AS unit_name, u.type AS unit_type, u.state AS unit_state
       FROM organization_memberships m
       LEFT JOIN organization_units u ON u.id = m.unit_id
      WHERE m.organization_id = $1 AND m.user_id = $2`,
    [organizationId, userId],
  );
  return rows[0] ?? null;
}

async function getStatesForOrganization(organizationId) {
  const { rows } = await pool.query(
    "SELECT state FROM organization_states WHERE organization_id = $1 ORDER BY state",
    [organizationId],
  );
  return rows.map((row) => row.state);
}

async function createOrganization({
  name,
  slug,
  all_states = false,
  states = [],
  status = "active",
  pocstars_company_id = null,
  pocstars_company_name = null,
  radio_seats = 2,
  platform_radio_seats = 1,
  modules = [...MODULES] as string[],
}) {
  const selectedModules = normalizeModules((Array.isArray(modules) ? modules : [...MODULES]).map((module) => String(module).toLowerCase()));
  if (!selectedModules.length) throw new Error("Select at least one module.");
  const finalSlug = slugify(slug || name);
  const { rows } = await pool.query(
    `INSERT INTO organizations (
       name, slug, status, all_states, pocstars_company_id, pocstars_company_name,
       radio_seats, platform_radio_seats, modules
     )
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
     RETURNING *`,
    [
      name,
      finalSlug,
      status,
      Boolean(all_states),
      pocstars_company_id ? String(pocstars_company_id) : null,
      pocstars_company_name || null,
      Math.max(1, Number(radio_seats) || 2),
      Math.max(0, Number(platform_radio_seats) || 0),
      selectedModules,
    ],
  );
  await setOrganizationStates(rows[0].id, states);
  return getOrganization(rows[0].id);
}

async function listOrganizations() {
  const { rows } = await pool.query(`
    SELECT o.*,
      COALESCE(json_agg(DISTINCT os.state) FILTER (WHERE os.state IS NOT NULL), '[]') AS states,
      COUNT(DISTINCT d.device_id)::int AS device_count,
      COUNT(DISTINCT m.user_id)::int AS user_count,
      COUNT(DISTINCT c.id)::int AS channel_count
    FROM organizations o
    LEFT JOIN organization_states os ON os.organization_id = o.id
    LEFT JOIN devices d ON d.organization_id = o.id
    LEFT JOIN organization_memberships m ON m.organization_id = o.id
    LEFT JOIN channels c ON c.organization_id = o.id
    GROUP BY o.id
    ORDER BY o.created_at DESC
  `);
  return rows;
}

async function getOrganization(id) {
  const { rows } = await pool.query(
    `SELECT o.*,
      COALESCE(json_agg(DISTINCT os.state) FILTER (WHERE os.state IS NOT NULL), '[]') AS states
     FROM organizations o
     LEFT JOIN organization_states os ON os.organization_id = o.id
     WHERE o.id = $1
     GROUP BY o.id`,
    [id],
  );
  return rows[0] ?? null;
}

async function updateOrganizationAccess(id, {
  all_states,
  states,
  status,
  name,
  pocstars_company_id,
  pocstars_company_name,
  radio_seats,
  platform_radio_seats,
  modules,
}) {
  // Promotion is the only way out of 'discovered'. Without this an operator
  // could set the status here instead and take on another operator's company
  // without the owner's decision, the audit row, or the seats that make the
  // company usable - every guard bypassed by editing one dropdown.
  if (status !== undefined && status !== null && String(status) !== DISCOVERED_STATUS) {
    const current = await getOrganization(id);
    if (current && String(current.status) === DISCOVERED_STATUS) {
      throw new Error(
        `${current.name} was discovered on the radio network. Promote it rather than changing its status.`,
      );
    }
  }

  let selectedModules;
  if (modules !== undefined) {
    selectedModules = normalizeModules((Array.isArray(modules) ? modules : []).map((module) => String(module).toLowerCase()));
    if (!selectedModules.length) throw new Error("Select at least one module.");
  }

  const { rows } = await pool.query(
    `UPDATE organizations
        SET all_states = COALESCE($2, all_states),
            status = COALESCE($3, status),
            name = COALESCE($4, name),
            pocstars_company_id = CASE WHEN $5::boolean THEN $6 ELSE pocstars_company_id END,
            pocstars_company_name = CASE WHEN $7::boolean THEN $8 ELSE pocstars_company_name END,
            radio_seats = COALESCE($9, radio_seats),
            platform_radio_seats = COALESCE($10, platform_radio_seats),
            modules = COALESCE($11, modules),
            updated_at = NOW()
      WHERE id = $1
      RETURNING *`,
    [
      id,
      all_states === undefined ? null : Boolean(all_states),
      status || null,
      name || null,
      pocstars_company_id !== undefined,
      pocstars_company_id ? String(pocstars_company_id) : null,
      pocstars_company_name !== undefined,
      pocstars_company_name || null,
      // Seats were set once at creation and then unreachable, so a company that
      // outgrew its allowance had no path that did not go through the database.
      radio_seats === undefined ? null : Math.max(1, Number(radio_seats) || 1),
      platform_radio_seats === undefined ? null : Math.max(0, Number(platform_radio_seats) || 0),
      selectedModules || null,
    ],
  );
  if (!rows[0]) return null;
  if (states !== undefined) await setOrganizationStates(id, states);
  return getOrganization(id);
}


function isDiscoveredOrganization(organization: any) {
  return String(organization?.status || "") === DISCOVERED_STATUS;
}

async function getOrganizationByCompanyId(companyId: number | string) {
  const { rows } = await pool.query(
    "SELECT * FROM organizations WHERE pocstars_company_id = $1",
    [String(companyId)],
  );
  return rows[0] ?? null;
}

// Chokepoint one of three. No membership means no login, which forecloses the
// whole external-admin question until somebody has deliberately promoted the
// organization - and it does so in one place rather than in every route that
// can reach a user.
async function assertOrganizationAcceptsUsers(organizationId: number) {
  const organization = await getOrganization(organizationId);
  if (organization && isDiscoveredOrganization(organization)) {
    throw new Error(
      `${organization.name} was discovered on the radio network and is not operated by EPAIL yet. `
      + "Promote it before adding users.",
    );
  }
}

// Taking responsibility for a discovered organization. This is the line between
// "a company we can see" and "a company we run": it is the moment its seat
// count stops being a record of what the vendor gave them and becomes an
// allocation we own, so the seat decision is made here rather than at import.
async function promoteDiscoveredOrganization(id: number, {
  radio_seats,
  platform_radio_seats,
  actorUserId = null,
}: {
  radio_seats?: number;
  platform_radio_seats?: number;
  actorUserId?: number | null;
} = {}) {
  const organization = await getOrganization(id);
  if (!organization) return null;
  if (!isDiscoveredOrganization(organization)) {
    throw new Error(`${organization.name} is already operated by EPAIL.`);
  }

  const tenantSeats = radio_seats === undefined
    ? Math.max(1, Number(organization.radio_seats) || 1)
    : Math.max(1, Number(radio_seats) || 1);
  const platformSeats = platform_radio_seats === undefined
    ? 0
    : Math.max(0, Number(platform_radio_seats) || 0);

  const { rows } = await pool.query(
    `UPDATE organizations
        SET status = 'active', radio_seats = $2, platform_radio_seats = $3, updated_at = NOW()
      WHERE id = $1 AND status = $4
      RETURNING *`,
    [id, tenantSeats, platformSeats, DISCOVERED_STATUS],
  );
  if (!rows[0]) throw new Error("That organization was promoted by somebody else already.");

  await createAuditLog({
    organization_id: id,
    actor_user_id: actorUserId,
    action: "organization.promoted",
    target_type: "organization",
    target_id: String(id),
    metadata: {
      pocstars_company_id: organization.pocstars_company_id || null,
      seats_before: Number(organization.radio_seats) || null,
      radio_seats: tenantSeats,
      platform_radio_seats: platformSeats,
    },
  });
  return getOrganization(id);
}

// Everything a deletion would take with it, counted before anything is taken.
// Deleting a company is the one irreversible act on this page, so the console
// shows this first and the delete itself acts on exactly these rows.
async function getOrganizationDeletionImpact(id) {
  const organization = await getOrganization(id);
  if (!organization) return null;
  const { rows } = await pool.query(
    `SELECT
       (SELECT COUNT(*)::int FROM organization_memberships WHERE organization_id = $1) AS members,
       (SELECT COUNT(*)::int FROM devices WHERE organization_id = $1) AS radios,
       (SELECT COUNT(*)::int FROM channels WHERE organization_id = $1) AS channels,
       (SELECT COUNT(*)::int FROM organization_units WHERE organization_id = $1) AS units,
       (SELECT COUNT(*)::int FROM channels
         WHERE organization_id = $1 AND pocstars_group_id IS NOT NULL) AS claimed_groups,
       (SELECT COUNT(*)::int FROM geofences WHERE organization_id = $1) AS geofences,
       (SELECT COUNT(*)::int FROM operational_alerts WHERE organization_id = $1) AS alerts,
       (SELECT COUNT(*)::int FROM audit_logs WHERE organization_id = $1) AS audit_entries,
       (SELECT COUNT(*)::int FROM users u
         WHERE u.platform_role = 'none'
           AND EXISTS (SELECT 1 FROM organization_memberships m
                        WHERE m.user_id = u.id AND m.organization_id = $1)
           AND NOT EXISTS (SELECT 1 FROM organization_memberships m
                            WHERE m.user_id = u.id AND m.organization_id <> $1)) AS accounts_deleted`,
    [id],
  );
  const companyId = organization.pocstars_company_id ? Number(organization.pocstars_company_id) : null;
  return {
    organization,
    counts: rows[0],
    radio: {
      company_id: companyId,
      // The vendor install is shared with other operators and keeps recordings
      // against its own ids, so the radio-network company is never deleted from
      // here. Saying which one is left behind is the honest version.
      shared_with: companyId ? await organizationsSharingCompanyId(companyId, id) : [],
    },
  };
}

// Deleting the organization row is enough for most of its data: memberships,
// states, units, channels, geofences, alerts and audit entries all cascade, and
// its radios fall back to organization_id NULL - the unallocated pool, which is
// where a returned handset belongs. The vendor company is deliberately left
// alone; see getOrganizationDeletionImpact.
async function deleteOrganization(id) {
  const impact = await getOrganizationDeletionImpact(id);
  if (!impact) return null;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // An account with no memberships still authenticates - it just sees an
    // empty console - so accounts that existed only for this company would
    // otherwise survive it as working logins.
    await client.query(
      `DELETE FROM users u
        WHERE u.platform_role = 'none'
          AND EXISTS (SELECT 1 FROM organization_memberships m
                       WHERE m.user_id = u.id AND m.organization_id = $1)
          AND NOT EXISTS (SELECT 1 FROM organization_memberships m
                           WHERE m.user_id = u.id AND m.organization_id <> $1)`,
      [id],
    );
    const { rowCount } = await client.query("DELETE FROM organizations WHERE id = $1", [id]);
    if (!rowCount) {
      await client.query("ROLLBACK");
      return null;
    }
    await client.query("COMMIT");
    return impact;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function setOrganizationStates(organizationId, states = []) {
  await pool.query("DELETE FROM organization_states WHERE organization_id = $1", [organizationId]);
  const clean = [...new Set((states || []).map((state) => String(state).trim()).filter(Boolean))];
  for (const state of clean) {
    await pool.query(
      `INSERT INTO organization_states (organization_id, state)
       VALUES ($1,$2)
       ON CONFLICT DO NOTHING`,
      [organizationId, state],
    );
  }
}

// Every account created through a console starts on a temporary password. This
// used to exempt platform admins, which was harmless while the only admin came
// from the VPS bootstrap and never passed through here - an invited admin would
// otherwise keep the password whoever invited them had typed.
async function createUser({ email, name, password, platform_role = "none", must_change_password = true }) {
  if (String(password || "").length < 8) {
    throw new Error("Enter a temporary password of at least 8 characters.");
  }
  const password_hash = await (Bun as any).password.hash(password, {
    algorithm: "bcrypt",
    cost: 10,
  });
  const { rows } = await pool.query(
    `INSERT INTO users (email, name, password_hash, platform_role, must_change_password)
     VALUES ($1,$2,$3,$4,$5)
     RETURNING id, email, name, platform_role, must_change_password, status, created_at`,
    [email.toLowerCase(), name || null, password_hash, platform_role, Boolean(must_change_password)],
  );
  return rows[0];
}

async function updateUserPassword(userId, password) {
  const password_hash = await (Bun as any).password.hash(password, {
    algorithm: "bcrypt",
    cost: 10,
  });
  const { rows } = await pool.query(
    `UPDATE users
        SET password_hash = $2,
            must_change_password = false,
            sessions_valid_after = NOW(),
            updated_at = NOW()
      WHERE id = $1
      RETURNING id, email, name, platform_role, must_change_password, status, created_at`,
    [userId, password_hash],
  );
  return rows[0] ?? null;
}

// ── Platform staff ──────────────────────────────────────────────────────────
// Staff are users with a platform_role above 'none'. They hold no organization
// membership: the tenancy line runs between the two, and getMembershipsForUser
// is what every scope check reads.

// Signed-in devices and devices waiting for approval, shown beside each person
// so an admin can see at a glance whose phone to sign out or approve.
const USER_SECURITY_COLUMNS = `
  phone_allowed,
  (SELECT COUNT(*)::int FROM user_sessions s WHERE s.user_id = users.id AND s.ended_at IS NULL) AS open_sessions,
  (SELECT COUNT(*)::int FROM user_devices d WHERE d.user_id = users.id AND d.status = 'pending') AS pending_devices`;

const PLATFORM_STAFF_COLUMNS =
  `id, email, name, platform_role, must_change_password, status, created_at, updated_at, ${USER_SECURITY_COLUMNS}`;

async function listPlatformStaff() {
  const { rows } = await pool.query(
    `SELECT ${PLATFORM_STAFF_COLUMNS}
       FROM users
      WHERE platform_role <> 'none'
      ORDER BY CASE platform_role WHEN 'admin' THEN 0 WHEN 'ops' THEN 1 ELSE 2 END,
               lower(coalesce(name, email))`,
  );
  return rows;
}

async function countPlatformOwners(excludeUserId = null) {
  const { rows } = await pool.query(
    `SELECT COUNT(*)::int AS count
       FROM users
      WHERE platform_role = 'admin' AND status = 'active' AND ($1::int IS NULL OR id <> $1)`,
    [excludeUserId],
  );
  return rows[0]?.count ?? 0;
}

/**
 * Invite somebody onto the platform side.
 *
 * An address that already belongs to a tenant user is refused rather than
 * promoted: their memberships would survive the change and leave an account
 * that is both platform staff and a member of one organization, which every
 * scope check in the codebase reads as "sees everything" and every org console
 * reads as "one of ours". A previously removed staffer has no memberships left,
 * so re-inviting them is allowed and simply restores the role.
 */
async function createPlatformStaff({ email, name, password, platform_role }) {
  const existing = await getUserByEmail(email);
  if (existing) {
    const memberships = await getMembershipsForUser(existing.id);
    if (memberships.length) {
      throw new Error(
        "That email already belongs to an organization user. Remove them from their organization first.",
      );
    }
    const { rows } = await pool.query(
      `UPDATE users SET platform_role = $2, updated_at = NOW() WHERE id = $1
       RETURNING ${PLATFORM_STAFF_COLUMNS}`,
      [existing.id, platform_role],
    );
    return rows[0];
  }
  if (!password) throw new Error("Enter a temporary password for the new platform user.");
  const user = await createUser({ email, name, password, platform_role, must_change_password: true });
  return user;
}

async function updatePlatformStaffRole(userId, platform_role) {
  const { rows } = await pool.query(
    `UPDATE users SET platform_role = $2, updated_at = NOW()
      WHERE id = $1 AND platform_role <> 'none'
      RETURNING ${PLATFORM_STAFF_COLUMNS}`,
    [userId, platform_role],
  );
  return rows[0] ?? null;
}

async function deletePlatformStaff(userId) {
  const { rows } = await pool.query(
    `DELETE FROM users WHERE id = $1 AND platform_role <> 'none'
     RETURNING ${PLATFORM_STAFF_COLUMNS}`,
    [userId],
  );
  return rows[0] ?? null;
}

/**
 * Audit entries that belong to no organization - staff changes, and any
 * platform act performed outside a tenant. listAuditLogs filters *by* org, so
 * without this these rows are written and never read by anything.
 *
 * Machine work shares this bucket and vastly outnumbers the human record: the
 * automatic inventory sync writes here every few minutes with a null actor, so
 * an unfiltered read buried every staff change under sync chatter. Rows are
 * kept when a person did them, or when they are administrative regardless of
 * actor - `platform.%` rows must survive the removal of the account that
 * performed them, which sets actor_user_id to null.
 */
async function listPlatformAuditLogs(limit = 100) {
  const { rows } = await pool.query(
    `SELECT a.*, u.email AS actor_email, u.name AS actor_name
       FROM audit_logs a
       LEFT JOIN users u ON u.id = a.actor_user_id
      WHERE a.organization_id IS NULL
        AND (a.actor_user_id IS NOT NULL OR a.action LIKE 'platform.%')
      ORDER BY a.created_at DESC
      LIMIT $1`,
    [limit],
  );
  return rows;
}

function assertCanJoinOrganization(user) {
  if (user && String(user.platform_role || "none") !== "none") {
    throw new Error("This email belongs to platform staff and cannot be added to an organization.");
  }
}

/**
 * Puts an account back on a temporary password: the person must choose a new
 * one at their next sign-in, and every device still signed in is signed out.
 */
async function restartTemporaryPassword(userId: number, password: string, name?: string | null) {
  if (String(password || "").length < 8) {
    throw new Error("Enter a temporary password of at least 8 characters.");
  }
  const password_hash = await (Bun as any).password.hash(password, { algorithm: "bcrypt", cost: 10 });
  await Promise.all([
    pool.query(
      `UPDATE users
          SET password_hash = $2,
              must_change_password = true,
              sessions_valid_after = NOW(),
              name = COALESCE(NULLIF($3, ''), name),
              updated_at = NOW()
        WHERE id = $1`,
      [userId, password_hash, name ?? null],
    ),
    pool.query(
      `UPDATE user_sessions SET ended_at = NOW(), end_reason = 'added back with a temporary password'
        WHERE user_id = $1 AND ended_at IS NULL`,
      [userId],
    ),
  ]);
}

/**
 * An account that already exists. Removing someone from their organization
 * keeps the account (and the password they chose), so adding them back used to
 * ignore the temporary password typed in the form and leave whoever added them
 * not knowing the password. An account with no organization left is treated
 * like a new one: it needs a temporary password and starts that flow again.
 * Someone still in an organization keeps their password; changing their role
 * must not lock them out.
 */
async function prepareExistingUser(user, { organization_id, name, password, allowCrossOrganization }) {
  assertCanJoinOrganization(user);
  const memberships = await getMembershipsForUser(user.id);
  // An organization admin must not be able to attach somebody else's account
  // to their tenant by guessing an email. Only a platform admin may place a
  // user who already belongs to another organization.
  if (
    !allowCrossOrganization &&
    memberships.some((membership: any) => Number(membership.organization_id) !== Number(organization_id))
  ) {
    throw new Error("That email already belongs to another organization.");
  }
  if (memberships.length) return { password_reset: false };
  if (!password) {
    throw new Error("This person was removed earlier. Enter a temporary password so they can sign back in.");
  }
  await restartTemporaryPassword(user.id, password, name);
  return { password_reset: true };
}

async function addOrganizationUser({ organization_id, email, name, password, role = "viewer" }) {
  await assertOrganizationAcceptsUsers(organization_id);
  let user = await getUserByEmail(email);
  if (!user) {
    user = await createUser({ email, name, password, platform_role: "none" });
  } else {
    await prepareExistingUser(user, { organization_id, name, password, allowCrossOrganization: true });
  }
  await pool.query(
    `INSERT INTO organization_memberships (organization_id, user_id, role)
     VALUES ($1,$2,$3)
     ON CONFLICT (organization_id, user_id) DO UPDATE SET role = EXCLUDED.role`,
    [organization_id, user.id, role],
  );
  return getUserById(user.id);
}

async function upsertOrganizationUser({
  organization_id,
  email,
  name,
  password,
  role = "viewer",
  unit_id = null,
  scope_level = "organization",
  allowCrossOrganization = false,
}) {
  await assertOrganizationAcceptsUsers(organization_id);
  let user = await getUserByEmail(email);
  let password_reset = false;
  if (!user) {
    if (!password) throw new Error("Enter a temporary password for new users.");
    user = await createUser({ email, name, password, platform_role: "none" });
  } else {
    ({ password_reset } = await prepareExistingUser(user, { organization_id, name, password, allowCrossOrganization }));
  }
  const finalUnitId = unit_id ? Number(unit_id) : null;
  await pool.query(
    `INSERT INTO organization_memberships (organization_id, user_id, role, unit_id, scope_level)
     VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (organization_id, user_id) DO UPDATE SET
       role = EXCLUDED.role,
       unit_id = EXCLUDED.unit_id,
       scope_level = EXCLUDED.scope_level`,
    [organization_id, user.id, role, finalUnitId, scope_level || (finalUnitId ? "unit" : "organization")],
  );
  return { ...(await getUserById(user.id)), password_reset };
}

/** Changes a member's role and unit in place. Their account and password are untouched. */
async function updateOrganizationMembership(organizationId, userId, { role, unit_id, scope_level }) {
  const { rowCount } = await pool.query(
    `UPDATE organization_memberships
        SET role = $3, unit_id = $4, scope_level = $5
      WHERE organization_id = $1 AND user_id = $2`,
    [organizationId, userId, role, unit_id, scope_level],
  );
  return rowCount > 0;
}

async function assignDeviceToOrganization(deviceId, organizationId) {
  const { rows } = await pool.query(
    `UPDATE devices SET organization_id = $2, unit_id = CASE WHEN $2::int IS NULL THEN NULL ELSE unit_id END WHERE device_id = $1 RETURNING *`,
    [deviceId, organizationId],
  );
  return rows[0] ?? null;
}

async function assignDeviceToUnit(deviceId, organizationId, unitId) {
  const { rows } = await pool.query(
    `UPDATE devices
        SET unit_id = $3
      WHERE device_id = $1 AND organization_id = $2
      RETURNING *`,
    [deviceId, organizationId, unitId || null],
  );
  return rows[0] ?? null;
}

async function listOrganizationUsers(organizationId) {
  const { rows } = await pool.query(
    `SELECT u.id, u.email, u.name, u.platform_role, u.status, u.created_at,
            m.role, m.unit_id, m.scope_level,
            ou.name AS unit_name, ou.type AS unit_type,
            ${USER_SECURITY_COLUMNS.replaceAll("users.id", "u.id").replace("phone_allowed", "u.phone_allowed")}
       FROM organization_memberships m
       JOIN users u ON u.id = m.user_id
       LEFT JOIN organization_units ou ON ou.id = m.unit_id
      WHERE m.organization_id = $1
      ORDER BY u.created_at DESC`,
    [organizationId],
  );
  return rows;
}

async function removeOrganizationUser(organizationId, userId) {
  const { rowCount } = await pool.query(
    `DELETE FROM organization_memberships WHERE organization_id = $1 AND user_id = $2`,
    [organizationId, userId],
  );
  return rowCount > 0;
}

async function getOrganizationScope(organizationId) {
  const organization = await getOrganization(organizationId);
  if (!organization) return null;
  return {
    organizationId,
    allStates: Boolean(organization.all_states),
    allowedStates: organization.all_states ? [] : await getStatesForOrganization(organizationId),
  };
}

async function listOrganizationUnits(organizationId) {
  const { rows } = await pool.query(
    `SELECT ou.*,
            parent.name AS parent_name,
            COUNT(DISTINCT child.id)::int AS child_count,
            COUNT(DISTINCT m.user_id)::int AS user_count,
            COUNT(DISTINCT d.device_id)::int AS device_count
       FROM organization_units ou
       LEFT JOIN organization_units parent ON parent.id = ou.parent_unit_id
       LEFT JOIN organization_units child ON child.parent_unit_id = ou.id
       LEFT JOIN organization_memberships m ON m.unit_id = ou.id
       LEFT JOIN devices d ON d.unit_id = ou.id
      WHERE ou.organization_id = $1
      GROUP BY ou.id, parent.name
      ORDER BY ou.created_at DESC`,
    [organizationId],
  );
  return rows;
}

async function getOrganizationUnit(organizationId, unitId) {
  const { rows } = await pool.query(
    "SELECT * FROM organization_units WHERE organization_id = $1 AND id = $2",
    [organizationId, unitId],
  );
  return rows[0] ?? null;
}

async function createOrganizationUnit({
  organization_id,
  parent_unit_id,
  name,
  type,
  state,
  lga,
  location,
  pocstars_group_id = null,
  pocstars_group_name = null,
}) {
  const { rows } = await pool.query(
    `INSERT INTO organization_units (
       organization_id, parent_unit_id, name, type, state, lga, location,
       pocstars_group_id, pocstars_group_name
     )
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
     RETURNING *`,
    [
      organization_id,
      parent_unit_id || null,
      name,
      type || null,
      state || null,
      lga || null,
      location || null,
      pocstars_group_id ? String(pocstars_group_id) : null,
      pocstars_group_name || null,
    ],
  );
  return rows[0];
}

async function updateOrganizationUnit(organizationId, unitId, {
  parent_unit_id,
  name,
  type,
  state,
  lga,
  location,
  pocstars_group_id = undefined,
  pocstars_group_name = undefined,
}) {
  const { rows } = await pool.query(
    `UPDATE organization_units
        SET parent_unit_id = $3,
            name = COALESCE($4, name),
            type = COALESCE($5, type),
            state = $6,
            lga = $7,
            location = $8,
            pocstars_group_id = CASE WHEN $9::boolean THEN $10 ELSE pocstars_group_id END,
            pocstars_group_name = CASE WHEN $11::boolean THEN $12 ELSE pocstars_group_name END,
            updated_at = NOW()
      WHERE organization_id = $1 AND id = $2
      RETURNING *`,
    [
      organizationId,
      unitId,
      parent_unit_id || null,
      name || null,
      type || null,
      state || null,
      lga || null,
      location || null,
      pocstars_group_id !== undefined,
      pocstars_group_id ? String(pocstars_group_id) : null,
      pocstars_group_name !== undefined,
      pocstars_group_name || null,
    ],
  );
  return rows[0] ?? null;
}

async function deleteOrganizationUnit(organizationId, unitId) {
  const { rowCount } = await pool.query(
    "DELETE FROM organization_units WHERE organization_id = $1 AND id = $2",
    [organizationId, unitId],
  );
  return rowCount > 0;
}

async function createAuditLog({ organization_id, actor_user_id, action, target_type, target_id, metadata = {} }) {
  const { rows } = await pool.query(
    `INSERT INTO audit_logs (organization_id, actor_user_id, action, target_type, target_id, metadata)
     VALUES ($1,$2,$3,$4,$5,$6)
     RETURNING *`,
    [organization_id || null, actor_user_id || null, action, target_type || null, target_id ? String(target_id) : null, metadata],
  );
  return rows[0];
}

async function listAuditLogs(organizationId, limit = 100) {
  const { rows } = await pool.query(
    `SELECT a.*, u.email AS actor_email, u.name AS actor_name
       FROM audit_logs a
       LEFT JOIN users u ON u.id = a.actor_user_id
      WHERE a.organization_id = $1
      ORDER BY a.created_at DESC
      LIMIT $2`,
    [organizationId, limit],
  );
  return rows;
}

/** What a purge would destroy. Recorded in the audit entry, since afterwards
 *  there is nothing left to count. */
async function countAllIncidents() {
  const { rows } = await pool.query(
    `SELECT (SELECT COUNT(*)::int FROM incidents)   AS incidents,
            (SELECT COUNT(*)::int FROM scrape_logs) AS scrape_logs`,
  );
  return rows[0] ?? { incidents: 0, scrape_logs: 0 };
}

/** Clear all incidents and scrape logs. */
async function clearAll() {
  await pool.query("DELETE FROM incidents");
  await pool.query("DELETE FROM scrape_logs");
  console.log("[DB] All incidents and scrape logs cleared");
}

export {
  pool,
  init,
  insertIncident,
  logScrape,
  upsertSourceItem,
  upsertSourceItems,
  markSourceItemProcessed,
  markSourceItemClassificationFailed,
  listSourceItems,
  countSourceItems,
  getSourceItem,
  updateSourceItemReview,
  linkSourceItemToIncident,
  getIncidents,
  countIncidents,
  existingExternalIds,
  existingProcessedSourceItemIds,
  externalIdsByUrl,
  processedSourceUrls,
  articleUrl,
  findMatchingIncidents,
  mergeIntoIncident,
  getStats,
  getById,
  getIncidentInScope,
  getIncidentEvidence,
  refreshSourceItemConfidence,
  refreshIncidentConfidence,
  listOsintSources,
  upsertOsintSource,
  deleteOsintSource,
  discoveredOsintSources,
  listWatchlists,
  upsertWatchlist,
  deleteWatchlist,
  upsertOsintEntities,
  listEntitiesForSourceItem,
  listOsintEntities,
  upsertOsintAlert,
  listOsintAlerts,
  updateOsintAlertStatus,
  recentSourceItems,
  getSourceAnalytics,
  getAdvancedSourceAnalytics,
  getOsintPipelineHealth,
  getOsintGraph,
  clearAll,
  countAllIncidents,
  listDevices,
  deviceTypeOf,
  setDeviceTypes,
  upsertDevice,
  upsertPocstarsDevice,
  getDevice,
  updateDeviceFields,
  deleteDevice,
  listDrones,
  upsertDrone,
  getDrone,
  updateDroneFields,
  deleteDrone,
  upsertDroneTelemetry,
  listDroneTelemetry,
  insertRadioPositions,
  latestRadioPositions,
  listRadioTrack,
  listRadioTracks,
  listRecentRadioPoints,
  listReviewQueue,
  listRadioTrackBetween,
  radioReplaySummary,
  radioReplayTracks,
  radioCoverage,
  pruneRadioPositions,
  getUserByEmail,
  getUserById,
  updateUserPassword,
  getMembershipsForUser,
  getMembership,
  getStatesForOrganization,
  createOrganization,
  listOrganizations,
  getOrganization,
  updateOrganizationAccess,
  getOrganizationDeletionImpact,
  deleteOrganization,
  createUser,
  addOrganizationUser,
  upsertOrganizationUser,
  assignDeviceToOrganization,
  assignDeviceToUnit,
  hasPocstarsDispatchers,
  listOrganizationCompanyIds,
  listOperatedCompanyIds,
  listOrganizationSlugs,
  getOrganizationByCompanyId,
  promoteDiscoveredOrganization,
  DISCOVERED_STATUS,
  importPocstarsCompanies,
  organizationIdsByCompanyId,
  listRegistryGroupIds,
  getPocstarsDispatcherName,
  refreshPocstarsPresence,
  applyPocstarsPresence,
  applyHeartbeats,
  sweepStaleHeartbeats,
  setPresenceWatcherEnabled,
  presenceWatcherEnabled,
  listMonitorableChannels,
  listChannels,
  getChannel,
  getOrganizationCompanyId,
  organizationsSharingCompanyId,
  setOrganizationCompanyId,
  anyClaimedGroupId,
  markChannelProvisioned,
  createChannel,
  updateChannel,
  deleteChannel,
  listChannelDevices,
  setChannelDevice,
  getDeviceChannelGroups,
  validateOrganizationChannels,
  setDeviceChannels,
  allocateDeviceToOrganization,
  syncPocstarsPlatformInventory,
  assignPocstarsGroupToOrganization,
  unassignPocstarsGroup,
  listPocstarsRegistry,
  listRadioNetwork,
  listOrganizationUsers,
  removeOrganizationUser,
  updateOrganizationMembership,
  getOrganizationScope,
  listOrganizationUnits,
  getOrganizationUnit,
  createOrganizationUnit,
  updateOrganizationUnit,
  deleteOrganizationUnit,
  createAuditLog,
  listAuditLogs,
  listPlatformAuditLogs,
  listPlatformStaff,
  countPlatformOwners,
  createPlatformStaff,
  updatePlatformStaffRole,
  deletePlatformStaff,
  insertSosAlert,
  getSosAlert,
  reconcileSosAlert,
  sosStatusesByMsgId,
  openSosMsgIds,
  beginSosAction,
  completeSosAction,
  failSosAction,
  listSosEvents,
  listSosAlerts,
  countSosAlerts,
  noteSosConsoles,
  allSosMsgIds,
};

