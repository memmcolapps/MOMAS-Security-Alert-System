import { useEffect, useRef } from "react";
import { sosPopup } from "../operations-map/popups";
import { isRadioSos } from "./operations-model";

/**
 * Flies the map to an alarm: each new one as it arrives (and gives a new radio
 * SOS a tile when several radios are tracked), and one handed over from the
 * alarms screen with ?focus=.
 */
export function useSosFocus({
  activeAlerts,
  alertsReady,
  showSosRadios,
  gridActiveRef,
  setFocusTarget,
  requestedFocusKey,
  navigate,
}) {
  const knownSosIdsRef = useRef(null);
  const pendingSosFocusIdsRef = useRef(new Set());
  const consumedFocusKeyRef = useRef(null);

  useEffect(() => {
    // Wait for the first fetch to land before deciding what counts as "already
    // known". This effect also runs on the very first render, when the query is
    // still pending and `activeAlerts` is empty — seeding from that empty list
    // made every alarm that was already open look like a brand-new arrival on
    // each page load, siren and auto-focus included.
    if (!alertsReady) return;
    const activeIds = activeAlerts.map((alert) => String(alert.alert_key || `pocstars:${alert.sos_msg_id}`)).filter(Boolean);
    if (!knownSosIdsRef.current) {
      knownSosIdsRef.current = new Set(activeIds);
      return;
    }

    const newIds = activeIds.filter((id) => !knownSosIdsRef.current.has(id));
    activeIds.forEach((id) => knownSosIdsRef.current.add(id));
    // Several radios on screen: every new radio SOS gets a tile of its own.
    if (gridActiveRef.current) {
      const fresh = new Set(newIds);
      showSosRadios(
        activeAlerts
          .filter((alert) => isRadioSos(alert) && fresh.has(String(alert.alert_key || `pocstars:${alert.sos_msg_id}`)))
          .map((alert) => alert.device_id),
      );
    }
    newIds.forEach((id) => pendingSosFocusIdsRef.current.add(id));
    const focusAlert = activeAlerts.find(
      (alert) =>
        pendingSosFocusIdsRef.current.has(String(alert.alert_key || `pocstars:${alert.sos_msg_id}`)) &&
        Number.isFinite(Number(alert.map_lat)) &&
        Number.isFinite(Number(alert.map_lon)),
    );
    if (focusAlert) {
      const focusId = String(focusAlert.alert_key || `pocstars:${focusAlert.sos_msg_id}`);
      pendingSosFocusIdsRef.current.delete(focusId);
      setFocusTarget({
        kind: "alarm",
        id: focusId,
        key: `${focusId}-${Date.now()}`,
        lat: Number(focusAlert.map_lat),
        lon: Number(focusAlert.map_lon),
        zoom: 15,
        label: focusAlert.asset_name || focusAlert.dev_name || focusAlert.device_name || `Device ${focusAlert.device_id}`,
        popupHtml: sosPopup(focusAlert),
      });
    }

    const activeSet = new Set(activeIds);
    pendingSosFocusIdsRef.current.forEach((id) => {
      if (!activeSet.has(id)) pendingSosFocusIdsRef.current.delete(id);
    });
  }, [activeAlerts, alertsReady, showSosRadios, gridActiveRef, setFocusTarget]);

  // "Show on operations map" hands an alarm over from the alarms screen.
  useEffect(() => {
    if (!requestedFocusKey || consumedFocusKeyRef.current === requestedFocusKey) return;
    const alert = activeAlerts.find((candidate) => String(candidate.alert_key) === String(requestedFocusKey));
    if (!alert || !Number.isFinite(Number(alert.map_lat)) || !Number.isFinite(Number(alert.map_lon))) return;
    consumedFocusKeyRef.current = requestedFocusKey;
    setFocusTarget({
      kind: "alarm",
      id: requestedFocusKey,
      key: `${requestedFocusKey}-${Date.now()}`,
      lat: Number(alert.map_lat),
      lon: Number(alert.map_lon),
      zoom: 16,
      label: alert.asset_name || alert.dev_name || alert.device_name || `Device ${alert.device_id}`,
      popupHtml: sosPopup(alert),
    });
    // Drop the parameter once used so a later refresh does not re-focus.
    navigate({ to: "/", search: (previous) => (previous?.track ? { track: previous.track } : {}), replace: true });
  }, [requestedFocusKey, activeAlerts, navigate, setFocusTarget]);
}
