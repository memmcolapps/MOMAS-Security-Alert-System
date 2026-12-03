import { useEffect, useRef } from "react";

// Calls `onEscape` when Escape is pressed, while `enabled` is true.
export function useEscapeKey(onEscape, enabled = true) {
  const handler = useRef(onEscape);
  handler.current = onEscape;

  useEffect(() => {
    if (!enabled) return undefined;
    const onKey = (event) => {
      if (event.key === "Escape") handler.current?.(event);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [enabled]);
}
