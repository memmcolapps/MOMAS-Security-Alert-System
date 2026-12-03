import { useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, RefreshCw, Siren } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlarmDrawer } from "../components/alarms/AlarmDrawer";
import { AlarmFilters } from "../components/alarms/AlarmFilters";
import { AlarmList } from "../components/alarms/AlarmList";
import { matchesFilter, sortAlarms } from "../components/alarms/alarm-model";
import { useAlarmActions } from "../components/alarms/use-alarm-actions";
import { getAlarm, listAlarms, subscribeAlerts } from "../lib/api";
import { isPlatformStaff } from "../lib/platform-roles";
import { useMe } from "../lib/use-me";

/**
 * Keeps "elapsed" honest between the 12-second refetches. Ticks only while
 * something is still open, and at minute-display granularity rather than every
 * second — the list can carry hundreds of rows.
 */
function useNow(active) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return undefined;
    const timer = window.setInterval(() => setNow(Date.now()), 15_000);
    return () => window.clearInterval(timer);
  }, [active]);
  return now;
}

export function AlarmsRoute() {
  const queryClient = useQueryClient();
  const [filter, setFilter] = useState("open");
  const [sort, setSort] = useState("newest");
  const [search, setSearch] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [selectedId, setSelectedId] = useState(null);
  const [feedConnected, setFeedConnected] = useState(false);

  const alarmsQuery = useQuery({
    queryKey: ["alarms", search, from, to],
    queryFn: () => listAlarms({ status: "all", search, from, to, limit: 500 }),
    refetchInterval: 12_000,
  });
  const detailQuery = useQuery({
    queryKey: ["alarm", selectedId],
    queryFn: () => getAlarm(selectedId),
    enabled: Boolean(selectedId),
  });
  // Operators get the consequence; administrators also get the raw upstream
  // code, because someone has to be able to diagnose the integration.
  const meQuery = useMe();
  const isPlatformAdmin = isPlatformStaff(meQuery.data?.user);

  const alerts = useMemo(() => alarmsQuery.data?.alerts || [], [alarmsQuery.data?.alerts]);
  const hasOpenAlarms = useMemo(() => alerts.some((alert) => Number(alert.status) < 2), [alerts]);
  const now = useNow(hasOpenAlarms);
  const visibleAlerts = useMemo(
    () => sortAlarms(alerts.filter((alert) => matchesFilter(alert, filter)), sort, now),
    [alerts, filter, sort, now],
  );
  // Counted server-side over the whole matching population — a tally taken from
  // the capped page would undercount once the archive grows past the limit.
  const counts = alarmsQuery.data?.counts || {};
  const selected = detailQuery.data?.alert || alerts.find((alert) => String(alert.alert_key) === String(selectedId)) || null;
  const radioDispatchReady = selected?.source === "geofence" || alarmsQuery.data?.actionsConfigured !== false;
  const isFiltered = Boolean(search || from || to);
  const busy = detailQuery.isFetching && !detailQuery.data;

  // Read through a ref so opening an alarm does not tear down and rebuild the
  // live feed — that reconnect made the status light flicker on every click.
  const selectedIdRef = useRef(selectedId);
  selectedIdRef.current = selectedId;

  useEffect(() => {
    const refresh = () => {
      queryClient.invalidateQueries({ queryKey: ["alarms"] });
      if (selectedIdRef.current) queryClient.invalidateQueries({ queryKey: ["alarm", selectedIdRef.current] });
    };
    const unsubscribe = subscribeAlerts({
      onEvent: refresh,
      onOpen: () => setFeedConnected(true),
      onError: () => setFeedConnected(false),
    });
    return () => {
      unsubscribe();
      setFeedConnected(false);
    };
  }, [queryClient]);

  const actions = useAlarmActions({ selected, selectedId, radioDispatchReady });
  const closeDrawer = useCallback(() => setSelectedId(null), []);

  return (
    <main className="min-h-screen bg-ops-bg px-4 pb-10 pt-[calc(var(--ops-chrome)+2rem)] text-neutral-200 md:px-6">
      <header className="mb-6 flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="flex items-center gap-2 text-xl font-bold text-ops-red-400">
            <Siren size={21} /> Alarm Operations
          </h1>
          <p className="mt-1 text-[11px] text-neutral-500">
            Radio SOS and geofence alarms are retained as an operational record.
          </p>
        </div>
        <div className="flex items-center gap-2 text-[10px] text-neutral-500">
          <span className={`h-2 w-2 rounded-full ${feedConnected ? "bg-ops-green-400" : "bg-neutral-600"}`} />
          {alarmsQuery.isFetching ? "Refreshing…" : feedConnected ? "Live feed connected" : "Live feed reconnecting…"}
          <button className="rounded p-1.5 hover:bg-white/5 hover:text-neutral-200" onClick={() => alarmsQuery.refetch()} title="Refresh alarms">
            <RefreshCw size={13} className={alarmsQuery.isFetching ? "animate-spin" : ""} />
          </button>
        </div>
      </header>

      {alarmsQuery.data?.actionsConfigured === false ? (
        <section className="mb-5 flex items-start gap-3 rounded-lg border border-ops-amber/30 bg-ops-amber/[0.07] px-4 py-3 text-[11px] text-ops-amber-200">
          <AlertTriangle size={16} className="mt-0.5 shrink-0" />
          <div>
            <strong>Radio dispatch is not configured.</strong>
            <p className="mt-0.5 text-ops-amber-100/60">
              Radio alarms keep logging, but responding and resolving them stays disabled until an administrator finishes setup.
              Geofence alarms are unaffected.
            </p>
          </div>
        </section>
      ) : null}

      <AlarmFilters
        counts={counts}
        filter={filter}
        from={from}
        onFilter={setFilter}
        onFrom={setFrom}
        onSearch={setSearch}
        onSort={setSort}
        onTo={setTo}
        search={search}
        sort={sort}
        to={to}
      />

      <AlarmList
        alerts={visibleAlerts}
        allClear={filter === "open" && !isFiltered}
        loading={alarmsQuery.isLoading}
        now={now}
        onSelect={setSelectedId}
        selectedId={selectedId}
      />

      {selected ? (
        <AlarmDrawer
          actions={actions}
          busy={busy}
          events={detailQuery.data?.events}
          isPlatformAdmin={isPlatformAdmin}
          now={now}
          onClose={closeDrawer}
          selected={selected}
        />
      ) : null}
    </main>
  );
}
