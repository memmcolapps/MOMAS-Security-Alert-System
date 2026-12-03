import { Pause, Play, SkipForward, X } from "lucide-react";

/** The bar along the top while the Live tour runs. */
export function LiveTourBar({ tour }) {
  const { currentStop, tourStops, tourIndex, tourPaused, setTourPaused, skipTour, stopLiveMode } = tour;
  return (
    <section className="glass-panel absolute left-1/2 top-[calc(var(--ops-chrome)+0.75rem)] z-[1000] flex -translate-x-1/2 items-center gap-3 rounded-md border border-ops-red/40 px-3 py-2 text-[11px] text-neutral-200">
      <span className="inline-flex items-center gap-1.5 font-bold text-ops-red">
        <span className="live-dot" /> LIVE
      </span>
      <span className="max-w-[220px] truncate text-neutral-300">
        {currentStop?.label || "—"}
      </span>
      <span className="text-[10px] text-neutral-500">
        {tourStops.length ? `${(tourIndex % tourStops.length) + 1} / ${tourStops.length}` : "0 / 0"}
      </span>
      <div className="ml-2 flex items-center gap-1">
        <button onClick={() => setTourPaused((value) => !value)} className="rounded p-1 text-neutral-400 hover:text-neutral-100" title={tourPaused ? "Resume" : "Pause"}>
          {tourPaused ? <Play size={13} /> : <Pause size={13} />}
        </button>
        <button onClick={skipTour} className="rounded p-1 text-neutral-400 hover:text-neutral-100" title="Skip">
          <SkipForward size={13} />
        </button>
        <button onClick={stopLiveMode} className="rounded p-1 text-neutral-400 hover:text-ops-red" title="Exit live mode">
          <X size={13} />
        </button>
      </div>
    </section>
  );
}
