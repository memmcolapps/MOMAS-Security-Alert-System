import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Bell, ChevronRight, RefreshCw, SatelliteDish } from "lucide-react";
import { triggerScrape } from "../../lib/api";
import { NIGERIAN_STATES, severityColors, typeIcons } from "../../lib/domain";
import { relativeDay } from "../../lib/format";
import { Button, Skeleton } from "../ui";

function iconForType(type) {
  return typeIcons[type] || "fa-circle-exclamation";
}

/** The incident feed down the right: filters, the list, and a manual scrape for operators. */
export function IntelligenceFeed({
  panelOpen,
  setPanelOpen,
  narrow,
  gridActive,
  sosAlarm,
  filters,
  setFilters,
  visibleIncidents,
  incidentQuery,
  selectedIncidentId,
  setSelectedIncidentId,
  canTriggerScrape,
}) {
  const queryClient = useQueryClient();
  const scrapeMutation = useMutation({
    mutationFn: triggerScrape,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["incidents"] }),
  });

  return (
    <aside
      className={`glass-panel absolute right-0 top-[var(--ops-chrome)] z-[1000] flex h-[calc(100vh-var(--ops-chrome))] w-[380px] max-w-[calc(100vw-32px)] flex-col border-r-0 transition-transform ${
        panelOpen ? "translate-x-0" : "translate-x-full"
      } ${narrow && gridActive ? "hidden" : ""}`}
    >
      <div className="border-b border-white/10 p-3.5">
        <div className="mb-2 flex items-center justify-between">
          <div className="flex items-center gap-2 text-xs font-bold text-ops-red">
            <SatelliteDish size={14} /> Live Intelligence Feed
          </div>
          <div className="flex items-center gap-1">
            <button
              className={`rounded p-1 ${sosAlarm.ringing.length ? "animate-pulse text-ops-red" : "text-neutral-500 hover:text-neutral-100"}`}
              onClick={sosAlarm.silence}
              title={sosAlarm.ringing.length ? "Silence the SOS siren" : "SOS siren is armed"}
            >
              <Bell size={15} />
            </button>
            <button className="rounded p-1 text-neutral-500 hover:text-neutral-100" onClick={() => setPanelOpen(false)}>
              <ChevronRight size={16} />
            </button>
          </div>
        </div>
        <div className="flex flex-wrap gap-1.5">
          <select className="min-w-[90px] flex-1 rounded border border-white/10 bg-white/5 px-2 py-1 text-[10px]" value={filters.severity} onChange={(event) => setFilters({ ...filters, severity: event.target.value })}>
            <option value="">All Severities</option>
            <option value="RED">AMBER - Critical</option>
            <option value="ORANGE">ORANGE - Serious</option>
            <option value="YELLOW">TEAL - Moderate</option>
            <option value="BLUE">BLUE - Low</option>
          </select>
          <select className="min-w-[90px] flex-1 rounded border border-white/10 bg-white/5 px-2 py-1 text-[10px]" value={filters.type} onChange={(event) => setFilters({ ...filters, type: event.target.value })}>
            <option value="">All Types</option>
            <option value="bombing">Bombing / IED</option>
            <option value="kidnapping">Kidnapping</option>
            <option value="massacre">Massacre</option>
            <option value="banditry">Banditry / Raid</option>
            <option value="terrorism">Terrorism</option>
            <option value="armed_attack">Armed Attack</option>
            <option value="displacement">Displacement</option>
          </select>
          <select className="min-w-[90px] flex-1 rounded border border-white/10 bg-white/5 px-2 py-1 text-[10px]" value={filters.state} onChange={(event) => setFilters({ ...filters, state: event.target.value })}>
            <option value="">All States</option>
            {NIGERIAN_STATES.map((state) => (
              <option value={state} key={state}>
                {state}
              </option>
            ))}
          </select>
        </div>
        <div className="mt-2 flex justify-between text-[10px] text-neutral-500">
          <span>{visibleIncidents.length} incidents</span>
          <span>{incidentQuery.isFetching ? "Refreshing..." : "Live"}</span>
        </div>
      </div>

      <div className="scrollbar-thin flex-1 overflow-y-auto">
        {incidentQuery.isLoading ? (
          // Shaped like the incident rows: title, place and date, evidence.
          <div aria-busy="true" aria-label="Loading incidents">
            {Array.from({ length: 6 }, (_, index) => (
              <div key={index} className="border-b border-white/5 px-3.5 py-2.5">
                <div className="mb-1.5 flex items-center gap-2">
                  <Skeleton className="h-3 w-3 rounded-full" />
                  <Skeleton className="h-3 w-3/4" />
                </div>
                <div className="flex items-center justify-between">
                  <Skeleton className="h-2.5 w-2/5 bg-white/[0.05]" />
                  <Skeleton className="h-2.5 w-10 bg-white/[0.05]" />
                </div>
                <Skeleton className="mt-1.5 h-2 w-1/4 bg-white/[0.04]" />
              </div>
            ))}
          </div>
        ) : visibleIncidents.length ? (
          visibleIncidents.map((incident) => (
            <article
              className={`cursor-pointer border-b border-white/5 px-3.5 py-2.5 hover:bg-white/[0.04] ${
                Number(selectedIncidentId) === Number(incident.id) ? "bg-white/[0.06]" : ""
              }`}
              key={incident.id || `${incident.date}-${incident.title}`}
              onClick={() => setSelectedIncidentId(incident.id)}
            >
              <div className="mb-1 flex items-start gap-2">
                <i className={`fas ${iconForType(incident.type)} mt-0.5 text-xs`} style={{ color: severityColors[incident.severity] || "#aaa" }} />
                <h3 className="flex-1 text-[11px] font-semibold leading-snug text-neutral-200">{incident.title || incident.type || "Incident"}</h3>
              </div>
              <div className="flex flex-wrap items-center gap-1.5 text-[10px] text-neutral-500">
                <span>{[incident.location, incident.state].filter(Boolean).join(", ") || "Nigeria"}</span>
                <span className="ml-auto">{relativeDay(incident.date)}</span>
              </div>
              <div className="mt-1 flex items-center gap-2 text-[9px] text-neutral-600">
                <span>{incident.evidence_count || 0} evidence</span>
                {incident.confidence_score ? <span>{incident.confidence_score}% confidence</span> : null}
              </div>
              {incident.description ? <p className="mt-1 line-clamp-2 text-[10px] leading-snug text-neutral-600">{incident.description}</p> : null}
            </article>
          ))
        ) : (
          <div className="flex h-56 flex-col items-center justify-center px-6 text-center text-xs text-neutral-600">
            <SatelliteDish size={28} className="mb-2" />
            No incidents match this period and filter set.
          </div>
        )}
      </div>

      {canTriggerScrape ? (
        <div className="border-t border-white/10 p-3.5">
          <Button
            variant="outline"
            tone="red"
            size="xs"
            className="w-full"
            disabled={scrapeMutation.isPending}
            onClick={() => scrapeMutation.mutate()}
          >
            <RefreshCw size={13} className={scrapeMutation.isPending ? "animate-spin" : ""} />
            Trigger Manual Scrape
          </Button>
          {scrapeMutation.error ? (
            <p className="mt-2 text-[10px] text-ops-red">{scrapeMutation.error.message}</p>
          ) : null}
        </div>
      ) : null}
    </aside>
  );
}
