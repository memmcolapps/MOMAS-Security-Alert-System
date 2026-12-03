// Small pieces the alarm list and drawer share.
import { geofenceTitle, isGeofenceAlarm, LEVEL_STYLES, levelOf } from "../../lib/alarm-levels";
import { alarmKind } from "./alarm-model";

/** What raised the alarm — the operator's real question, in place of a vendor name. */
export function KindTag({ alert, size = 12 }) {
  const kind = alarmKind(alert);
  const Icon = kind.icon;
  if (isGeofenceAlarm(alert)) {
    const level = LEVEL_STYLES[levelOf(alert)];
    return (
      <span className={`flex items-center gap-1.5 text-[10px] font-bold ${level.text}`} title={`${level.label} alarm`}>
        <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: level.dot }} />
        <Icon size={size} /> {geofenceTitle(alert)}
      </span>
    );
  }
  return (
    <span className={`flex items-center gap-1.5 text-[10px] font-bold ${kind.className}`}>
      <Icon size={size} /> {kind.label}
    </span>
  );
}

export function Detail({ label, value }) {
  return (
    <div className="rounded-md border border-white/10 bg-white/[0.025] px-3 py-2">
      <div className="text-[8px] font-bold uppercase tracking-wide text-neutral-700">{label}</div>
      <div className="mt-1 truncate text-[10px] text-neutral-300">{value || "—"}</div>
    </div>
  );
}

// Outcomes operators record again and again, one click each. They fill the
// note rather than replace it: it stays editable, and several can be combined.
export function QuickNotes({ options, value, onChange }) {
  const parts = value.split(/\s*;\s*/).map((part) => part.trim()).filter(Boolean);
  const toggle = (option) =>
    onChange((parts.includes(option) ? parts.filter((part) => part !== option) : [...parts, option]).join("; "));
  return (
    <div className="mt-2 flex flex-wrap gap-1">
      {options.map((option) => (
        <button
          key={option}
          type="button"
          onClick={() => toggle(option)}
          className={`rounded border px-2 py-0.5 text-[10px] ${
            parts.includes(option)
              ? "border-ops-green/60 bg-ops-green/15 text-ops-green"
              : "border-white/10 text-neutral-400 hover:text-neutral-200"
          }`}
        >
          {option}
        </button>
      ))}
    </div>
  );
}
