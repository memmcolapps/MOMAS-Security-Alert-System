import { useCallback, useState } from "react";

/** The floating radio consoles over the map, in stacking order. */
export function useRadioCards() {
  const [openRadios, setOpenRadios] = useState([]);

  // Radio consoles float over the map and several can be open at once, so each
  // carries its own position. New cards cascade instead of stacking exactly on
  // top of one another, and re-opening one that is already up just raises it.
  const openRadioCard = useCallback((device) => {
    const deviceId = String(device.device_id);
    setOpenRadios((current) => {
      const existing = current.find((card) => card.deviceId === deviceId);
      if (existing) return [...current.filter((card) => card.deviceId !== deviceId), existing];
      const offset = current.length % 5;
      return [
        ...current,
        {
          deviceId,
          // A radio reporting a position that is not in the registry yet still
          // opens, rather than clicking into nothing.
          fallback: device,
          position: {
            x: Math.max(8, window.innerWidth - 348 - offset * 26),
            y: 104 + offset * 26,
          },
        },
      ];
    });
  }, []);

  const focusRadioCard = useCallback((deviceId) => {
    setOpenRadios((current) => {
      const card = current.find((entry) => entry.deviceId === deviceId);
      if (!card || current[current.length - 1]?.deviceId === deviceId) return current;
      return [...current.filter((entry) => entry.deviceId !== deviceId), card];
    });
  }, []);

  const moveRadioCard = useCallback((deviceId, position) => {
    setOpenRadios((current) =>
      current.map((card) => (card.deviceId === deviceId ? { ...card, position } : card)),
    );
  }, []);

  const closeRadioCard = useCallback((deviceId) => {
    setOpenRadios((current) => current.filter((card) => card.deviceId !== deviceId));
  }, []);

  return { openRadios, setOpenRadios, openRadioCard, focusRadioCard, moveRadioCard, closeRadioCard };
}
