import { useQueries, useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { getDronePositions, getGeofenceTargets, getLocations } from "../../lib/api";
import { useTargetIndex } from "./zone-model";

/**
 * Who a zone can watch (radios, units, people, per organization) and where
 * every radio and drone is right now.
 */
export function useGeofenceTargets({ orgId, isAdmin, zones, editing, hasDrone }) {
  // Staff see zones from many organizations, so names are loaded for each of
  // them; everyone else has one organization and this is a single request.
  const targetOrgs = useMemo(() => {
    const ids = new Set(orgId ? [orgId] : []);
    if (isAdmin) zones.forEach((item) => ids.add(String(item.organization_id)));
    return [...ids];
  }, [orgId, isAdmin, zones]);
  const targetQueries = useQueries({
    queries: (targetOrgs.length || isAdmin ? targetOrgs : [""]).map((id) => ({
      queryKey: ["geofence-targets", id],
      queryFn: () => getGeofenceTargets(id),
      staleTime: 60_000,
    })),
  });
  const targetsData = targetQueries.map((query) => query.data);
  const targetsKey = targetsData.map((data) => (data ? 1 : 0)).join("") + targetQueries.map((query) => query.dataUpdatedAt).join(",");
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const allTargets = useMemo(() => targetsData.filter(Boolean), [targetsKey]);
  const targets = targetQueries[targetOrgs.indexOf(orgId)]?.data || (!isAdmin ? targetQueries[0]?.data : null);
  const index = useTargetIndex(allTargets);

  // Radios report every 3 s; this map refreshes their positions every 5 s.
  const radiosQuery = useQuery({ queryKey: ["locations"], queryFn: () => getLocations(), refetchInterval: 5_000 });
  // Without the Drones module the server refuses this, and every refusal is
  // logged as a security event, so only ask when the org has drones.
  const dronesQuery = useQuery({
    queryKey: ["drone-positions"],
    queryFn: getDronePositions,
    refetchInterval: 10_000,
    enabled: Boolean(hasDrone),
  });

  const positions = useMemo(() => {
    const map = new Map();
    for (const row of radiosQuery.data?.data || []) {
      const lat = Number(row.Lat);
      const lon = Number(row.Lng ?? row.Lon);
      if (!Number.isFinite(lat) || !Number.isFinite(lon) || (lat === 0 && lon === 0)) continue;
      map.set(`radio:${row.Uid}`, { lat, lon });
    }
    for (const drone of dronesQuery.data?.drones || []) {
      const lat = Number(drone.lat);
      const lon = Number(drone.lon);
      if (!Number.isFinite(lat) || !Number.isFinite(lon) || (lat === 0 && lon === 0)) continue;
      map.set(`drone:${drone.sysid}`, { lat, lon });
    }
    return map;
  }, [radiosQuery.data, dronesQuery.data]);

  // Only this organization's radios, once we know which those are.
  const radios = useMemo(() => {
    const source = editing ? (targets ? [targets] : []) : allTargets;
    const known = source.length ? new Set(source.flatMap((item) => (item.radios || []).map((radio) => `radio:${radio.device_id}`))) : null;
    const list = [];
    for (const [key, position] of positions) {
      if (!key.startsWith("radio:")) continue;
      if (known && !known.has(key)) continue;
      list.push({ key, id: key.slice(6), name: index.names.get(key) || `Radio ${key.slice(6)}`, ...position });
    }
    return list;
  }, [positions, targets, allTargets, editing, index]);

  return { targetOrgs, targetQueries, allTargets, targets, index, radiosQuery, positions, radios };
}
