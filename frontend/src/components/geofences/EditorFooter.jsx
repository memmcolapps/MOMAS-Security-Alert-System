import { Save } from "lucide-react";

/** What the zone will do, anything wrong with it, and Save. */
export function EditorFooter({ summary, error, breachTotal, quiet, setQuiet, expanded, saving }) {
  return (
    <footer className="border-t border-white/10 bg-black/40 p-3">
      {summary ? <p className="mb-2 text-[11px] leading-relaxed text-neutral-300">{summary}</p> : null}
      {error ? (
        <p className="mb-2 rounded border border-ops-red-400/25 bg-ops-red/[0.07] px-2 py-1.5 text-[10px] text-ops-red-200">{error}</p>
      ) : null}
      {breachTotal ? (
        <label className="mb-2 flex cursor-pointer items-start gap-2 rounded border border-ops-amber/25 bg-ops-amber/[0.06] p-2 text-[10px] text-ops-amber-200">
          <input checked={quiet} className="mt-0.5" onChange={(event) => setQuiet(event.target.checked)} type="checkbox" />
          <span>
            Don&apos;t alarm for the {breachTotal} already on the wrong side.
            <span className="mt-0.5 block text-ops-amber-100/60">They alarm normally the next time they cross.</span>
          </span>
        </label>
      ) : null}
      {!expanded.length ? <p className="mb-2 text-[10px] text-neutral-500">No one is watched yet. The zone will be saved without alarms.</p> : null}
      <button
        className="inline-flex w-full items-center justify-center gap-2 rounded-md bg-ops-red-400 px-4 py-2.5 text-xs font-bold text-black transition-opacity hover:opacity-90 active:opacity-80 disabled:opacity-40"
        disabled={saving}
        type="submit"
      >
        <Save size={14} /> {saving ? "Saving…" : "Save zone"}
      </button>
    </footer>
  );
}
