import L from "leaflet";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { listGeofences, listOrganizations, saveGeofence } from "../lib/api";
import { formatDistance } from "../lib/geo";
import { circleAroundAssets, grownRing, simplifyRing } from "../lib/fence-placement";
import { isPlatformOperator, isPlatformStaff } from "../lib/platform-roles";
import { useMe } from "../lib/use-me";
import { MODULES, moduleSet } from "../lib/modules";
import { AROUND_MARGIN_M, EMPTY_ZONE, MAX_STEP_M, hasTarget, isPlaced, newRule, toForm, zonePayload } from "../components/geofences/zone-model";
import { ZoneMap } from "../components/geofences/ZoneMap";
import { DEFAULT_RADIUS, MARGINS, PlaceSearch, SIZES, WherePicker } from "../components/geofences/WherePicker";
import { zoneSummary } from "../components/geofences/ZoneCard";
import { AreaSection } from "../components/geofences/AreaSection";
import { EditorFooter } from "../components/geofences/EditorFooter";
import { RulesSection } from "../components/geofences/RulesSection";
import { ZoneList } from "../components/geofences/ZoneList";
import { useGeofenceTargets } from "../components/geofences/use-geofence-targets";
import { useZonePreview } from "../components/geofences/use-zone-preview";
import { ZONE_DRAFT_KEY } from "../components/team/team-format";

export function GeofencesRoute() {
  const queryClient = useQueryClient();
  const [editing, setEditing] = useState(false);
  const [zone, setZone] = useState(EMPTY_ZONE);
  const [rules, setRules] = useState([]);
  const [focusKey, setFocusKey] = useState(null);
  const [drawing, setDrawing] = useState(false);
  const [drawMode, setDrawMode] = useState("tap");
  // What the area was made from: a place's name, and its own border while that
  // is still what's on the map, so Bigger and Smaller can work from it.
  const [area, setArea] = useState(null);
  const [quiet, setQuiet] = useState(true);
  const [error, setError] = useState(null);
  const [feedback, setFeedback] = useState(null);
  const [basemap, setBasemap] = useState("satellite");
  const [fitToken, setFitToken] = useState(null);
  const fittedRef = useRef(false);

  const meQuery = useMe();
  const user = meQuery.data?.user;
  const isAdmin = isPlatformStaff(user);
  const membership = user?.active_membership || user?.memberships?.[0];
  const hasDrone = (isAdmin ? new Set(MODULES) : moduleSet(membership?.modules)).has("drone");
  const canManage = isPlatformOperator(user) || ["org_owner", "org_admin", "unit_admin", "admin"].includes(membership?.role);

  const zonesQuery = useQuery({ queryKey: ["geofences"], queryFn: listGeofences, refetchInterval: 30_000 });
  const organizationsQuery = useQuery({ queryKey: ["organizations"], queryFn: listOrganizations, enabled: isAdmin });
  const organizations = organizationsQuery.data?.organizations || [];
  const orgId = zone.organization_id || String(membership?.organization_id || "");

  const zones = useMemo(() => zonesQuery.data?.zones || [], [zonesQuery.data]);

  const { targetOrgs, targetQueries, allTargets, targets, index, radiosQuery, positions, radios } = useGeofenceTargets({
    orgId,
    isAdmin,
    zones,
    editing,
    hasDrone,
  });
  const { highlighted, placed, crossed, expanded, previewQuery, verdictByKey, focusRule, members, breachTotal } = useZonePreview({
    editing,
    zone,
    rules,
    drawing,
    orgId,
    focusKey,
    positions,
    index,
  });

  // First load: frame the zones and radios, so the map opens where the work is.
  useEffect(() => {
    if (fittedRef.current || !zonesQuery.isSuccess || !radiosQuery.isSuccess) return;
    fittedRef.current = true;
    const points = [...radios.map((radio) => [radio.lat, radio.lon])];
    for (const other of zones) {
      if (other.shape_type === "circle") points.push([Number(other.center_lat), Number(other.center_lon)]);
      else for (const [lon, lat] of other.geometry?.coordinates?.[0] || []) points.push([lat, lon]);
    }
    if (points.length) setFitToken({ bounds: L.latLngBounds(points).pad(0.1), key: Date.now() });
  }, [zonesQuery.isSuccess, radiosQuery.isSuccess, radios, zones]);

  const fitTo = useCallback((points, pad = 0.4) => {
    if (!points.length) return;
    const bounds = L.latLngBounds(points.map((p) => [p.lat, p.lon]));
    // One radio, or a tight cluster: show its neighbourhood rather than rooftops.
    const small = bounds.getSouthWest().distanceTo(bounds.getNorthEast()) < 600;
    setFitToken({ bounds: small ? bounds.getCenter().toBounds(1200) : bounds.pad(pad), key: Date.now() });
  }, []);

  // With no zone drawn yet, the map follows whoever has been picked.
  const highlightedKey = [...highlighted].sort().join(",");
  useEffect(() => {
    if (!editing || isPlaced(zone) || !highlightedKey) return;
    fitTo(highlightedKey.split(",").map((key) => positions.get(key)).filter(Boolean));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [highlightedKey]);

  function focusZone(target) {
    if (target.shape_type === "circle") {
      const centre = L.latLng(Number(target.center_lat), Number(target.center_lon));
      setFitToken({ bounds: centre.toBounds(Number(target.radius_m) * 2.6), key: Date.now() });
      return;
    }
    fitTo((target.geometry?.coordinates?.[0] || target.points || []).map(([lon, lat]) => ({ lat, lon })), 0.3);
  }

  function openEditor(nextZone, nextRules) {
    setZone(nextZone);
    setRules(nextRules);
    setFocusKey(nextRules[0]?.key || null);
    setDrawing(nextZone.shape_type === "polygon" && nextZone.points.length < 3);
    setDrawMode("tap");
    setArea(null);
    setQuiet(true);
    setError(null);
    setFeedback(null);
    setEditing(true);
  }

  function closeEditor() {
    setEditing(false);
    setDrawing(false);
    setZone(EMPTY_ZONE);
    setRules([]);
    setError(null);
  }

  function startNew() {
    const org = String(membership?.organization_id || organizations[0]?.id || "");
    openEditor({ ...EMPTY_ZONE, organization_id: org }, [newRule()]);
    // Open where this organization's people are, not over the whole country.
    const own = targetQueries[targetOrgs.indexOf(org)]?.data?.radios;
    const keys = own ? new Set(own.map((radio) => `radio:${radio.device_id}`)) : null;
    const points = radios.filter((radio) => !keys || keys.has(radio.key));
    if (points.length) fitTo(points, 0.3);
  }

  // "Turn into a zone" on the map: open the editor on that pin or area. Read
  // once, then forgotten, so a reload does not open it again.
  const draftReady = meQuery.isSuccess && (!isAdmin || organizationsQuery.isSuccess);
  useEffect(() => {
    if (!draftReady) return;
    let handoff = null;
    try {
      handoff = JSON.parse(window.sessionStorage.getItem(ZONE_DRAFT_KEY) || "null");
      window.sessionStorage.removeItem(ZONE_DRAFT_KEY);
    } catch {
      handoff = null;
    }
    if (!handoff || !canManage) return;
    const org = String(membership?.organization_id || organizations[0]?.id || "");
    const lat = Number(handoff.lat);
    const lon = Number(handoff.lon);
    if (handoff.kind === "area" && Array.isArray(handoff.ring) && handoff.ring.length >= 3) {
      openEditor({ ...EMPTY_ZONE, organization_id: org, name: handoff.name || "", shape_type: "polygon", points: handoff.ring }, [newRule()]);
      fitTo(handoff.ring.map(([pointLon, pointLat]) => ({ lat: pointLat, lon: pointLon })), 0.3);
    } else if (Number.isFinite(lat) && Number.isFinite(lon)) {
      openEditor({ ...EMPTY_ZONE, organization_id: org, name: handoff.name || "", center_lat: lat, center_lon: lon, radius_m: DEFAULT_RADIUS }, [newRule()]);
      setFitToken({ bounds: L.latLng(lat, lon).toBounds(DEFAULT_RADIUS * 4), key: Date.now() });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draftReady]);

  function startEdit(target) {
    const form = toForm(target);
    openEditor(form.zone, form.rules.length ? form.rules : [newRule()]);
    focusZone(target);
  }

  /** From a radio on the map: a circle round it and a rule already pointing at it. */
  function startFromRadio(radio, trigger) {
    const org = String(membership?.organization_id || organizations[0]?.id || "");
    const rule = newRule({ targets: [{ target_type: "radio", target_id: radio.id }], trigger });
    openEditor(
      {
        ...EMPTY_ZONE,
        organization_id: org,
        name: trigger === "exit" ? `${radio.name} area` : "",
        center_lat: radio.lat,
        center_lon: radio.lon,
        radius_m: trigger === "exit" ? SIZES[2].radius : DEFAULT_RADIUS,
      },
      [rule],
    );
    setFitToken({ bounds: L.latLng(radio.lat, radio.lon).toBounds(1500), key: Date.now() });
  }

  function onRadioAction(radio, action) {
    // Adds the radio to the rule being worked on, or takes it out again.
    if (action === "watch") {
      const card = focusRule || rules[0];
      if (card) toggleTarget(card.key, "radio", radio.id);
      else setRules([newRule({ targets: [{ target_type: "radio", target_id: radio.id }] })]);
      return;
    }
    if (canManage) startFromRadio(radio, action);
  }

  function updateZone(patch) {
    setError(null);
    setZone((current) => ({ ...current, ...patch }));
  }

  function updateRule(key, patch) {
    setError(null);
    setRules((current) => current.map((rule) => (rule.key === key ? { ...rule, ...patch } : rule)));
  }

  function toggleTarget(key, type, id) {
    setError(null);
    setRules((current) =>
      current.map((rule) => {
        if (rule.key !== key) return rule;
        return hasTarget(rule, type, id)
          ? { ...rule, targets: rule.targets.filter((t) => !(t.target_type === type && String(t.target_id) === String(id))) }
          : { ...rule, targets: [...rule.targets, { target_type: type, target_id: String(id) }] };
      }),
    );
  }

  /** A pick from "Where is the place?": a real border, or a point that gets a circle. */
  function placeArea(choice) {
    const name = zone.name.trim() || !choice.label ? {} : { name: choice.label };
    setDrawing(false);
    if (choice.kind === "border") {
      setArea({ label: choice.label, border: choice.points, margin: 0 });
      updateZone({ shape_type: "polygon", points: choice.points, center_lat: null, center_lon: null, ...name });
      fitTo(choice.points.map(([lon, lat]) => ({ lat, lon })), 0.2);
      return;
    }
    setArea({ label: choice.label });
    updateZone({ shape_type: "circle", points: [], center_lat: choice.lat, center_lon: choice.lon, radius_m: choice.radius, ...name });
    setFitToken({ bounds: L.latLng(choice.lat, choice.lon).toBounds(choice.radius * 2.8), key: Date.now() });
  }

  /** Back to the question, with nothing on the map. */
  function changePlace() {
    setArea(null);
    setDrawing(false);
    updateZone({ shape_type: "circle", points: [], center_lat: null, center_lon: null, radius_m: DEFAULT_RADIUS });
  }

  function startDrawing() {
    setArea(null);
    setDrawMode("tap");
    updateZone({ shape_type: "polygon", points: [], center_lat: null, center_lon: null });
    setDrawing(true);
  }

  /** A finished finger trace becomes a shape with a sensible number of corners. */
  function finishTrace(points) {
    const ring = simplifyRing(points, 40);
    if (!ring || ring.length < 3) return;
    updateZone({ points: ring });
    setDrawing(false);
  }

  /** Pushes a place's own border out by a margin; Smaller steps back towards it. */
  function stepMargin(direction) {
    if (!area?.border) return;
    const at = MARGINS.indexOf(area.margin);
    const margin = MARGINS[Math.min(MARGINS.length - 1, Math.max(0, at + direction))];
    const ring = margin ? grownRing(area.border, margin) : area.border;
    if (!ring) return;
    setArea({ ...area, margin });
    updateZone({ points: margin ? simplifyRing(ring, 120) : ring });
  }

  /** Shape changes from the map. Moving a corner by hand ends Bigger/Smaller. */
  function shapeChangedOnMap(patch) {
    if (patch.points && area?.border) setArea({ label: area.label });
    updateZone(patch);
  }

  /** Draws the zone round where the watched people are right now. */
  function drawAround() {
    const points = [...highlighted].map((key) => positions.get(key)).filter(Boolean);
    if (!points.length) {
      setError("None of the chosen radios are reporting a position right now.");
      return;
    }
    setArea({ label: "" });
    updateZone({ shape_type: "circle", points: [], ...circleAroundAssets(points, AROUND_MARGIN_M) });
    setDrawing(false);
    fitTo(points);
  }

  const saveMutation = useMutation({
    mutationFn: saveGeofence,
    onSuccess: async (data) => {
      const quieted = Number(data?.quieted) || 0;
      setFeedback(
        quieted
          ? `Zone saved. ${quieted} already on the wrong side ${quieted === 1 ? "was" : "were"} recorded without an alarm.`
          : "Zone saved. Monitoring is on.",
      );
      closeEditor();
      await queryClient.invalidateQueries({ queryKey: ["geofences"] });
    },
    onError: (err) => setError(err.message),
  });


  function submit(event) {
    event.preventDefault();
    if (!zone.name.trim()) return setError("Give the zone a name.");
    if (!placed) return setError(zone.shape_type === "circle" ? "Draw the circle on the map." : "Finish the shape on the map: at least three corners.");
    if (drawing) return setError("Close the shape: click its first corner, or press Done.");
    if (crossed) return setError("The shape crosses over itself. Drag a corner to untangle it.");
    if (rules.length > 1 && rules.some((rule) => !rule.targets.length)) return setError("A rule has no radios. Choose some, or remove it.");
    const outOfOrder = rules.some((rule) => rule.steps.some((step, i) => i && !(Number(step.distance_m) > Number(rule.steps[i - 1].distance_m))));
    if (outOfOrder) return setError("Each step has to be further from the edge than the one before.");
    if (rules.some((rule) => rule.steps.some((step) => Number(step.distance_m) > MAX_STEP_M))) return setError(`Steps can be at most ${formatDistance(MAX_STEP_M)} from the edge.`);
    if (!orgId) return setError("Choose an organization.");
    saveMutation.mutate({
      id: zone.id,
      organization_id: Number(orgId),
      ...zonePayload(zone),
      rules: expanded.map((item) => item.payload),
      quiet,
    });
  }

  const place = previewQuery.data?.place;
  const summary = zoneSummary(zone, placed && !drawing, area?.label || place?.label, radios);

  return (
    <main className="flex h-screen w-screen flex-col overflow-hidden bg-ops-bg pt-[var(--ops-chrome)] text-neutral-200">
      <div className="flex min-h-0 flex-1 flex-col-reverse xl:flex-row">
        <aside className="flex min-h-0 flex-1 flex-col border-white/10 xl:w-[380px] xl:flex-none xl:border-r">
          {editing ? (
            <form className="flex min-h-0 flex-1 flex-col" onSubmit={submit}>
              <header className="flex items-center gap-2 border-b border-white/10 px-3 py-2.5">
                <button
                  aria-label="Back to zones"
                  className="rounded p-1 text-neutral-400 hover:bg-white/5 hover:text-neutral-100"
                  onClick={closeEditor}
                  type="button"
                >
                  <ArrowLeft size={15} />
                </button>
                <h1 className="text-[12px] font-bold text-neutral-100">{zone.id ? "Edit zone" : "New zone"}</h1>
              </header>

              <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-3">
                {isAdmin && !zone.id ? (
                  <select
                    aria-label="Organization"
                    className="field-input"
                    onChange={(event) => {
                      updateZone({ organization_id: event.target.value });
                      setRules([newRule()]);
                    }}
                    value={orgId}
                  >
                    <option value="">Choose organization</option>
                    {organizations.map((org) => <option key={org.id} value={org.id}>{org.name}</option>)}
                  </select>
                ) : null}

                {!placed && !drawing ? (
                  <WherePicker
                    aroundCount={highlighted.size}
                    onAround={drawAround}
                    onDraw={startDrawing}
                    onPlace={placeArea}
                    radios={radios}
                  />
                ) : (
                  <>
                    <AreaSection
                      area={area}
                      changePlace={changePlace}
                      drawMode={drawMode}
                      drawing={drawing}
                      setDrawMode={setDrawMode}
                      setDrawing={setDrawing}
                      setFitToken={setFitToken}
                      stepMargin={stepMargin}
                      updateZone={updateZone}
                      zone={zone}
                    />


                    <section>
                      <input
                        aria-label="Zone name"
                        className="field-input text-[12px] font-bold"
                        onChange={(event) => updateZone({ name: event.target.value })}
                        placeholder="Zone name, e.g. Kaduna base"
                        value={zone.name}
                      />
                    </section>

                    <RulesSection
                      focusRule={focusRule}
                      index={index}
                      rules={rules}
                      setFocusKey={setFocusKey}
                      setRules={setRules}
                      targets={targets}
                      toggleTarget={toggleTarget}
                      updateRule={updateRule}
                      verdictByKey={verdictByKey}
                    />
                  </>
                )}
              </div>

              {!placed && !drawing ? null : (
                <EditorFooter
                  breachTotal={breachTotal}
                  error={error}
                  expanded={expanded}
                  quiet={quiet}
                  saving={saveMutation.isPending}
                  setQuiet={setQuiet}
                  summary={summary}
                />
              )}
            </form>
          ) : (
            <ZoneList
              canManage={canManage}
              feedback={feedback}
              index={index}
              onEdit={startEdit}
              onFocus={focusZone}
              onNew={startNew}
              setFeedback={setFeedback}
              zones={zones}
              zonesQuery={zonesQuery}
            />
          )}
        </aside>

        <section className="relative h-[45vh] shrink-0 overflow-hidden xl:h-auto xl:flex-1">
          <ZoneMap
            basemap={basemap}
            drawing={drawing}
            editing={editing}
            fitToken={fitToken}
            cards={rules}
            highlighted={highlighted}
            members={members}
            onAddPoint={(point) => updateZone({ points: [...zone.points, point] })}
            onBasemapChange={setBasemap}
            onFinishPolygon={() => setDrawing(false)}
            onRadioAction={onRadioAction}
            onShapeChange={shapeChangedOnMap}
            onTrace={finishTrace}
            radios={radios}
            tracing={editing && drawing && drawMode === "trace"}
            zone={zone}
            zones={zones}
          />
          {editing ? null : <PlaceSearch onPick={(place) => setFitToken({ centre: { lat: place.lat, lon: place.lon }, zoom: 13, key: Date.now() })} />}
        </section>
      </div>
    </main>
  );
}
