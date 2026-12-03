export function LiveMonitoring({ stats, total }) {
  // Every incident figure for the selected period, in one line.
  return (
    <>
      <div className="inline-flex items-center gap-1 rounded border border-ops-red bg-ops-red/10 px-1.5 py-0.5 text-[8px] font-bold tracking-widest text-ops-red">
        <span className="live-dot" /> LIVE MONITORING
      </div>
      <div className="mt-1 text-[9px] tracking-wide text-neutral-500">
        <span className="font-bold text-ops-red">{stats.critical}</span> CRITICAL ·{" "}
        <span className="font-bold text-ops-red">{total}</span> TOTAL ·{" "}
        <span className="font-bold text-orange-400">{stats.killed}</span> KILLED ·{" "}
        <span className="font-bold text-orange-400">{stats.abducted}</span> ABDUCTED ·{" "}
        <span className="font-bold text-neutral-300">{stats.states}</span> STATES
      </div>
    </>
  );
}
