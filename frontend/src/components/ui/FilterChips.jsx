import { cx } from "./cx";

// Round filter buttons; one is active at a time. `options` is [{ key, label }].
export function FilterChips({ options, value, onChange }) {
  return (
    <div className="flex flex-wrap gap-2">
      {options.map((option) => (
        <button
          key={option.key}
          type="button"
          aria-pressed={value === option.key}
          onClick={() => onChange(option.key)}
          className={cx(
            "rounded-full border px-3 py-1 text-[11px] font-bold transition",
            value === option.key
              ? "border-ops-red/50 bg-ops-red/15 text-ops-red"
              : "border-white/10 bg-white/[0.03] text-neutral-400 hover:text-neutral-200",
          )}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}
