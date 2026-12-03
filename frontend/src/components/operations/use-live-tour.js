import { useEffect, useMemo, useState } from "react";
import { devicePopup, dronePopup, incidentPopup } from "../operations-map/popups";

/**
 * The Live tour: the map moves to each incident, radio and drone in turn,
 * six seconds each. Starting it stops tracking.
 */
export function useLiveTour({ liveMode, setLiveMode, visibleIncidents, devices, locations, drones, setFocusTarget, stopTracking }) {
  const [tourPaused, setTourPaused] = useState(false);
  const [tourIndex, setTourIndex] = useState(0);

  const tourStops = useMemo(() => {
    const incidentStops = visibleIncidents
      .filter((incident) => Number.isFinite(Number(incident.lat)) && Number.isFinite(Number(incident.lon)))
      .slice()
      .sort((a, b) => {
        const ad = new Date(a.date || a.created_at || 0).getTime();
        const bd = new Date(b.date || b.created_at || 0).getTime();
        return bd - ad;
      })
      .map((incident) => ({
        kind: "incident",
        id: `inc-${incident.id || `${incident.date}-${incident.title}`}`,
        lat: Number(incident.lat),
        lon: Number(incident.lon),
        label: incident.title || incident.type || "Incident",
        popupHtml: incidentPopup(incident),
      }));
    const registry = new Map(devices.map((device) => [String(device.device_id), device]));
    const deviceStops = locations
      .filter((location) => {
        const reg = registry.get(String(location.Uid));
        return reg?.active && Number.isFinite(Number(location.Lat)) && Number.isFinite(Number(location.Lng));
      })
      .map((location) => ({
        kind: "device",
        id: `dev-${location.Uid}`,
        lat: Number(location.Lat),
        lon: Number(location.Lng),
        label: registry.get(String(location.Uid))?.name || location.Uid,
        popupHtml: devicePopup(location, registry),
      }));
    const droneStops = drones
      .filter((drone) => Number.isFinite(Number(drone.lat)) && Number.isFinite(Number(drone.lon)))
      .map((drone) => ({
        kind: "drone",
        id: `drone-${drone.sysid}`,
        lat: Number(drone.lat),
        lon: Number(drone.lon),
        label: drone.name || `Drone ${drone.sysid}`,
        popupHtml: dronePopup(drone),
      }));
    return [...incidentStops, ...deviceStops, ...droneStops];
  }, [visibleIncidents, devices, locations, drones]);

  useEffect(() => {
    if (!liveMode || tourPaused || !tourStops.length) return undefined;
    const stop = tourStops[tourIndex % tourStops.length];
    setFocusTarget({ ...stop, key: `${stop.id}-${Date.now()}` });
    const timer = window.setTimeout(() => {
      setTourIndex((idx) => (idx + 1) % tourStops.length);
    }, 6000);
    return () => window.clearTimeout(timer);
  }, [liveMode, tourPaused, tourIndex, tourStops, setFocusTarget]);

  useEffect(() => {
    if (liveMode && tourIndex >= tourStops.length) setTourIndex(0);
  }, [liveMode, tourStops.length, tourIndex]);

  function startLiveMode() {
    stopTracking();
    setTourIndex(0);
    setTourPaused(false);
    setLiveMode(true);
  }
  function stopLiveMode() {
    setLiveMode(false);
    setTourPaused(false);
    setFocusTarget(null);
  }
  function skipTour() {
    setTourIndex((idx) => (idx + 1) % Math.max(tourStops.length, 1));
  }
  const currentStop = tourStops.length ? tourStops[tourIndex % tourStops.length] : null;

  return { tourPaused, setTourPaused, tourIndex, tourStops, currentStop, startLiveMode, stopLiveMode, skipTour };
}
