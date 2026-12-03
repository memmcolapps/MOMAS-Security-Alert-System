import { AlertTriangle, ChevronRight, RefreshCw, ShieldCheck } from "lucide-react";
import { useRef } from "react";
import { formatDateTime } from "../../lib/format";
import { ageTone, alarmReference, displayName, elapsed, lifecycle, radioSync } from "./alarm-model";
import { KindTag } from "./AlarmParts";

/**
 * The alarm table. `allClear` says the empty state means nothing is open,
 * rather than that nothing matches the filters.
 */
export function AlarmList({ alerts: visibleAlerts, loading, selectedId, onSelect, now, allClear }) {
  const rowRefs = useRef(new Map());

  function onListKeyDown(event) {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const index = visibleAlerts.findIndex((alert) => rowRefs.current.get(alert.alert_key) === document.activeElement);
    if (index < 0) return;
    event.preventDefault();
    const next = visibleAlerts[index + (event.key === "ArrowDown" ? 1 : -1)];
    if (next) rowRefs.current.get(next.alert_key)?.focus();
  }

  return (
    <section className="glass-panel overflow-hidden rounded-lg">
      <div className="hidden md:grid-cols-[minmax(0,1.5fr)_110px_120px_90px_20px] lg:grid-cols-[minmax(190px,1.4fr)_120px_minmax(120px,0.8fr)_130px_130px_100px_24px] gap-3 border-b border-white/10 px-4 py-2 text-[9px] font-bold uppercase tracking-wider text-neutral-600 md:grid">
        <span>Alarm</span>
        <span>Type</span>
        <span className="md:max-lg:hidden">Assignment</span>
        <span>Status</span>
        <span className="md:max-lg:hidden">Raised</span>
        <span>Elapsed</span>
        <span />
      </div>
      {loading ? (
        <div className="flex h-52 items-center justify-center gap-2 text-xs text-neutral-500">
          <RefreshCw size={15} className="animate-spin" /> Loading alarms…
        </div>
      ) : visibleAlerts.length ? (
        // Arrow keys walk the rows; each row stays a real button so Enter and
        // Space keep working and screen readers still announce it as one.
        <div onKeyDown={onListKeyDown}>
          {visibleAlerts.map((alert) => {
            const state = lifecycle(alert);
            const rowSync = radioSync(alert);
            return (
              <button
                className={`grid w-full gap-3 border-b border-white/5 px-4 py-3 text-left hover:bg-white/[0.035] focus:bg-white/[0.06] focus:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ops-red-400/60 md:grid-cols-[minmax(0,1.5fr)_110px_120px_90px_20px] lg:grid-cols-[minmax(190px,1.4fr)_120px_minmax(120px,0.8fr)_130px_130px_100px_24px] md:items-center ${
                  String(selectedId) === String(alert.alert_key) ? "bg-white/[0.05]" : ""
                }`}
                key={alert.alert_key}
                ref={(node) => {
                  if (node) rowRefs.current.set(alert.alert_key, node);
                  else rowRefs.current.delete(alert.alert_key);
                }}
                onClick={() => onSelect(alert.alert_key)}
              >
                <span className="min-w-0">
                  <span className="block truncate text-[12px] font-bold text-neutral-200">{displayName(alert)}</span>
                  <span className="mt-0.5 block truncate font-mono text-[9px] text-neutral-600">
                    {alarmReference(alert)} · {alert.device_id}
                  </span>
                  {/* Raised has no column of its own on a tablet held upright. */}
                  <span className="mt-0.5 hidden truncate text-[10px] text-neutral-500 md:max-lg:block">
                    Raised {formatDateTime(alert.triggered_at)}
                  </span>
                </span>
                <KindTag alert={alert} />
                <span className="min-w-0 text-[10px] text-neutral-500 md:max-lg:hidden">
                  <span className="block truncate">{alert.unit_name || alert.pocstars_group_name || alert.organization_name || "Unassigned"}</span>
                  {alert.organization_name && alert.unit_name ? <span className="block truncate text-[9px] text-neutral-700">{alert.organization_name}</span> : null}
                </span>
                <span>
                  <span className={`inline-flex rounded-full border px-2 py-1 text-[9px] font-bold ${state.className}`}>{state.label}</span>
                  {rowSync ? (
                    <span className={`mt-1 flex items-center gap-1 text-[8px] font-bold ${rowSync.state === "failed" ? "text-ops-amber-300" : "text-blue-300"}`}>
                      <AlertTriangle size={9} /> {rowSync.label}
                    </span>
                  ) : null}
                </span>
                <span className="text-[10px] text-neutral-500 md:max-lg:hidden">{formatDateTime(alert.triggered_at)}</span>
                <span className={`text-[10px] font-bold ${ageTone(alert, now)}`}>{elapsed(alert.triggered_at, alert.resolved_at, now)}</span>
                <ChevronRight size={14} className="hidden text-neutral-700 md:block" />
              </button>
            );
          })}
        </div>
      ) : allClear ? (
        <div className="flex h-52 flex-col items-center justify-center text-center text-xs text-ops-green-300/80">
          <ShieldCheck size={28} className="mb-2 text-ops-green-400/60" />
          All clear
          <span className="mt-1 text-[10px] text-neutral-600">No alarms are currently open.</span>
        </div>
      ) : (
        <div className="flex h-52 flex-col items-center justify-center text-center text-xs text-neutral-600">
          <ShieldCheck size={28} className="mb-2 text-neutral-700" />
          No alarms match this view.
        </div>
      )}
    </section>
  );
}
