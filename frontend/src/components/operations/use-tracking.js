import { useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getRadioTracks } from "../../lib/api";
import { DEFAULT_TILE_SIZE, TILE_SIZES, nextColour, placeSosRadio } from "../../lib/track-grid";
import { usePersistentChoice } from "../../lib/use-persistent";
import { NO_TRAILS, TRAIL_MINUTES, trackedFromSearch } from "./operations-model";

/**
 * The radios being tracked: which ones, their trails, the tile grid's size and
 * view, and the actions on them. `setLiveMode` and `setReplay` are passed in
 * because tracking a radio ends the Live tour and any replay.
 */
export function useTracking({ hasRadio, initialTrack, setLiveMode, setReplay, radioStatuses }) {
  // Tracked radios. One is followed on the main map, as before; a second
  // splits the screen into a tile per radio (TrackGrid). Dragging a map
  // pauses its camera, not the tracking.
  const [tracked, setTracked] = useState(() => trackedFromSearch(initialTrack));
  const [trackedMotion, setTrackedMotion] = useState(null);
  const trackedRadioId = tracked.length === 1 ? tracked[0].deviceId : null;
  const trackedKey = tracked.map((item) => item.deviceId).sort().join(",");
  // Every tracked radio's trail in one request, however many there are.
  const trailsQuery = useQuery({
    queryKey: ["radio-tracks", trackedKey],
    queryFn: () => getRadioTracks(trackedKey.split(","), TRAIL_MINUTES),
    enabled: Boolean(trackedKey) && hasRadio,
    refetchInterval: 10_000,
    // Adding a radio must not blank every other tile's trail while it loads.
    placeholderData: (previous) => previous,
  });
  const trails = trailsQuery.data?.tracks || NO_TRAILS;
  const [trackView, setTrackView] = useState("split");
  const [tileSize, setTileSize] = usePersistentChoice(
    "momas_ops_tile_size",
    DEFAULT_TILE_SIZE,
    Object.keys(TILE_SIZES),
  );
  const [gridCapacity, setGridCapacity] = useState(Infinity);
  const [trackNotice, setTrackNotice] = useState(null);
  const gridCapacityRef = useRef(Infinity);
  gridCapacityRef.current = trackView === "split" ? gridCapacity : Infinity;
  useEffect(() => {
    if (!trackNotice) return undefined;
    const timer = window.setTimeout(() => setTrackNotice(null), 12_000);
    return () => window.clearTimeout(timer);
  }, [trackNotice]);
  // The Live tour moves the camera every few seconds and tracking pans it
  // back, so starting one ends the other. Tracking another radio adds it.
  const trackRadio = useCallback((deviceId) => {
    if (!deviceId) return;
    const id = String(deviceId);
    setLiveMode(false);
    setReplay(null);
    setTracked((current) => {
      if (current.some((item) => item.deviceId === id)) return current;
      if (current.length >= 2 && current.length >= gridCapacityRef.current) {
        setTrackNotice("The screen is full. Close a tile or pick a smaller tile size.");
        return current;
      }
      const colour = nextColour(current.map((item) => item.colour));
      return [...current, { deviceId: id, colour, paused: false, recentreKey: 0 }];
    });
  }, [setLiveMode, setReplay]);
  const stopTracking = useCallback(() => {
    setTracked([]);
    setTrackedMotion(null);
  }, []);
  const stopTrackingOne = useCallback((deviceId) => {
    setTracked((current) => current.filter((item) => item.deviceId !== deviceId));
  }, []);
  // With no id, the one radio followed on the main map.
  const pauseTracking = useCallback(
    (deviceId) =>
      setTracked((current) =>
        current.map((item) =>
          (deviceId ? item.deviceId === deviceId : current.length === 1) && !item.paused ? { ...item, paused: true } : item,
        ),
      ),
    [],
  );
  const resumeTracking = useCallback(
    (deviceId) =>
      setTracked((current) =>
        current.map((item) =>
          deviceId ? (item.deviceId === deviceId ? { ...item, paused: false, recentreKey: item.recentreKey + 1 } : item) : { ...item, paused: false },
        ),
      ),
    [],
  );
  const reorderTracked = useCallback((fromId, toId) => {
    setTracked((current) => {
      const from = current.findIndex((item) => item.deviceId === fromId);
      const to = current.findIndex((item) => item.deviceId === toId);
      if (from < 0 || to < 0) return current;
      const next = [...current];
      [next[from], next[to]] = [next[to], next[from]];
      return next;
    });
  }, []);
  // An SOS while several radios are tracked always gets a tile. Already on
  // screen: nothing moves. Room left: it is added. Screen full: it takes the
  // place of the radio that matters least - offline, then no fix, then still,
  // then moving; never another SOS - which stays tracked under "not shown".
  const radioStatusesRef = useRef({});
  radioStatusesRef.current = radioStatuses;
  const sosRadioIdsRef = useRef(new Set());
  // Kept current by the page, which owns the registry.
  const deviceRegistryRef = useRef(new Map());
  // Takes every radio whose SOS arrived together, so a burst of alarms is
  // placed in one pass and reported in one message.
  const showSosRadios = useCallback((deviceIds) => {
    const ids = [...new Set(deviceIds.map(String))];
    if (!ids.length) return;
    setTracked((current) => {
      const room = gridCapacityRef.current;
      const rules = {
        isSos: (uid) => sosRadioIdsRef.current.has(uid),
        statusOf: (uid) => radioStatusesRef.current[uid]?.status,
      };
      let next = current;
      const displaced = [];
      for (const id of ids) {
        const placed = placeSosRadio(next, id, room, rules);
        next = placed.tracked;
        if (placed.displaced) displaced.push(placed.displaced);
      }
      const name = (uid) => deviceRegistryRef.current.get(uid)?.name || uid;
      const visible = new Set(next.slice(0, Math.min(next.length, room)).map((item) => item.deviceId));
      const onScreen = ids.filter((id) => visible.has(id)).length;
      const waiting = ids.length - onScreen;
      // Radios pushed off screen may be pushed again by a later SOS in the
      // same burst; only the ones still off screen are worth naming.
      const moved = displaced.filter((uid) => !visible.has(uid));
      if (ids.length === 1 && moved.length === 1) {
        setTrackNotice(`SOS: ${name(ids[0])} took ${name(moved[0])}'s tile. ${name(moved[0])} is still tracked under "not shown".`);
      } else if (ids.length > 1 && (moved.length || waiting)) {
        setTrackNotice(
          `SOS on ${ids.length} radios: ${onScreen} on screen${waiting ? `, ${waiting} waiting under "not shown"` : ""}.${
            moved.length ? ` ${moved.length} radio${moved.length === 1 ? "" : "s"} they replaced ${moved.length === 1 ? "is" : "are"} still tracked.` : ""
          }`,
        );
      }
      return next;
    });
  }, []);
  const bringTrackedForward = useCallback((deviceId) => {
    setTracked((current) => {
      const item = current.find((entry) => entry.deviceId === deviceId);
      return item ? [item, ...current.filter((entry) => entry !== item)] : current;
    });
  }, []);
  // The map only reports when something it shows has changed.
  const reportTrackedMotion = useCallback((next) => setTrackedMotion(next), []);
  const trackedIds = useMemo(() => new Set(tracked.map((item) => item.deviceId)), [tracked]);
  const gridActive = tracked.length >= 2;
  const gridActiveRef = useRef(gridActive);
  gridActiveRef.current = gridActive;

  return {
    tracked,
    setTracked,
    trackedMotion,
    setTrackedMotion,
    trackedRadioId,
    trails,
    trackView,
    setTrackView,
    tileSize,
    setTileSize,
    setGridCapacity,
    trackNotice,
    trackRadio,
    stopTracking,
    stopTrackingOne,
    pauseTracking,
    resumeTracking,
    reorderTracked,
    showSosRadios,
    bringTrackedForward,
    reportTrackedMotion,
    trackedIds,
    gridActive,
    gridActiveRef,
    sosRadioIdsRef,
    deviceRegistryRef,
  };
}
