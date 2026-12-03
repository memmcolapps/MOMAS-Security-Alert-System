import { Link } from "@tanstack/react-router";
import { Siren } from "lucide-react";
import { relativeDay } from "../../lib/format";
import { Button } from "../ui";
import { isRadioSos } from "./operations-model";

/** "n active alarms" at the top of the map, with the newest one and a way to it. */
export function AlarmBanner({ activeAlerts, liveMode, trackedIds, onTrack }) {
  return (
    <section
      data-grid-avoid=""
      className={`glass-panel absolute left-1/2 z-[1001] flex w-[min(440px,calc(100vw-32px))] -translate-x-1/2 items-center gap-3 rounded-lg border-ops-red/50 px-3 py-2.5 ${liveMode ? "top-[calc(var(--ops-chrome)+3.5rem)]" : "top-[calc(var(--ops-chrome)+0.75rem)]"}`}>
      <span className="relative grid h-8 w-8 shrink-0 place-items-center rounded-full bg-ops-red/15 text-ops-red-300">
        <span className="absolute inset-0 animate-ping rounded-full border border-ops-red-400/30" />
        <Siren size={15} />
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2 text-[11px] font-bold text-ops-red-300">
          {activeAlerts.length} active alarm{activeAlerts.length === 1 ? "" : "s"}
        </div>
        <p className="truncate text-[9px] text-neutral-500">
          Latest: {activeAlerts[0].asset_name || activeAlerts[0].dev_name || activeAlerts[0].device_name || `Device ${activeAlerts[0].device_id}`} · {relativeDay(activeAlerts[0].triggered_at)}
        </p>
      </div>
      {isRadioSos(activeAlerts[0]) && !trackedIds.has(String(activeAlerts[0].device_id)) ? (
        <Button
          size="xs"
          className="shrink-0"
          onClick={() => onTrack(activeAlerts[0].device_id)}
        >
          Track
        </Button>
      ) : null}
      <Link to="/alarms" className="shrink-0 rounded border border-ops-red/40 px-2.5 py-1.5 text-[9px] font-bold text-ops-red-300 hover:bg-ops-red/10">
        Open alarms
      </Link>
    </section>
  );
}
