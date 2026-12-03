import { useCallback, useState } from "react";

// Panel open/closed is a preference, not session state: it belongs to the
// operator and their screen, so it survives leaving the map and coming back.
export function usePersistentFlag(key, fallback) {
  const [value, setValue] = useState(() => {
    try {
      const stored = window.localStorage.getItem(key);
      return stored === null ? fallback : stored === "true";
    } catch {
      return fallback;
    }
  });
  const update = useCallback(
    (next) => {
      setValue((current) => {
        const resolved = typeof next === "function" ? next(current) : next;
        try {
          window.localStorage.setItem(key, resolved ? "true" : "false");
        } catch {
          // A browser refusing storage still honours the change this session.
        }
        return resolved;
      });
    },
    [key],
  );
  return [value, update];
}

// Same idea for a choice between a few values, such as the basemap.
export function usePersistentChoice(key, fallback, allowed) {
  const [value, setValue] = useState(() => {
    try {
      const stored = window.localStorage.getItem(key);
      return stored && allowed.includes(stored) ? stored : fallback;
    } catch {
      return fallback;
    }
  });
  const update = useCallback(
    (next) => {
      setValue(next);
      try {
        window.localStorage.setItem(key, next);
      } catch {
        // A browser refusing storage still honours the change this session.
      }
    },
    [key],
  );
  return [value, update];
}
