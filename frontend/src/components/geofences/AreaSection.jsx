import L from "leaflet";
import { ArrowLeft, Minus, MousePointerClick, Plus, Spline, Undo2 } from "lucide-react";
import { formatDistance } from "../../lib/geo";
import { Button } from "../ui";
import { MARGINS, MAX_RADIUS_M, SIZES } from "./WherePicker";

/** The zone's area once it is on the map: draw it, size the circle, or grow a border. */
export function AreaSection({ zone, updateZone, drawing, setDrawing, drawMode, setDrawMode, area, stepMargin, changePlace, setFitToken }) {
  return (
    <section>
      <div className="mb-2 flex items-center justify-between">
        <h2 className="text-[10px] font-bold uppercase tracking-wide text-neutral-500">Area</h2>
        <button
          className="inline-flex items-center gap-1 rounded px-1.5 py-1 text-[10px] font-bold text-neutral-400 hover:bg-white/5 hover:text-neutral-100"
          onClick={changePlace}
          type="button"
        >
          <ArrowLeft size={11} /> Change place
        </button>
      </div>

      {drawing ? (
        <>
          <div className="grid grid-cols-2 gap-1 rounded-md bg-black/30 p-0.5">
            {[["tap", MousePointerClick, "Tap corners"], ["trace", Spline, "Trace with finger"]].map(([mode, Icon, label]) => (
              <button
                className={`inline-flex items-center justify-center gap-1.5 rounded px-2 py-1.5 text-[10px] font-bold transition-colors ${drawMode === mode ? "bg-white/[0.12] text-neutral-100 shadow-sm" : "text-neutral-500 hover:text-neutral-300"}`}
                key={mode}
                onClick={() => {
                  setDrawMode(mode);
                  updateZone({ points: [] });
                }}
                type="button"
              >
                <Icon size={12} /> {label}
              </button>
            ))}
          </div>
          <p className="mt-2 rounded-md border border-white/10 bg-white/[0.02] px-2.5 py-2 text-[10px] leading-relaxed text-neutral-400">
            {drawMode === "trace"
              ? "Press on the map and draw all the way round the area, then let go. Zoom with the + and − buttons."
              : `Tap the map at each corner (${zone.points.length} so far). Tap the first corner, or press Done, to close it.`}
          </p>
          {drawMode === "tap" && zone.points.length ? (
            <div className="mt-2 flex gap-2">
              <Button
                variant="outline"
                size="xs"
                className="flex-1"
                onClick={() => updateZone({ points: zone.points.slice(0, -1) })}
              >
                <Undo2 size={12} /> Undo last corner
              </Button>
              {zone.points.length >= 3 ? (
                <button
                  className="flex-1 rounded-md bg-ops-red-400 px-3 py-2 text-[10px] font-bold text-black hover:opacity-90"
                  onClick={() => setDrawing(false)}
                  type="button"
                >
                  Done
                </button>
              ) : null}
            </div>
          ) : null}
        </>
      ) : zone.shape_type === "circle" ? (
        <>
          <p className="mb-1.5 text-[11px] font-bold text-neutral-200">How big?</p>
          <div className="flex flex-wrap gap-1">
            {SIZES.map((size) => (
              <button
                className={`rounded-full border px-2.5 py-1.5 text-[10px] font-bold transition-colors ${Number(zone.radius_m) === size.radius ? "border-ops-red-400 bg-ops-red-400 text-black" : "border-white/10 text-neutral-300 hover:border-white/25 hover:text-neutral-100"}`}
                key={size.label}
                onClick={() => {
                  updateZone({ radius_m: size.radius });
                  setFitToken({ bounds: L.latLng(zone.center_lat, zone.center_lon).toBounds(size.radius * 2.8), key: Date.now() });
                }}
                type="button"
              >
                {size.label} <span className="font-normal opacity-70">{formatDistance(size.radius)}</span>
              </button>
            ))}
          </div>
          {/* Same as an alarm step: type the metres, and the words say what they are measured from. */}
          <div className="mt-2 flex items-center gap-1.5 text-[10px] text-neutral-400">
            <span>Radius</span>
            <input
              aria-label="Radius in metres"
              className="field-input w-24 py-1 text-[10px]"
              max={MAX_RADIUS_M}
              min="1"
              onChange={(event) => updateZone({ radius_m: event.target.value === "" ? "" : Math.min(MAX_RADIUS_M, Math.max(0, Number(event.target.value))) })}
              type="number"
              value={zone.radius_m === "" ? "" : Math.round(Number(zone.radius_m))}
            />
            <span>m from the centre</span>
          </div>
          <p className="mt-1.5 text-[10px] text-neutral-500">Or drag the red dot on the map. Drag the white dot to move it.</p>
        </>
      ) : (
        <>
          {area?.border ? (
            <div className="flex items-center gap-2 rounded-md border border-white/10 bg-white/[0.02] px-2.5 py-2">
              <span className="min-w-0 flex-1 text-[11px] text-neutral-300">
                Border of <span className="font-bold text-neutral-100">{area.label}</span>
                {area.margin ? <span className="text-neutral-500"> + {formatDistance(area.margin)}</span> : null}
              </span>
              <Button
                variant="outline"
                size="sm"
                square
                aria-label="Smaller"
                disabled={!area.margin}
                onClick={() => stepMargin(-1)}
                title="Smaller"
              >
                <Minus size={12} />
              </Button>
              <Button
                variant="outline"
                size="sm"
                square
                aria-label="Bigger"
                disabled={area.margin === MARGINS[MARGINS.length - 1]}
                onClick={() => stepMargin(1)}
                title="Bigger"
              >
                <Plus size={12} />
              </Button>
            </div>
          ) : null}
          <p className="mt-2 text-[10px] leading-relaxed text-neutral-500">
            Drag a corner to move it. Drag an edge dot to add a corner. Double-click a corner to remove it.
          </p>
        </>
      )}
    </section>
  );
}
