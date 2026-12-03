import { Link } from "@tanstack/react-router";
import { AlertTriangle, Map as MapIcon, MapPin, RefreshCw, RotateCcw, X } from "lucide-react";
import { useEffect, useRef } from "react";
import { geofenceDistance, geofenceTitle, isPersonAlarm, LEVEL_STYLES, levelOf, personAlarmAdvice } from "../../lib/alarm-levels";
import { formatDateTime } from "../../lib/format";
import { COLORS } from "../../lib/theme";
import { AlarmMiniMap } from "../AlarmMiniMap";
import { Button } from "../ui";
import { alarmReference, coordinates, displayName, elapsed, lifecycle } from "./alarm-model";
import { AlarmActions } from "./AlarmActions";
import { AlarmActivity } from "./AlarmActivity";
import { Detail, KindTag } from "./AlarmParts";
import { RadioTraffic } from "./RadioTraffic";

/** One alarm's details, location, radio traffic, actions and history. */
export function AlarmDrawer({ selected, now, onClose: closeDrawer, actions, events, busy, isPlatformAdmin }) {
  const drawerRef = useRef(null);
  const closeButtonRef = useRef(null);
  const { feedback, sync, actionsBlocked, retrySync } = actions;
  const position = coordinates(selected);
  const selectedId = selected.alert_key;

  // Escape closes the drawer, and Tab stays inside it while it is open.
  useEffect(() => {
    const restoreTo = document.activeElement;
    closeButtonRef.current?.focus();

    const onWindowKeyDown = (event) => {
      if (event.key === "Escape") closeDrawer();
    };
    const onDrawerKeyDown = (event) => {
      if (event.key !== "Tab" || !drawerRef.current) return;
      const focusable = [
        ...drawerRef.current.querySelectorAll(
          'a[href],button:not([disabled]),textarea:not([disabled]),input:not([disabled]),select:not([disabled]),[tabindex]:not([tabindex="-1"])',
        ),
      ];
      if (!focusable.length) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };

    const drawer = drawerRef.current;
    window.addEventListener("keydown", onWindowKeyDown);
    drawer?.addEventListener("keydown", onDrawerKeyDown);
    return () => {
      window.removeEventListener("keydown", onWindowKeyDown);
      drawer?.removeEventListener("keydown", onDrawerKeyDown);
      if (restoreTo instanceof window.HTMLElement) restoreTo.focus();
    };
  }, [selectedId, closeDrawer]);

  return (
    <div className="fixed inset-0 z-[1200] flex justify-end bg-black/55" onMouseDown={(event) => event.target === event.currentTarget && closeDrawer()}>
      <aside
        ref={drawerRef}
        aria-label={`Alarm ${alarmReference(selected)}`}
        aria-modal="true"
        className="h-full w-full max-w-lg overflow-y-auto border-l border-ops-red/30 bg-ops-surface p-5 shadow-2xl"
        role="dialog"
      >
        <div className="flex items-start justify-between gap-4">
          <div>
            <div className="mb-2 flex flex-wrap items-center gap-2">
              <span className={`inline-flex rounded-full border px-2 py-1 text-[9px] font-bold ${lifecycle(selected).className}`}>{lifecycle(selected).label}</span>
              <KindTag alert={selected} size={11} />
              <span className="font-mono text-[9px] text-neutral-700">{alarmReference(selected)}</span>
            </div>
            <h2 className="text-lg font-bold text-neutral-100">{displayName(selected)}</h2>
            <p className="mt-1 text-[10px] text-neutral-500">
              {formatDateTime(selected.triggered_at)} · {elapsed(selected.triggered_at, selected.resolved_at, now)}
            </p>
          </div>
          <button
            ref={closeButtonRef}
            className="rounded p-1 text-neutral-500 hover:bg-white/5 hover:text-neutral-100"
            onClick={closeDrawer}
            aria-label="Close alarm details"
          >
            <X size={18} />
          </button>
        </div>

        {feedback ? (
          <div
            className={`mt-4 rounded-md border px-3 py-2 text-[10px] ${feedback.type === "error" ? "border-ops-red-400/40 bg-ops-red/10 text-ops-red-200" : "border-ops-green-400/30 bg-ops-green-400/10 text-ops-green-200"}`}
            role="status"
          >
            {feedback.message}
          </div>
        ) : null}

        {sync ? (
          <div
            className={`mt-4 rounded-md border px-3 py-2 text-[10px] ${
              sync.state === "failed" ? "border-ops-amber/40 bg-ops-amber/[0.08] text-ops-amber-200" : "border-blue-400/30 bg-blue-400/[0.08] text-blue-200"
            }`}
          >
            <strong className="flex items-center gap-1.5">
              {sync.state === "failed" ? <AlertTriangle size={12} /> : <RefreshCw size={12} className="animate-spin" />}
              {sync.label}
            </strong>
            <p className="mt-1 opacity-70">{sync.message}</p>
            {sync.consequence ? <p className="mt-1 opacity-70">{sync.consequence}</p> : null}
            {sync.state === "failed" ? (
              <Button
                variant="outline"
                tone="amber"
                size="xs"
                className="mt-2"
                disabled={actionsBlocked}
                onClick={retrySync}
              >
                <RotateCcw size={11} /> Retry radio update
              </Button>
            ) : null}
          </div>
        ) : null}

        {personAlarmAdvice(selected) ? (
          <p className={`mt-4 rounded-lg border px-3 py-2 text-[11px] ${LEVEL_STYLES[levelOf(selected)].chip}`}>{personAlarmAdvice(selected)}</p>
        ) : null}

        <section className="mt-5 grid grid-cols-2 gap-2">
          {isPersonAlarm(selected) ? (
            <>
              <Detail label="Person" value={selected.asset_name} />
              <Detail label="Device" value={selected.metadata?.device || "—"} />
            </>
          ) : (
            <>
              <Detail label="Device" value={selected.device_id} />
              <Detail label={selected.source === "geofence" ? "Zone" : "Operator"} value={selected.geofence_name || selected.dev_operator || selected.device_name} />
            </>
          )}
          {isPersonAlarm(selected) ? (
            <Detail label="Level" value={`${LEVEL_STYLES[levelOf(selected)].label} · ${geofenceTitle(selected).toLowerCase()}`} />
          ) : selected.source === "geofence" ? (
            <Detail
              label="Level"
              value={`${LEVEL_STYLES[levelOf(selected)].label} · ${geofenceTitle(selected).toLowerCase()} · ${geofenceDistance(selected)}`}
            />
          ) : null}
          <Detail label="Organization" value={selected.organization_name || "Unassigned"} />
          <Detail label="Unit / group" value={selected.unit_name || selected.pocstars_group_name || "—"} />
          <Detail label="Started by" value={selected.acknowledged_by_name || selected.acknowledged_by_email || "—"} />
          <Detail label="Resolved by" value={selected.resolved_by_name || selected.resolved_by_email || "—"} />
        </section>

        <section className="mt-3 rounded-lg border border-white/10 bg-white/[0.025] p-3">
          <div className="flex items-center justify-between gap-2">
            <span className="flex items-center gap-2 text-[10px] font-bold text-neutral-400"><MapPin size={13} /> {isPersonAlarm(selected) ? geofenceDistance(selected) : selected.source === "geofence" ? "Alarm location" : "Where the SOS was pressed"}</span>
            {/* The map carries open alarms only, so a resolved one has nothing to focus.
                A radio SOS opens tracking instead: the person may still be moving. */}
            {Number(selected.status) < 2 && selected.source !== "geofence" && selected.device_id ? (
              <Link
                className="inline-flex items-center gap-1 rounded bg-ops-red px-2 py-1 text-[9px] font-bold text-white hover:bg-ops-red-400"
                search={{ track: String(selected.device_id) }}
                to="/"
              >
                <MapIcon size={10} /> Track on operations map
              </Link>
            ) : position && Number(selected.status) < 2 ? (
              <Link
                className="inline-flex items-center gap-1 rounded border border-white/10 px-2 py-1 text-[9px] font-bold text-neutral-400 hover:bg-white/5 hover:text-neutral-100"
                search={{ focus: selected.alert_key }}
                to="/"
              >
                <MapIcon size={10} /> Show on operations map
              </Link>
            ) : null}
          </div>
          {position ? (
            <>
              <div className="mt-2">
                <AlarmMiniMap
                  accent={selected.source === "geofence" ? "#38bdf8" : COLORS.red.DEFAULT}
                  label={displayName(selected)}
                  lat={position.lat}
                  lon={position.lon}
                />
              </div>
              <p className="mt-2 font-mono text-[10px] text-neutral-500">
                {position.lat.toFixed(6)}, {position.lon.toFixed(6)}
              </p>
            </>
          ) : (
            <p className="mt-2 text-[11px] text-neutral-500">
              No location was reported with this alarm. Confirm the position by voice before dispatching.
            </p>
          )}
        </section>

        {selected.source !== "geofence" ? <RadioTraffic alert={selected} /> : null}

        <AlarmActions actions={actions} position={position} selected={selected} />

        <AlarmActivity busy={busy} events={events} isPlatformAdmin={isPlatformAdmin} />
      </aside>
    </div>
  );
}
