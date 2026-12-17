// Creates and migrates every table at startup. Each step is safe to run again.
import { pool } from "./pool";
import { bootstrapPlatformAdmin } from "./users";

export async function init() {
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

  // Marked places and sharing with teammates (team/*.ts, routes/team.ts).
  //   places: a building or piece of land someone marked. organization_id is
  //     null for platform staff, whose "whole org" is the platform team.
  //     visibility: private (only the person who made it), team (their unit),
  //     org (their whole organization).
  //   team_shares: a spot (a pin, an area, a saved place, or "where I am now")
  //     or a live location sent to teammates. A live share keeps only its
  //     latest position, never a trail.
  //   team_share_recipients: who it was sent to, fixed when it was sent.
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS places (
        id              SERIAL PRIMARY KEY,
        organization_id INTEGER REFERENCES organizations(id) ON DELETE CASCADE,
        unit_id         INTEGER REFERENCES organization_units(id) ON DELETE SET NULL,
        created_by      INTEGER REFERENCES users(id) ON DELETE SET NULL,
        name            TEXT NOT NULL,
        note            TEXT,
        colour          TEXT NOT NULL DEFAULT 'red',
        kind            TEXT NOT NULL CHECK (kind IN ('point', 'area')),
        lat             DOUBLE PRECISION NOT NULL,
        lon             DOUBLE PRECISION NOT NULL,
        geometry        JSONB,
        area_m2         DOUBLE PRECISION,
        visibility      TEXT NOT NULL DEFAULT 'org' CHECK (visibility IN ('private', 'team', 'org')),
        created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        CHECK (kind = 'point' OR geometry IS NOT NULL)
      );
      CREATE INDEX IF NOT EXISTS idx_places_org ON places(organization_id, visibility);
      CREATE INDEX IF NOT EXISTS idx_places_creator ON places(created_by);

      CREATE TABLE IF NOT EXISTS team_shares (
        id              BIGSERIAL PRIMARY KEY,
        organization_id INTEGER REFERENCES organizations(id) ON DELETE CASCADE,
        sender_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        kind            TEXT NOT NULL CHECK (kind IN ('spot', 'live')),
        label           TEXT,
        note            TEXT,
        place_id        INTEGER REFERENCES places(id) ON DELETE SET NULL,
        lat             DOUBLE PRECISION NOT NULL,
        lon             DOUBLE PRECISION NOT NULL,
        accuracy_m      REAL,
        heading         REAL,
        geometry        JSONB,
        audience        TEXT NOT NULL CHECK (audience IN ('people', 'team', 'org')),
        created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        position_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        expires_at      TIMESTAMPTZ,
        ended_at        TIMESTAMPTZ,
        CHECK (kind = 'spot' OR expires_at IS NOT NULL)
      );
      CREATE INDEX IF NOT EXISTS idx_team_shares_sender ON team_shares(sender_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS team_share_recipients (
        share_id     BIGINT NOT NULL REFERENCES team_shares(id) ON DELETE CASCADE,
        user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        dismissed_at TIMESTAMPTZ,
        PRIMARY KEY (share_id, user_id)
      );
      CREATE INDEX IF NOT EXISTS idx_team_share_recipients_user ON team_share_recipients(user_id, share_id);
    `);
  } catch (err) {
    console.warn("[DB] Places and team sharing migration note:", err.message);
  }

  console.log("[DB] PostgreSQL schema ready");

  await bootstrapPlatformAdmin();
}
