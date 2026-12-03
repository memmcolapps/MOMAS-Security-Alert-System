import { FloatingRadioCard } from "../RadioConsole";

/** One floating console per open radio; the last one touched is on top. */
export function RadioCards({
  openRadios,
  deviceRegistry,
  latestDeviceLocations,
  trackedIds,
  focusRadioCard,
  moveRadioCard,
  closeRadioCard,
  setFocusTarget,
  trackRadio,
  stopTrackingOne,
  startReplay,
}) {
  return openRadios.map((card, index) => {
    const device = deviceRegistry.get(card.deviceId) || card.fallback;
    if (!device) return null;
    return (
      <FloatingRadioCard
        key={card.deviceId}
        device={device}
        location={latestDeviceLocations.get(card.deviceId)}
        position={card.position}
        // Array order is stacking order, so the last card touched is the
        // one on top.
        zIndex={1200 + index}
        onFocus={() => focusRadioCard(card.deviceId)}
        onMove={(position) => moveRadioCard(card.deviceId, position)}
        onClose={() => closeRadioCard(card.deviceId)}
        onShowOnMap={(coords) =>
          setFocusTarget({ ...coords, zoom: 15, key: `card-${card.deviceId}-${Date.now()}` })
        }
        tracking={trackedIds.has(card.deviceId)}
        onTrack={() => (trackedIds.has(card.deviceId) ? stopTrackingOne(card.deviceId) : trackRadio(card.deviceId))}
        onReplay={() => startReplay(card.deviceId)}
      />
    );
  });
}
