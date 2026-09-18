# MOMAS Security Operations backend

The console gets its data from a TypeScript API built with Bun, Hono and PostgreSQL. It shows **incidents** collected from public reports and **operational alerts** raised by radios or geofences. These have separate APIs because a single incident can have several sources, while an alert has a response history.

This guide covers backend v0.2.0 at [`f401568`](https://github.com/memmcolapps/MOMAS-Security-Alert-System/tree/f4015682af9b0591f30a54e9d23212939189805f/backend). Start with [the server](../backend/src/server.ts) for route registration and scheduled jobs, or [the configuration schema](../backend/src/config.ts) for defaults.

## Run the API locally

Use Bun 1.1.29, a running PostgreSQL instance and the PostgreSQL command-line tools. The examples also use OpenSSL, curl and jq. You can run the API without building the console or connecting to a radio network.

From the repository root, install the locked dependencies and create an empty development database. The example assumes your local PostgreSQL role can create databases and connect over localhost.

```sh
cd backend
bun install --frozen-lockfile
createdb -h localhost momas_dev
```

On a fresh checkout, generate a local configuration. If you already have a `.env`, edit it in place and check the database name before starting. The server creates and alters tables on startup, so use a dedicated development database.

```sh
if [ ! -e .env ]; then
  (umask 077 && cat > .env <<EOF
environment=local
PORT=3000
DATABASE_URL=postgresql://localhost:5432/momas_dev
AUTH_JWT_SECRET=$(openssl rand -hex 48)
EPAIL_ADMIN_EMAIL=admin@example.test
EPAIL_ADMIN_PASSWORD=$(openssl rand -hex 18)
START_SCRAPE_JOBS=false
MAVLINK_ENABLE=false
GEOFENCE_ENABLE=false
POCSTARS_LOC_BASE=http://127.0.0.1:9275
POCSTARS_SOS_BASE=http://127.0.0.1:6891
POCSTARS_MEDIA_BASE=http://127.0.0.1:6871/slmedia
POCSTARS_RECORDINGS_BASE=http://127.0.0.1:6872
EOF
  )
fi
bun run dev
```

The lowercase `environment=local` enables CORS. The radio URLs point to loopback because SOS polling runs independently of the news collectors. With no local radio service, expect the radio connection to be unavailable.

At startup, [the database layer](../backend/src/db/index.ts) initializes the schema and creates a platform administrator if both `EPAIL_ADMIN_*` values are present and the email is new. Changing the password in `.env` will leave an existing account unchanged. Keep this file out of Git.

## Make the first request

Open a second terminal in `backend/`. These commands use the local account created above. Bun reads its credentials from `.env` and curl sends them as JSON to the login endpoint.

```sh
base=http://localhost:3000
curl -fsS "$base/api/config" | jq .

token=$(
  bun -e 'console.log(JSON.stringify({
    email: process.env.EPAIL_ADMIN_EMAIL,
    password: process.env.EPAIL_ADMIN_PASSWORD
  }))' |
  curl -fsS -H 'Content-Type: application/json' -d @- "$base/api/auth/login" |
  jq -er '.token'
)

curl -fsS -H "Authorization: Bearer $token" "$base/api/auth/me" |
  jq '.user | {email, platform_role, active_organization_id}'

curl -fsS -H "Authorization: Bearer $token" \
  "$base/api/incidents?state=Kaduna&severity=RED&limit=10&offset=0" | jq .
```

An empty database should return HTTP 200 with this body.

```json
{
  "total": 0,
  "sum_fatalities": 0,
  "sum_victims": 0,
  "count": 0,
  "incidents": []
}
```

`count` is the page size returned. `total`, `sum_fatalities` and `sum_victims` cover all matching records visible to the user. The list accepts `state`, `type`, `severity`, and inclusive `from` and `to` dates in `YYYY-MM-DD` format. Results are ordered by date and then ID, newest first. The default limit is 100, the maximum is 500, and the offset starts at zero.

### Access and organization scope

`POST /api/auth/login` returns a signed token and a user with memberships. Send `Authorization: Bearer <token>` on protected requests. When a user belongs to several organizations, send `X-Organization-Id` with the chosen membership's organization ID. Check `active_organization_id` on `GET /api/auth/me` using the same header. The server falls back to the first membership if it cannot match the requested ID.

Organization and unit assignments determine which states a user can see in the incident list. Platform staff can read across organizations. The [authorization guards](../backend/src/auth.ts) distinguish support, operations (`ops`) and platform owners (`admin`). If login returns `must_change_password: true`, send `current_password` and `new_password` to `POST /api/auth/change-password` before continuing.

## Find the right endpoint

All paths below start with `/api`. The [route handlers](../backend/src/routes/) define the request fields and access checks for each operation.

| Task | Request | What to look for |
| --- | --- | --- |
| Inspect an incident | `GET /incidents/:id/evidence` | The incident, linked reports and evidence count |
| Export an incident | `GET /incidents/:id/report` | A JSON object with the report in `markdown` |
| Check collection | `GET /incidents/stats` | Aggregates, recent trends and scrape logs |
| Review public reports | `GET /osint/items?status=needs_review` | Source items awaiting an analyst decision |
| Follow watchlists | `GET /osint/alerts` | Matches against monitored topics or entities |
| Open the response queue | `GET /alerts?status=open` | SOS and geofence alerts with counts |
| Read an alert timeline | `GET /alerts/:source/:id` | An alert and its events, using `pocstars` or `geofence` as the source |
| Inspect radios | `GET /pocstars/devices`, `GET /pocstars/locations` | Registered devices and their reported positions |
| Check drone telemetry | `GET /drones/status`, `GET /drones/positions` | Listener state and aircraft positions |
| Inspect zones | `GET /geofences`, `POST /geofences/preview` | Saved zones or a preview before saving |
| Manage an organization | `GET /org/users`, `GET /org/units`, `GET /org/channels` | People, units and radio channels |
| Inspect the platform | `GET /organizations`, `GET /platform/staff` | Organization directory and owner-only staff list |

For an SOS timeline, use the radio network's `sos_msg_id`. For a geofence timeline, use the local alert ID. Keep the source with the ID because the two number ranges can overlap.

## How reports reach the map

The [collectors](../backend/src/scrapers/) save source material in `source_items`. The [classifier](../backend/src/classifier/) screens text and identifies incident details. The [geocoder](../backend/src/geocoder/) resolves Nigerian place names. Matching reports can add evidence to an existing incident, so the number of articles collected can exceed the number of new map markers.

To run collection, set `START_SCRAPE_JOBS=true`, configure `GROQ_API_KEY` for text classification and restart. Each group runs immediately and then on its own timer. If a group is still running when its timer fires, the server skips that tick.

| Group | Sources | Default interval | Setting |
| --- | --- | --- | --- |
| Hot | RSS and public Telegram channels | 90 seconds | `SCRAPE_HOT_SEC` |
| Warm | GDELT | 300 seconds | `SCRAPE_WARM_SEC` |
| Cold | HAPI, ReliefWeb, NewsAPI and The Guardian | 30 minutes | `SCRAPE_COLD_MIN` |

Use `HAPI_ENABLED`, `RELIEFWEB_ENABLED` and `GDELT_ENABLED` to disable individual feeds with `false`. NewsAPI and The Guardian require `NEWSAPI_KEY` and `GUARDIAN_API_KEY` respectively. The Telegram MTProto listener starts separately when `TELEGRAM_API_ID`, `TELEGRAM_API_HASH` and `TELEGRAM_SESSION` are configured. Leave those unset when running locally without feeds.

For a one-off collection, an operator or owner can send `POST /api/incidents/scrape` with `{"days_back": 7}`. This uses shared provider quotas across organizations. The server limits the window to 1–30 days and caps NewsAPI and The Guardian at two days. A successful response confirms the job started. Check the scrape logs for completion. A concurrent manual run returns HTTP 409.

## Live updates and field devices

Use the list endpoints for the initial view and refresh them after reconnecting. Live events travel through an in-process [event bus](../backend/src/events.ts). The streams do not replay missed events.

| Transport | Path | Purpose |
| --- | --- | --- |
| Server-sent events | `/api/incidents/events` | New map incidents (`incident_new`) |
| Server-sent events | `/api/alerts/events` | Response queue changes (`alert_new`, `alert_updated`) |
| Server-sent events | `/api/osint/events` | Watchlist matches (`osint_alert`) |
| WebSocket | `/api/pocstars/radio/live` | Live radio audio and control messages |

To check a stream, run `curl -N -H "Authorization: Bearer $token" "$base/api/incidents/events"`. Expect an initial `:ok` and a heartbeat every 25 seconds. Stop with Ctrl+C. A reverse proxy must pass WebSocket upgrades and forward event streams without buffering.

- **Radios.** Set the location and SOS URLs to the intended POCSTARS environment. `POCSTARS_TARGET_UID` selects the alarm recipient and `POCSTARS_DISPATCHER_UID` identifies the dispatcher acting on alarms. Live audio uses a separate [bridge](../backend/bridge/). Set `POCSTARS_BRIDGE_URL` and match `POCSTARS_BRIDGE_TOKEN` to the bridge's `BRIDGE_TOKEN`.
- **Drones.** Enable `MAVLINK_ENABLE` for the [MAVLink listener](../backend/src/drones/mavlink-listener.ts). It uses `MAVLINK_TCP_HOST` and `MAVLINK_TCP_PORT` for both TCP and UDP, with port 5760 by default. Restrict network access to trusted ground stations.
- **Geofences.** With `GEOFENCE_ENABLE=true`, the [monitor](../backend/src/geofencing/engine.ts) checks positions against assigned zones. The buffer and confirmation count reduce false alarms near boundaries. The monitor records breaches and returns without issuing flight or radio commands.

## Checks and troubleshooting

Run these commands from `backend/`. The two maintenance commands below preview the affected records. Adding `--apply` writes changes, and a backfill can consume classifier quota.

```sh
bun run check
bun run backfill:osint --since 2026-09-01 --limit 10
bun run clean:osint-queue --older-than-days 7
```

| Symptom | First check |
| --- | --- |
| Startup stops before the port opens | Read the configuration error. `AUTH_JWT_SECRET` needs at least 16 characters. Check that the database exists and its role can create and alter tables. |
| The API responds but health says `degraded` | Call `GET /api/health` with the platform token and inspect `classifier.last_error` and `osint`. Missing Groq credentials are expected in the local setup. |
| Login works but a request returns 403 | Check the password-change flag, active membership and role on `/api/auth/me`. |
| A report is missing from the map | Check the source item's status, linked evidence and account scope. The incident list can stay cached for two minutes. |
| The browser gets HTML instead of JSON | Check the route and `/api` prefix. Unmatched GET requests can fall through to the console in `frontend/dist`. |

For deployment, see the [workflow](../.github/workflows/deploy-backend.yml) and [systemd unit](../backend/deploy/momas-backend.service). The service reads runtime settings from `/etc/momas/momas.env`. After changing those settings, restart `momas-backend` and inspect `journalctl -u momas-backend -n 50 --no-pager`. Check the authenticated health response before enabling live feeds.
