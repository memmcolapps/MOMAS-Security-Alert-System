import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import {
  createShare,
  deletePlace as deletePlaceRequest,
  dismissShare as dismissShareRequest,
  getTeammates,
  listPlaces,
  listShares,
  savePlace as savePlaceRequest,
  sendSharePosition,
  stopShare,
  subscribeTeam,
} from "./api";
import { distanceMetres } from "./geo";
import { useWakeLock } from "./wake-lock";

// Places marked on the map, and places or locations shared with teammates.
// Lives above the pages so a live location keeps going while the person moves
// between the map, alarms and the radio console, and so a teammate's share is
// announced wherever they are.

const TeamContext = createContext(null);

export const SHARES_KEY = ["team-shares"];
export const PLACES_KEY = ["places"];
const EMPTY = [];

// Which live share this browser is sending. The share is on the server, so
// another browser signed in as the same person can see it and stop it, but
// only the one that started it reads its GPS: two phones must not fight over
// one dot.
const LIVE_SHARE_KEY = "momas_live_share_id";

// A phone reports a fix whenever it moves. One goes to the server at most
// every 5 s, and only once it has moved a few metres, plus one every 30 s
// standing still so teammates can tell "not moving" from "gone".
const SEND_EVERY_MS = 5_000;
const KEEPALIVE_MS = 30_000;
const MIN_MOVE_M = 5;

/** A teammate's live dot older than this is shown as "last seen", not live. */
export const LIVE_STALE_MS = 2 * 60_000;

function readLocalShareId() {
  try {
    return window.localStorage.getItem(LIVE_SHARE_KEY);
  } catch {
    return null;
  }
}

function writeLocalShareId(id) {
  try {
    if (id) window.localStorage.setItem(LIVE_SHARE_KEY, String(id));
    else window.localStorage.removeItem(LIVE_SHARE_KEY);
  } catch {
    // Storage refused: this tab still knows, for as long as it is open.
  }
}

const sameId = (a, b) => String(a) === String(b);

function withShare(current, share) {
  const list = current?.shares || [];
  // A new live share of mine replaces the old one, as on the server.
  const others = list.filter(
    (item) => !sameId(item.id, share.id) && !(share.mine && share.kind === "live" && item.mine && item.kind === "live"),
  );
  return { ...current, shares: [share, ...others] };
}

function withoutShare(current, id) {
  return current ? { ...current, shares: (current.shares || []).filter((item) => !sameId(item.id, id)) } : current;
}

function friendlyGpsError(error) {
  if (!error) return "Couldn't get your location.";
  if (error.code === 1) return "Location is blocked for this site. Allow it in your browser settings, then try again.";
  if (error.code === 3) return "Couldn't get a GPS fix in time. Try near a window or outside.";
  return "Couldn't get your location. Check that location is on for this phone.";
}

/** One GPS fix, as { lat, lon, accuracy_m, heading }. */
export function locateOnce() {
  return new Promise((resolve, reject) => {
    if (!window.navigator.geolocation) {
      reject(new Error("This browser can't report its location."));
      return;
    }
    window.navigator.geolocation.getCurrentPosition(
      (fix) =>
        resolve({
          lat: fix.coords.latitude,
          lon: fix.coords.longitude,
          accuracy_m: fix.coords.accuracy,
          heading: Number.isFinite(fix.coords.heading) ? fix.coords.heading : null,
        }),
      (error) => reject(new Error(friendlyGpsError(error))),
      { enableHighAccuracy: true, timeout: 20_000, maximumAge: 10_000 },
    );
  });
}

export function TeamProvider({ enabled, children }) {
  const queryClient = useQueryClient();
  const sharesQuery = useQuery({ queryKey: SHARES_KEY, queryFn: listShares, enabled, refetchInterval: 60_000, staleTime: 10_000 });
  const placesQuery = useQuery({ queryKey: PLACES_KEY, queryFn: listPlaces, enabled, refetchInterval: 120_000, staleTime: 30_000 });
  const allShares = (enabled && sharesQuery.data?.shares) || EMPTY;
  const places = (enabled && placesQuery.data?.places) || EMPTY;
  const [notices, setNotices] = useState([]);

  // Ages ("12 s ago") and end times move on their own.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!enabled) return undefined;
    const timer = window.setInterval(() => setNow(Date.now()), 10_000);
    return () => window.clearInterval(timer);
  }, [enabled]);

  const shares = useMemo(
    () => allShares.filter((share) => share.kind !== "live" || new Date(share.expires_at).getTime() > now),
    [allShares, now],
  );

  const notify = useCallback((notice) => {
    setNotices((current) => [notice, ...current.filter((item) => item.key !== notice.key)].slice(0, 3));
  }, []);
  const dismissNotice = useCallback((key) => {
    setNotices((current) => current.filter((item) => item.key !== key));
  }, []);

  // Teammates' shares arrive on the alerts feed the console already holds.
  useEffect(() => {
    if (!enabled) return undefined;
    return subscribeTeam({
      // Anything missed while the feed was down comes back in one fetch.
      onOpen: () => queryClient.invalidateQueries({ queryKey: SHARES_KEY }),
      onEvent: (name, event) => {
        let data;
        try {
          data = JSON.parse(event.data);
        } catch {
          return;
        }
        if (name === "share_new") {
          queryClient.setQueryData(SHARES_KEY, (current) => withShare(current, data));
          if (!data.mine) notify({ key: `share:${data.id}`, kind: "share", share: data });
        } else if (name === "share_moved") {
          queryClient.setQueryData(SHARES_KEY, (current) =>
            current
              ? { ...current, shares: (current.shares || []).map((share) => (sameId(share.id, data.id) ? { ...share, ...data } : share)) }
              : current,
          );
        } else if (name === "share_ended") {
          queryClient.setQueryData(SHARES_KEY, (current) => withoutShare(current, data.id));
          setNotices((current) => current.filter((item) => item.key !== `share:${data.id}`));
        }
      },
    });
  }, [enabled, queryClient, notify]);

  // ── My live location ─────────────────────────────────────────────────────
  const myLive = useMemo(() => shares.find((share) => share.mine && share.kind === "live") || null, [shares]);
  const [localShareId, setLocalShareId] = useState(readLocalShareId);
  const sendingHere = Boolean(enabled && myLive && sameId(myLive.id, localShareId));
  const [fix, setFix] = useState(null);
  const [gpsError, setGpsError] = useState("");
  const [sendError, setSendError] = useState("");
  const lastSentRef = useRef({ at: 0, lat: null, lon: null });
  const fixRef = useRef(null);
  const myLiveIdRef = useRef(null);
  myLiveIdRef.current = sendingHere ? myLive.id : null;

  const forgetLocalShare = useCallback(() => {
    writeLocalShareId(null);
    setLocalShareId(null);
    setFix(null);
    setGpsError("");
    setSendError("");
  }, []);

  // The share this browser was sending has ended (stopped elsewhere, or its
  // time ran out): say so once, and stop reading the GPS.
  // A share that ended while this page was closed is forgotten quietly.
  const wasSendingRef = useRef(false);
  useEffect(() => {
    if (localShareId && sharesQuery.isSuccess && !sendingHere) {
      if (wasSendingRef.current) notify({ key: "live-ended", kind: "info", text: "Your live location sharing has ended." });
      forgetLocalShare();
    }
    wasSendingRef.current = sendingHere;
  }, [sendingHere, localShareId, sharesQuery.isSuccess, forgetLocalShare, notify]);

  const sendFix = useCallback(
    (position, force = false) => {
      const id = myLiveIdRef.current;
      if (!id || !position) return;
      const last = lastSentRef.current;
      const since = Date.now() - last.at;
      const moved = last.lat == null ? Infinity : distanceMetres(last, position);
      if (!force && !(since >= KEEPALIVE_MS || (since >= SEND_EVERY_MS && moved >= MIN_MOVE_M))) return;
      if (force && since < SEND_EVERY_MS) return;
      lastSentRef.current = { at: Date.now(), lat: position.lat, lon: position.lon };
      sendSharePosition(id, position)
        .then(() => setSendError(""))
        .catch((error) => {
          if (error.status === 410) {
            queryClient.setQueryData(SHARES_KEY, (current) => withoutShare(current, id));
            return;
          }
          // Offline or locked: the next fix tries again.
          lastSentRef.current = { ...lastSentRef.current, at: 0 };
          setSendError(error.status === 423 ? "Unlock EPAIL to keep sharing." : error.message);
        });
    },
    [queryClient],
  );

  useEffect(() => {
    if (!sendingHere || !window.navigator.geolocation) return undefined;
    const watch = window.navigator.geolocation.watchPosition(
      (position) => {
        const next = {
          lat: position.coords.latitude,
          lon: position.coords.longitude,
          accuracy_m: position.coords.accuracy,
          heading: Number.isFinite(position.coords.heading) ? position.coords.heading : null,
        };
        fixRef.current = next;
        setFix(next);
        setGpsError("");
        sendFix(next);
      },
      (error) => setGpsError(friendlyGpsError(error)),
      { enableHighAccuracy: true, maximumAge: 5_000, timeout: 30_000 },
    );
    // Standing still, a phone may report nothing for minutes.
    const keepalive = window.setInterval(() => sendFix(fixRef.current, true), KEEPALIVE_MS);
    // Back on screen after the phone slept: send at once rather than wait.
    const onVisible = () => {
      if (window.document.visibilityState === "visible") sendFix(fixRef.current, true);
    };
    window.document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.navigator.geolocation.clearWatch(watch);
      window.clearInterval(keepalive);
      window.document.removeEventListener("visibilitychange", onVisible);
    };
  }, [sendingHere, sendFix]);

  // A page that sleeps stops its GPS, so the screen stays on while sharing.
  useWakeLock(sendingHere);

  const startLiveShare = useCallback(
    async ({ audience, recipient_ids = [], duration_min, note }) => {
      const position = await locateOnce();
      const { share } = await createShare({ kind: "live", audience, recipient_ids, duration_min, note, ...position });
      writeLocalShareId(share.id);
      setLocalShareId(String(share.id));
      fixRef.current = position;
      setFix(position);
      lastSentRef.current = { at: Date.now(), lat: position.lat, lon: position.lon };
      queryClient.setQueryData(SHARES_KEY, (current) => withShare(current || { shares: [] }, share));
      return share;
    },
    [queryClient],
  );

  const stopLiveShare = useCallback(async () => {
    if (!myLive) return;
    const previous = queryClient.getQueryData(SHARES_KEY);
    queryClient.setQueryData(SHARES_KEY, (current) => withoutShare(current, myLive.id));
    wasSendingRef.current = false;
    forgetLocalShare();
    try {
      await stopShare(myLive.id);
    } catch (error) {
      queryClient.setQueryData(SHARES_KEY, previous);
      throw error;
    }
  }, [myLive, queryClient, forgetLocalShare]);

  const sendSpot = useCallback((spot) => createShare({ ...spot, kind: "spot" }).then((result) => result.share), []);

  const dismissShare = useCallback(
    async (id) => {
      const previous = queryClient.getQueryData(SHARES_KEY);
      queryClient.setQueryData(SHARES_KEY, (current) => withoutShare(current, id));
      dismissNotice(`share:${id}`);
      try {
        await dismissShareRequest(id);
      } catch (error) {
        queryClient.setQueryData(SHARES_KEY, previous);
        throw error;
      }
    },
    [queryClient, dismissNotice],
  );

  const savePlace = useCallback(
    async (place) => {
      const result = await savePlaceRequest(place);
      queryClient.setQueryData(PLACES_KEY, (current) => ({
        ...current,
        places: [result.place, ...((current?.places || []).filter((item) => !sameId(item.id, result.place.id)))],
      }));
      return result.place;
    },
    [queryClient],
  );

  const removePlace = useCallback(
    async (id) => {
      const previous = queryClient.getQueryData(PLACES_KEY);
      queryClient.setQueryData(PLACES_KEY, (current) =>
        current ? { ...current, places: (current.places || []).filter((item) => !sameId(item.id, id)) } : current,
      );
      try {
        await deletePlaceRequest(id);
      } catch (error) {
        queryClient.setQueryData(PLACES_KEY, previous);
        throw error;
      }
    },
    [queryClient],
  );

  const value = useMemo(
    () => ({
      enabled,
      now,
      shares,
      places,
      placesReady: placesQuery.isSuccess,
      sharesReady: sharesQuery.isSuccess,
      myLive,
      sendingHere,
      fix: sendingHere ? fix : null,
      gpsError: sendingHere ? gpsError : "",
      sendError: sendingHere ? sendError : "",
      notices,
      dismissNotice,
      startLiveShare,
      stopLiveShare,
      sendSpot,
      dismissShare,
      savePlace,
      removePlace,
    }),
    [
      enabled,
      now,
      shares,
      places,
      placesQuery.isSuccess,
      sharesQuery.isSuccess,
      myLive,
      sendingHere,
      fix,
      gpsError,
      sendError,
      notices,
      dismissNotice,
      startLiveShare,
      stopLiveShare,
      sendSpot,
      dismissShare,
      savePlace,
      removePlace,
    ],
  );

  return <TeamContext.Provider value={value}>{children}</TeamContext.Provider>;
}

export function useTeam() {
  const context = useContext(TeamContext);
  if (!context) throw new Error("useTeam requires a TeamProvider.");
  return context;
}

/** Everyone the signed-in person can share with. Fetched when first needed, kept for 5 minutes. */
export function useTeammates({ enabled = true } = {}) {
  return useQuery({ queryKey: ["teammates"], queryFn: getTeammates, enabled, staleTime: 5 * 60_000 });
}
