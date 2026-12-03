import { useQuery } from "@tanstack/react-query";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { OperationsMap } from "../components/OperationsMap";
import { AlarmBanner } from "../components/operations/AlarmBanner";
import { IncidentEvidenceDrawer } from "../components/operations/IncidentEvidenceDrawer";
import { IntelligenceFeed } from "../components/operations/IntelligenceFeed";
import { LiveMonitoring } from "../components/operations/LiveMonitoring";
import { LiveTourBar } from "../components/operations/LiveTourBar";
import { COVERAGE_HOURS, LAYER_LABELS, NO_TRAILS, TRAIL_MINUTES, isRadioAlarm, isRadioSos, modes } from "../components/operations/operations-model";
import { RadioCards } from "../components/operations/RadioCards";
import { useLiveTour } from "../components/operations/use-live-tour";
import { useRadioCards } from "../components/operations/use-radio-cards";
import { useSosFocus } from "../components/operations/use-sos-focus";
import { useTracking } from "../components/operations/use-tracking";
import { TrackingStrip } from "../components/TrackingStrip";
import { TrackGrid } from "../components/TrackGrid";
import { useIsNarrow } from "../lib/use-is-narrow";
import { RadioFleetPanel } from "../components/RadioFleetPanel";
import { IncidentPeriod } from "../components/IncidentPeriod";
import { MapKey } from "../components/MapKey";
import { ReplayPanel, replayRange } from "../components/ReplayPanel";
import { buildReplay } from "../lib/radio-replay";
import { useSosAlarm } from "../components/SosAlarm";
import { useFollow } from "../lib/follow-session";
import { useRadioTracks } from "../lib/radio-tracks";
import { fitsTogether } from "../lib/track-grid";
import { fixFromLocation } from "../lib/radio-motion";
import {
  dronePollInterval,
  getDronePositions,
  getIncidentEvidence,
  getIncidents,
  getLocations,
  getRadioTracks,
  getRadioReplay,
  getRadioCoverage,
  RADIO_POLL_LIVE_MS,
  RADIO_POLL_MS,
  listAlarms,
  listGeofences,
  listDevices,
} from "../lib/api";
import { config } from "../lib/app-config";
import { isPlatformOperator, isPlatformStaff } from "../lib/platform-roles";
import { MODULES, hasRadioNetwork, isVehicle, moduleSet } from "../lib/modules";
import { rangeForMode, todayISO } from "../lib/domain";
import { usePersistentChoice, usePersistentFlag } from "../lib/use-persistent";
import { useMe } from "../lib/use-me";

// Stable, so an idle map is not handed a "new" empty trail on every render.
const EMPTY_TRAIL = [];
// One shared empty list, so a disabled module or a loading query does not
// hand the memos below a new array on every render.
const EMPTY_LIST = [];

export function OperationsRoute() {
  const meQuery = useMe();
  const user = meQuery.data?.user;
  const membership = user?.active_membership || user?.memberships?.[0];
  const enabledModules = isPlatformStaff(user) ? new Set(MODULES) : moduleSet(membership?.modules);
  // The radio network - fleet, Listen, alarms - opens with Radio or Vehicle.
  const hasRadio = hasRadioNetwork(enabledModules);
  // Both kinds visible: the map offers to show or hide each one.
  const hasBothKinds = enabledModules.has("radio") && enabledModules.has("vehicle");
  const hasDrone = enabledModules.has("drone");
  const hasOsint = enabledModules.has("osint");
  const hasGeofence = enabledModules.has("geofence");
  // Collection is platform-wide and spends shared API quota, so the trigger is
  // operator work. Showing it to tenants only bought them a 403.
  const canTriggerScrape = isPlatformOperator(meQuery.data?.user);
  const today = todayISO();
  const [[from, to], setRange] = useState(() => rangeForMode("today", today));
  const [activeMode, setActiveMode] = useState("today");
  const [filters, setFilters] = useState({ severity: "", type: "", state: "" });
  // The map opens clear. Both of these are chrome over the picture, and both
  // were resetting to open on every visit, so anyone who closed them closed
  // them again all shift.
  const [panelOpen, setPanelOpen] = usePersistentFlag("momas_ops_feed_open", false);
  const [basemap, setBasemap] = usePersistentChoice("momas_ops_basemap", "satellite", ["satellite", "streets", "grey"]);
  const [radioFilter, setRadioFilter] = usePersistentChoice("momas_ops_radio_filter", "all", ["all", "moving", "online", "nofix", "offline", "nopos"]);
  // Radios, vehicles or both on the map. Only offered with both modules on.
  const [deviceKind, setDeviceKind] = usePersistentChoice("momas_ops_device_kind", "all", ["all", "radio", "vehicle"]);
  const [fleetOpen, setFleetOpen] = usePersistentFlag("momas_ops_fleet_open", false);
  const [keyOpen, setKeyOpen] = usePersistentFlag("momas_ops_key_open", false);
  // What each radio is doing, as the map works it out - for the counts bar and
  // the fleet list, which must agree with the pins exactly.
  const [radioStatuses, setRadioStatuses] = useState({});
  const [activeLayers, setActiveLayers] = useState({ live: true, heat: false, devices: true, drones: true, fences: true, coverage: false });
  const visibleLayers = {
    ...activeLayers,
    live: hasOsint && activeLayers.live,
    heat: hasOsint && activeLayers.heat,
    devices: hasRadio && activeLayers.devices,
    drones: hasDrone && activeLayers.drones,
    fences: hasGeofence && activeLayers.fences,
    coverage: hasRadio && activeLayers.coverage,
  };
  const availableLayers = Object.fromEntries(Object.entries(LAYER_LABELS).filter(([key]) => (
    key === "live" || key === "heat" ? hasOsint
      : key === "devices" || key === "coverage" ? hasRadio
        : key === "fences" ? hasGeofence
        : key === "drones" ? hasDrone : true
  )));
  // Geofence step lines: only when needed (hover, click, close in, crossed) or always.
  const [fenceSteps, setFenceSteps] = usePersistentChoice("momas_ops_fence_steps", "auto", ["auto", "always"]);
  const [coverageHours, setCoverageHours] = usePersistentChoice("momas_ops_coverage_hours", "4", COVERAGE_HOURS);
  const { openRadios, setOpenRadios, openRadioCard, focusRadioCard, moveRadioCard, closeRadioCard } = useRadioCards();
  const { target: followTarget, position: followPosition } = useFollow();
  const sosAlarm = useSosAlarm();
  const [focusTarget, setFocusTarget] = useState(null);
  const [selectedIncidentId, setSelectedIncidentId] = useState(null);
  const navigate = useNavigate();
  const routeSearch = useSearch({ strict: false });
  const requestedFocusKey = routeSearch?.focus || null;
  // Tracking, replay and the Live tour each switch the others off, so their
  // on/off state lives here where all three can reach it.
  const [liveMode, setLiveMode] = useState(false);
  // Replaying a radio's shift. The window is fixed when it is picked, so a
  // replay of "the last hour" does not slide while someone is watching it.
  const [replay, setReplay] = useState(null);
  const [replayTime, setReplayTime] = useState(null);

  const incidentQuery = useQuery({
    queryKey: ["incidents", from, to],
    queryFn: () => getIncidents({ limit: config.maxMarkers, from, to }),
    refetchInterval: config.refreshMs,
    enabled: hasOsint,
  });

  const devicesQuery = useQuery({
    queryKey: ["devices"],
    queryFn: listDevices,
    refetchInterval: 60000,
    enabled: hasRadio,
  });

  // Every GPS point each radio sends, streamed; the maps play them back.
  const { tracksRef: radioTracks, live: radioStreamLive } = useRadioTracks(hasRadio);
  const locationsQuery = useQuery({
    queryKey: ["locations"],
    queryFn: () => getLocations(),
    refetchInterval: radioStreamLive ? RADIO_POLL_LIVE_MS : RADIO_POLL_MS,
    enabled: hasRadio,
  });
  const narrow = useIsNarrow();
  const {
    tracked,
    setTracked,
    trackedMotion,
    setTrackedMotion,
    trackedRadioId,
    trails,
    trackView,
    setTrackView,
    tileSize,
    setTileSize,
    setGridCapacity,
    trackNotice,
    trackRadio,
    stopTracking,
    stopTrackingOne,
    pauseTracking,
    resumeTracking,
    reorderTracked,
    showSosRadios,
    bringTrackedForward,
    reportTrackedMotion,
    trackedIds,
    gridActive,
    gridActiveRef,
    sosRadioIdsRef,
    deviceRegistryRef,
  } = useTracking({ hasRadio, initialTrack: routeSearch?.track, setLiveMode, setReplay, radioStatuses });

  useEffect(() => {
    if (!meQuery.data || hasRadio) return;
    setTracked([]);
    setTrackedMotion(null);
    setReplay(null);
    setReplayTime(null);
    setOpenRadios([]);
    setFocusTarget(null);
  }, [meQuery.data, hasRadio, setTracked, setTrackedMotion, setOpenRadios]);

  const replayQuery = useQuery({
    queryKey: ["radio-replay", replay?.deviceId, replay?.from, replay?.to],
    queryFn: () => getRadioReplay(replay.deviceId, replay.from, replay.to),
    enabled: Boolean(replay) && hasRadio,
    staleTime: Infinity,
  });
  const replayData = useMemo(
    () => (replay && replayQuery.data ? buildReplay(replayQuery.data.points) : null),
    [replay, replayQuery.data],
  );
  const startReplay = useCallback((deviceId) => {
    setLiveMode(false);
    setTracked([]);
    setTrackedMotion(null);
    setReplay({ deviceId: String(deviceId), choice: "1h", ...replayRange("1h") });
  }, [setTracked, setTrackedMotion]);
  const coverageQuery = useQuery({
    queryKey: ["radio-coverage", coverageHours],
    queryFn: () => getRadioCoverage(Number(coverageHours)),
    enabled: Boolean(visibleLayers.coverage),
    refetchInterval: 60_000,
  });

  const alertsQuery = useQuery({
    queryKey: ["alarms", "operations"],
    queryFn: () => listAlarms({ status: "open", limit: 500 }),
    // The alerts stream below refetches this the moment an alarm is raised or
    // changes. The poll is the backstop for when the stream is down, and on a
    // flaky link that is exactly when an SOS matters, so it stays short.
    refetchInterval: 15_000,
    enabled: hasRadio,
  });

  const dronesQuery = useQuery({
    queryKey: ["drone-positions"],
    queryFn: getDronePositions,
    refetchInterval: dronePollInterval,
    enabled: hasDrone,
  });

  const geofencesQuery = useQuery({
    queryKey: ["geofences"],
    queryFn: listGeofences,
    refetchInterval: 60_000,
    enabled: hasGeofence,
  });

  const evidenceQuery = useQuery({
    queryKey: ["incident-evidence", selectedIncidentId],
    queryFn: () => getIncidentEvidence(selectedIncidentId),
    enabled: Boolean(selectedIncidentId) && hasOsint,
  });

  const incidents = (hasOsint && incidentQuery.data?.incidents) || EMPTY_LIST;
  const devices = (hasRadio && devicesQuery.data?.devices) || EMPTY_LIST;
  const locations = (hasRadio && locationsQuery.data?.data) || EMPTY_LIST;
  const allAlerts = (hasRadio && alertsQuery.data?.alerts) || EMPTY_LIST;
  const drones = (hasDrone && dronesQuery.data?.drones) || EMPTY_LIST;
  const geofences = (hasGeofence && geofencesQuery.data?.zones) || EMPTY_LIST;
  const selectedIncident = useMemo(
    () =>
      evidenceQuery.data?.incident ||
      incidents.find((incident) => Number(incident.id) === Number(selectedIncidentId)) ||
      null,
    [evidenceQuery.data?.incident, incidents, selectedIncidentId],
  );
  const latestDeviceLocations = useMemo(
    () => new Map(locations.map((location) => [String(location.Uid), location])),
    [locations],
  );
  const deviceRegistry = useMemo(
    () => new Map(devices.map((device) => [String(device.device_id), device])),
    [devices],
  );
  deviceRegistryRef.current = deviceRegistry;
  // Keep ?track= in step with what is tracked.
  const trackParam = tracked.map((item) => item.deviceId).join(",");
  useEffect(() => {
    if ((routeSearch?.track || "") === trackParam) return;
    navigate({
      to: "/",
      search: (previous) => {
        const { track: _old, ...rest } = previous || {};
        return trackParam ? { ...rest, track: trackParam } : rest;
      },
      replace: true,
    });
  }, [trackParam, routeSearch?.track, navigate]);
  // Going from one tracked radio to two picks the view once: one map when
  // they are close enough to share it at street zoom, tiles when they are not.
  // After that the operator's choice stands.
  const latestLocationsRef = useRef(latestDeviceLocations);
  latestLocationsRef.current = latestDeviceLocations;
  const wasGridRef = useRef(gridActive);
  useEffect(() => {
    if (gridActive && !wasGridRef.current) {
      const positions = tracked.map((item) => fixFromLocation(latestLocationsRef.current.get(item.deviceId))).filter(Boolean);
      // The space the tiles get: the whole width on a phone, less the radio
      // list and the feed on a desktop.
      const width = narrow ? window.innerWidth - 16 : window.innerWidth - 440;
      setTrackView(fitsTogether(positions, width, window.innerHeight - 120) ? "together" : "split");
    }
    wasGridRef.current = gridActive;
  }, [gridActive, tracked, narrow, setTrackView]);
  const activeAlerts = useMemo(
    () =>
      allAlerts
        .filter((alert) => Number(alert.status) < 2 && !alert.returned_at)
        .map((alert) => {
          // Someone in distress may keep moving, so the radio's live position
          // comes first. Where the alarm was raised is kept as its origin.
          const sosLat = Number(alert.location_lat);
          const sosLon = Number(alert.location_lon);
          const origin = Number.isFinite(sosLat) && Number.isFinite(sosLon) ? { origin_lat: sosLat, origin_lon: sosLon } : {};
          const deviceLocation = isRadioAlarm(alert) ? latestDeviceLocations.get(String(alert.device_id)) : null;
          const deviceLat = Number(deviceLocation?.Lat);
          const deviceLon = Number(deviceLocation?.Lng);
          if (Number.isFinite(deviceLat) && Number.isFinite(deviceLon)) {
            return { ...alert, ...origin, map_lat: deviceLat, map_lon: deviceLon, map_location_source: "device" };
          }
          if (origin.origin_lat !== undefined) {
            return { ...alert, ...origin, map_lat: sosLat, map_lon: sosLon, map_location_source: "sos" };
          }
          return alert;
        }),
    [allAlerts, latestDeviceLocations],
  );
  // Radios with an open SOS, taken from MOMAS's own alarms. The radio network's
  // location feed carries no alarm flag, and an SOS pressed during a private
  // call never reaches its alarm list at all.
  const sosRadioIds = useMemo(
    () => new Set(activeAlerts.filter(isRadioSos).map((alert) => String(alert.device_id))),
    [activeAlerts],
  );
  sosRadioIdsRef.current = sosRadioIds;

  // The Radios / Vehicles switch. Hiding one kind never hides a radio in SOS.
  const shownKind = hasBothKinds ? deviceKind : "all";
  const kindCounts = useMemo(() => {
    const active = devices.filter((device) => device.active !== false);
    const vehicles = active.filter(isVehicle).length;
    return { all: active.length, radio: active.length - vehicles, vehicle: vehicles };
  }, [devices]);
  const mapDevices = useMemo(
    () => (shownKind === "all"
      ? devices
      : devices.filter((device) => sosRadioIds.has(String(device.device_id)) || (shownKind === "vehicle") === isVehicle(device))),
    [devices, shownKind, sosRadioIds],
  );
  const mapLocations = useMemo(() => {
    if (shownKind === "all") return locations;
    const shown = new Set(mapDevices.map((device) => String(device.device_id)));
    return locations.filter((location) => shown.has(String(location.Uid)) || location.processStatus === 1);
  }, [locations, mapDevices, shownKind]);
  const sosRadioKey = [...sosRadioIds].sort().join(",");
  const sosStartMs = useMemo(
    () => Math.min(...activeAlerts.filter(isRadioSos).map((alert) => new Date(alert.triggered_at).getTime() || Date.now())),
    [activeAlerts],
  );
  // The route each alarmed radio has taken since its alarm, so whoever
  // responds can see where it has gone, not only where it is.
  const sosTrailsQuery = useQuery({
    queryKey: ["sos-trails", sosRadioKey],
    queryFn: () =>
      getRadioTracks(sosRadioKey.split(","), Math.min(240, Math.max(1, Math.ceil((Date.now() - sosStartMs) / 60_000) + 1))),
    enabled: Boolean(sosRadioKey) && hasRadio,
    refetchInterval: 10_000,
    placeholderData: (previous) => previous,
  });
  const sosTrails = useMemo(() => {
    const tracks = sosRadioKey ? sosTrailsQuery.data?.tracks || {} : {};
    const since = new Map(
      activeAlerts.filter(isRadioSos).map((alert) => [String(alert.device_id), new Date(alert.triggered_at).getTime()]),
    );
    return Object.fromEntries(
      Object.entries(tracks).map(([uid, points]) => [
        uid,
        points.filter((point) => new Date(point.observed_at).getTime() >= (since.get(uid) ?? Infinity)),
      ]),
    );
  }, [sosTrailsQuery.data, sosRadioKey, activeAlerts]);

  useSosFocus({
    activeAlerts,
    alertsReady: alertsQuery.isSuccess,
    showSosRadios,
    gridActiveRef,
    setFocusTarget,
    requestedFocusKey,
    navigate,
  });

  const visibleIncidents = useMemo(
    () =>
      incidents.filter(
        (incident) =>
          (!filters.severity || incident.severity === filters.severity) &&
          (!filters.type || incident.type === filters.type) &&
          (!filters.state || incident.state === filters.state),
      ),
    [incidents, filters],
  );

  const stats = useMemo(() => {
    const states = new Set(incidents.map((item) => item.state).filter(Boolean));
    const killed = incidents.reduce((sum, item) => sum + Number(item.fatalities || item.killed || 0), 0);
    const abducted = incidents.reduce((sum, item) => sum + Number(item.victims || item.abducted || 0), 0);
    const critical = incidents.filter((item) => item.severity === "RED").length;
    return { states: states.size, killed, abducted, critical };
  }, [incidents]);

  function setMode(mode) {
    setActiveMode(mode);
    setRange(rangeForMode(mode, today));
  }

  function setManualRange(nextRange) {
    setActiveMode("");
    setRange(nextRange);
  }

  // ── Live Mode (auto tour) ──
  const tour = useLiveTour({
    liveMode,
    setLiveMode,
    visibleIncidents,
    devices,
    locations,
    drones,
    setFocusTarget,
    stopTracking,
  });
  const { tourStops, startLiveMode, stopLiveMode } = tour;

  return (
    <main className="relative h-screen w-screen overflow-hidden bg-ops-bg text-neutral-200">
      <OperationsMap
        incidents={hasOsint ? visibleIncidents : []}
        devices={mapDevices}
        locations={mapLocations}
        sosAlerts={hasRadio ? activeAlerts : []}
        sosRadioIds={hasRadio ? sosRadioIds : new Set()}
        sosTrails={hasRadio ? sosTrails : NO_TRAILS}
        drones={hasDrone ? drones : []}
        geofences={hasGeofence ? geofences : []}
        zoneAlarms={hasGeofence ? activeAlerts : EMPTY_LIST}
        fenceSteps={fenceSteps}
        activeLayers={visibleLayers}
        basemap={basemap}
        focusTarget={focusTarget}
        onIncidentFocus={(incident) => setSelectedIncidentId(incident.id)}
        onRadioSelect={openRadioCard}
        followLine={hasRadio && followTarget && followPosition ? { from: followPosition, to: followTarget } : null}
        trackedRadioId={hasRadio ? trackedRadioId : null}
        trackPaused={Boolean(hasRadio && trackedRadioId && tracked[0].paused)}
        trail={(hasRadio && trackedRadioId && trails[trackedRadioId]) || EMPTY_TRAIL}
        radioTracks={hasRadio ? radioTracks : null}
        radioFilter={radioFilter}
        onRadioStatuses={setRadioStatuses}
        replay={hasRadio ? replayData : null}
        replayTime={hasRadio ? replayTime : null}
        coverage={visibleLayers.coverage ? coverageQuery.data : null}
        onTrackRadio={trackRadio}
        onTrackPause={pauseTracking}
        onTrackedMotion={reportTrackedMotion}
      />

      {hasRadio && replay ? (
        <ReplayPanel
          device={deviceRegistry.get(replay.deviceId) || { device_id: replay.deviceId }}
          choice={replay.choice}
          onChoice={(choice) => setReplay((current) => ({ ...current, choice, ...replayRange(choice) }))}
          replay={replayData}
          loading={replayQuery.isLoading}
          error={replayQuery.error?.message}
          time={replayTime}
          onTime={setReplayTime}
          onClose={() => setReplay(null)}
        />
      ) : null}

      {hasRadio && trackedRadioId ? (
        <TrackingStrip
          device={deviceRegistry.get(trackedRadioId) || { device_id: trackedRadioId }}
          location={latestDeviceLocations.get(trackedRadioId)}
          motion={trackedMotion}
          paused={tracked[0].paused}
          trailMinutes={TRAIL_MINUTES}
          onRecentre={() => resumeTracking()}
          onStop={stopTracking}
          onReplay={() => startReplay(trackedRadioId)}
        />
      ) : null}

      {hasRadio && gridActive ? (
        <TrackGrid
          // Changes whenever an alarm banner appears, goes or changes, so the
          // grid can move down out from under it.
          avoidKey={`${activeAlerts.length}|${sosAlarm.ringing.length}|${sosAlarm.soundState}`}
          // Clear of the fleet list on the left (so radios can still be added)
          // and of the intelligence feed and its handle on the right.
          // On a phone the radio list is hidden while tiles are up (radios are
          // added from the end of the tile list), so the tiles take the width.
          style={
            narrow
              ? { top: "calc(var(--ops-chrome) + 0.5rem)", bottom: "0.5rem", left: "0.5rem", right: "0.5rem" }
              : {
                  top: "calc(var(--ops-chrome) + 0.75rem)",
                  bottom: "0.75rem",
                  left: visibleLayers.devices ? "calc(4rem + 280px + 0.75rem)" : "0.75rem",
                  right: panelOpen ? "calc(380px + 2.5rem)" : "2.5rem",
                }
          }
          tracked={tracked}
          devices={devices}
          sosRadioIds={sosRadioIds}
          deviceRegistry={deviceRegistry}
          locations={latestDeviceLocations}
          radioTracks={radioTracks}
          trails={trails}
          view={trackView}
          onView={setTrackView}
          tileSize={tileSize}
          onTileSize={setTileSize}
          onCapacity={setGridCapacity}
          notice={trackNotice}
          onTrack={trackRadio}
          onStop={stopTrackingOne}
          onStopAll={stopTracking}
          onPause={pauseTracking}
          onResume={resumeTracking}
          onReplay={startReplay}
          onReorder={reorderTracked}
          onBringForward={bringTrackedForward}
        />
      ) : null}

      {hasRadio ? (
        <RadioCards
          closeRadioCard={closeRadioCard}
          deviceRegistry={deviceRegistry}
          focusRadioCard={focusRadioCard}
          latestDeviceLocations={latestDeviceLocations}
          moveRadioCard={moveRadioCard}
          openRadios={openRadios}
          setFocusTarget={setFocusTarget}
          startReplay={startReplay}
          stopTrackingOne={stopTrackingOne}
          trackRadio={trackRadio}
          trackedIds={trackedIds}
        />
      ) : null}

      {liveMode ? <LiveTourBar tour={tour} /> : null}


      {visibleLayers.devices && !(narrow && gridActive) ? (
        <RadioFleetPanel
          devices={mapDevices}
          kind={hasBothKinds ? deviceKind : null}
          onKind={setDeviceKind}
          kindCounts={hasBothKinds ? kindCounts : null}
          statuses={radioStatuses}
          filter={radioFilter}
          onFilter={setRadioFilter}
          trackedIds={trackedIds}
          onTrack={trackRadio}
          onOpen={openRadioCard}
          open={fleetOpen}
          onToggle={() => setFleetOpen((value) => !value)}
          header={hasOsint ? <LiveMonitoring stats={stats} total={incidents.length} /> : null}
        />
      ) : hasOsint && !visibleLayers.devices ? (
        <section className="glass-panel absolute left-16 top-[calc(var(--ops-chrome)+0.75rem)] z-[1000] rounded-md px-3 py-2">
          <LiveMonitoring stats={stats} total={incidents.length} />
        </section>
      ) : null}

      <MapKey
        basemap={basemap}
        onBasemap={setBasemap}
        layers={availableLayers}
        activeLayers={visibleLayers}
        showRadios={hasRadio}
        showIncidents={hasOsint}
        onToggleLayer={(key) => setActiveLayers((current) => ({ ...current, [key]: !current[key] }))}
        fenceSteps={fenceSteps}
        onFenceSteps={setFenceSteps}
        coverageHours={coverageHours}
        coverageOptions={COVERAGE_HOURS}
        onCoverageHours={setCoverageHours}
        open={keyOpen}
        onToggle={() => setKeyOpen((value) => !value)}
        className={`absolute top-[calc(var(--ops-chrome)+0.75rem)] hidden ${gridActive ? "" : "lg:block"} ${panelOpen ? "right-[400px]" : "right-5"}`}
      />

      {hasOsint ? (
        <IntelligenceFeed
          canTriggerScrape={canTriggerScrape}
          filters={filters}
          gridActive={gridActive}
          incidentQuery={incidentQuery}
          narrow={narrow}
          panelOpen={panelOpen}
          selectedIncidentId={selectedIncidentId}
          setFilters={setFilters}
          setPanelOpen={setPanelOpen}
          setSelectedIncidentId={setSelectedIncidentId}
          sosAlarm={sosAlarm}
          visibleIncidents={visibleIncidents}
        />
      ) : null}

      {hasOsint && selectedIncident ? (
        <IncidentEvidenceDrawer
          evidence={evidenceQuery.data?.evidence || []}
          incident={selectedIncident}
          loading={evidenceQuery.isLoading || evidenceQuery.isFetching}
          onClose={() => setSelectedIncidentId(null)}
        />
      ) : null}

      {/* On a phone the tiles take the full width while tracking, and the
          feed and its handle would sit on top of them. */}
      {hasOsint && !(narrow && gridActive) ? <button
        className={`glass-panel absolute top-1/2 z-[1001] flex h-12 w-7 -translate-y-1/2 items-center justify-center rounded-l-md text-ops-red transition-[right] ${
          panelOpen ? "right-[380px]" : "right-0"
        }`}
        onClick={() => setPanelOpen(!panelOpen)}
      >
        {panelOpen ? <ChevronRight size={14} /> : <ChevronLeft size={14} />}
      </button> : null}

      {activeAlerts.length ? (
        <AlarmBanner activeAlerts={activeAlerts} liveMode={liveMode} onTrack={trackRadio} trackedIds={trackedIds} />
      ) : null}

      {/* The incident period, and the tour that works over the whole map.
          Fleet figures live in the fleet panel, incident figures in Live
          Monitoring, and the basemap and layers in the map panel. */}
      <IncidentPeriod
        modes={modes}
        activeMode={activeMode}
        onMode={setMode}
        from={from}
        to={to}
        onRange={setManualRange}
        liveMode={liveMode}
        onStartLive={startLiveMode}
        onStopLive={stopLiveMode}
        tourCount={tourStops.length}
        hidden={gridActive}
        raised={Boolean(followTarget)}
        shiftedLeft={panelOpen}
        radioListOpen={Boolean(visibleLayers.devices && fleetOpen)}
      />
    </main>
  );
}
