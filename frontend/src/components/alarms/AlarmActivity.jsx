import { Clock3 } from "lucide-react";
import { formatDateTime } from "../../lib/format";
import { EVENT_LABELS } from "./alarm-model";

/**
 * The alarm's history. Operators get the consequence; administrators also get
 * the raw upstream detail, because someone has to diagnose the integration.
 */
export function AlarmActivity({ events, busy, isPlatformAdmin }) {
  return (
    <section className="mt-6">
      <h3 className="mb-3 flex items-center gap-2 text-[11px] font-bold text-neutral-300"><Clock3 size={13} /> Activity</h3>
      {busy ? (
        <p className="text-[10px] text-neutral-600">Loading activity…</p>
      ) : (
        <div className="space-y-0">
          {(events || []).map((event, index, events) => (
            <div className="relative flex gap-3 pb-4" key={event.id}>
              {index < events.length - 1 ? <span className="absolute left-[5px] top-3 h-full w-px bg-white/10" /> : null}
              <span className={`relative mt-1 h-[11px] w-[11px] shrink-0 rounded-full border ${event.event_type === "sync_failed" ? "border-ops-amber bg-ops-amber/30" : "border-ops-green-400/50 bg-ops-green/20"}`} />
              <div>
                <p className="text-[10px] font-bold text-neutral-300">{EVENT_LABELS[event.event_type] || event.event_type}</p>
                <p className="mt-0.5 text-[9px] text-neutral-600">{formatDateTime(event.created_at)}{event.actor_name || event.actor_email ? ` · ${event.actor_name || event.actor_email}` : ""}</p>
                {event.note ? <p className="mt-1 text-[10px] text-neutral-500">{event.note}</p> : null}
                {event.event_type === "sync_failed" && event.metadata?.error ? (
                  <p className="mt-1 text-[10px] text-ops-amber-300/70">{event.metadata.error}</p>
                ) : null}
                {isPlatformAdmin && event.metadata?.detail ? (
                  <p className="mt-1 break-all font-mono text-[9px] text-neutral-600">{event.metadata.detail}</p>
                ) : null}
                {event.event_type === "reopened" && event.metadata?.discarded_resolution_note ? (
                  <p className="mt-1 text-[10px] text-neutral-600">
                    Previous outcome: {event.metadata.discarded_resolution_note}
                  </p>
                ) : null}
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
