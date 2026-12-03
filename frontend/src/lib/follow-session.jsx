import { useQuery } from "@tanstack/react-query";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { getLocations } from "./api";
import { bearingBetween, distanceMetres } from "./geo";

const FollowContext = createContext(null);

/**
 * Hands the destination to whatever navigation app the device has. Origin is
 * deliberately omitted: Google routes from the device's own location, which
 * means the responder's position is never sent anywhere, and the URL can be
 * built synchronously inside the click handler - an async build would be
 * popup-blocked, because by the time a geolocation callback fires the browser
 * no longer considers it a user gesture.
 */
export function navigationUrl(target) {
  const destination = `${target.lat.toFixed(6)},${target.lon.toFixed(6)}`;
  return `https://www.google.com/maps/dir/?api=1&destination=${destination}&travelmode=driving&dir_action=navigate`;
}

// Whether this browser is installed in a vehicle rather than sitting on a desk.
// Nothing on the server can tell us - the same account signs in from both - so
// the crew marks the device once, and that is what decides whether we ask for
// location up front.
const MOBILE_STATION_KEY = "momas_mobile_station";

export function isMobileStation() {
  try {
    return window.localStorage.getItem(MOBILE_STATION_KEY) === "true";
  } catch {
    return false;
  }
}

export function FollowProvider({ children }) {
  const [target, setTarget] = useState(null);
  // Bumped by each follow(), so starting a response restarts the GPS watch
  // while a moving destination does not.
  const [followSession, setFollowSession] = useState(0);
  const [position, setPosition] = useState(null);
  const [error, setError] = useState("");
  const [permission, setPermission] = useState("unknown");
  const [mobileStation, setMobileStationState] = useState(isMobileStation);
  const watchRef = useRef(null);

  const setMobileStation = useCallback((value) => {
    try {
      window.localStorage.setItem(MOBILE_STATION_KEY, value ? "true" : "false");
    } catch {
      // A browser refusing storage still gets the setting for this session.
    }
    setMobileStationState(Boolean(value));
  }, []);

  // Asking forces the browser's prompt, which only the person holding the
  // device can answer - no server or admin console can grant this for them.
  const requestLocationAccess = useCallback(
    () =>
      new Promise((resolve) => {
        if (!window.navigator.geolocation) {
          setPermission("unsupported");
          resolve("unsupported");
          return;
        }
        window.navigator.geolocation.getCurrentPosition(
          () => {
            setPermission("granted");
            resolve("granted");
          },
          (failure) => {
            const next = failure.code === failure.PERMISSION_DENIED ? "denied" : "prompt";
            setPermission(next);
            resolve(next);
          },
          { enableHighAccuracy: true, timeout: 15000, maximumAge: 60000 },
        );
      }),
    [],
  );

  // Read the current state without prompting, and keep it live - a crew that
  // fixes the setting in browser preferences should see the indicator go green
  // without signing in again.
  useEffect(() => {
    if (!window.navigator.geolocation) {
      setPermission("unsupported");
      return undefined;
    }
    if (!window.navigator.permissions?.query) {
      setPermission("unknown");
      return undefined;
    }
    let status = null;
    const onChange = () => setPermission(status.state);
    window.navigator.permissions
      .query({ name: "geolocation" })
      .then((result) => {
        status = result;
        setPermission(result.state);
        result.addEventListener("change", onChange);
      })
      .catch(() => setPermission("unknown"));
    return () => status?.removeEventListener("change", onChange);
  }, []);

  // The whole point of the pre-flight: a vehicle sorts its location out while
  // parked, not through a dialog that appears over a live alarm.
  const askedRef = useRef(false);
  useEffect(() => {
    if (askedRef.current || !mobileStation || permission !== "prompt") return;
    askedRef.current = true;
    void requestLocationAccess();
  }, [mobileStation, permission, requestLocationAccess]);

  const stopFollowing = useCallback(() => {
    setTarget(null);
    setPosition(null);
    setError("");
  }, []);

  const follow = useCallback((next) => {
    if (!next || !Number.isFinite(next.lat) || !Number.isFinite(next.lon)) return;
    setError("");
    setPosition(null);
    setTarget(next);
    setFollowSession((value) => value + 1);
  }, []);

  // An alarm raised by a radio is a person, and people move. While responding
  // to one, the destination follows the radio's latest position instead of
  // staying where the alarm went off.
  const radioId = target?.radioId ? String(target.radioId) : null;
  const radioQuery = useQuery({
    queryKey: ["follow-radio", radioId],
    queryFn: () => getLocations([radioId]),
    enabled: Boolean(radioId),
    refetchInterval: 10_000,
  });
  useEffect(() => {
    const row = (radioQuery.data?.data || []).find((entry) => String(entry.Uid) === radioId);
    const lat = Number(row?.Lat);
    const lon = Number(row?.Lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || (lat === 0 && lon === 0)) return;
    setTarget((current) =>
      current && String(current.radioId) === radioId && (current.lat !== lat || current.lon !== lon)
        ? { ...current, lat, lon, liveRadio: true }
        : current,
    );
  }, [radioQuery.data, radioId]);

  // Keyed on the follow session, not the target's coordinates: a radio target
  // that moves must not restart the GPS watch on every update.
  const following = Boolean(target);
  useEffect(() => {
    if (!following) {
      if (watchRef.current != null) {
        window.navigator.geolocation?.clearWatch(watchRef.current);
        watchRef.current = null;
      }
      return undefined;
    }
    if (!window.navigator.geolocation) {
      setError("This device cannot report its location.");
      return undefined;
    }
    watchRef.current = window.navigator.geolocation.watchPosition(
      (fix) => {
        setError("");
        setPosition({
          lat: fix.coords.latitude,
          lon: fix.coords.longitude,
          accuracy_m: fix.coords.accuracy,
          heading: Number.isFinite(fix.coords.heading) ? fix.coords.heading : null,
          at: fix.timestamp,
        });
      },
      (failure) => {
        // The last known fix is kept on purpose. A vehicle driving through a
        // gap in coverage should keep its bearing and distance rather than
        // blank out at the moment they matter most.
        setError(
          failure.code === failure.PERMISSION_DENIED
            ? "Location permission is blocked, so the distance cannot be worked out."
            : "Waiting for a GPS fix…",
        );
      },
      { enableHighAccuracy: true, maximumAge: 5000, timeout: 20000 },
    );
    return () => {
      if (watchRef.current != null) {
        window.navigator.geolocation.clearWatch(watchRef.current);
        watchRef.current = null;
      }
    };
  }, [following, followSession]);

  // Screens sleep. A response that takes twenty minutes should not need
  // somebody to keep tapping the glass.
  useEffect(() => {
    if (!following || !window.navigator.wakeLock) return undefined;
    let sentinel = null;
    let released = false;
    const request = () =>
      window.navigator.wakeLock
        .request("screen")
        .then((lock) => {
          if (released) lock.release().catch(() => {});
          else sentinel = lock;
        })
        .catch(() => {});
    request();
    const onVisible = () => {
      if (window.document.visibilityState === "visible" && !sentinel) request();
    };
    window.document.addEventListener("visibilitychange", onVisible);
    return () => {
      released = true;
      window.document.removeEventListener("visibilitychange", onVisible);
      sentinel?.release().catch(() => {});
    };
  }, [following]);

  const value = useMemo(() => {
    const distance_m =
      target && position ? distanceMetres(position, target) : null;
    const bearing =
      target && position ? bearingBetween(position, target) : null;
    return {
      target,
      position,
      error,
      distance_m,
      bearing,
      following: Boolean(target),
      follow,
      stopFollowing,
      permission,
      requestLocationAccess,
      mobileStation,
      setMobileStation,
    };
  }, [
    target,
    position,
    error,
    follow,
    stopFollowing,
    permission,
    requestLocationAccess,
    mobileStation,
    setMobileStation,
  ]);

  return <FollowContext.Provider value={value}>{children}</FollowContext.Provider>;
}

export function useFollow() {
  const context = useContext(FollowContext);
  if (!context) throw new Error("useFollow requires a FollowProvider.");
  return context;
}
