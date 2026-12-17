import { useEffect } from "react";

/**
 * Keeps the screen on while `active`. Screens sleep, and a phone that sleeps
 * stops its GPS for the page: a response or a live location share would go
 * quiet. The browser drops the lock whenever the page is hidden, so it is
 * taken again when the page comes back.
 */
export function useWakeLock(active) {
  useEffect(() => {
    if (!active || !window.navigator.wakeLock) return undefined;
    let sentinel = null;
    let released = false;
    const request = () =>
      window.navigator.wakeLock
        .request("screen")
        .then((lock) => {
          if (released) {
            lock.release().catch(() => {});
            return;
          }
          sentinel = lock;
          lock.addEventListener?.("release", () => {
            if (sentinel === lock) sentinel = null;
          });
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
  }, [active]);
}
