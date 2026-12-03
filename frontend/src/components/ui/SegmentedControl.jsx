import { cx } from "./cx";

// A row of mutually exclusive choices in one pill, like iOS's segmented
// control. `options` is [{ value, label, count? }].
export function SegmentedControl({ options, value, onChange, label, className }) {
  return (
    <div
      role="tablist"
      aria-label={label}
      className={cx("inline-flex rounded-lg border border-white/10 bg-white/[0.03] p-0.5", className)}
    >
      {options.map((option) => {
        const selected = option.value === value;
        return (
          <button
            key={option.value}
            type="button"
            role="tab"
            aria-selected={selected}
            onClick={() => onChange(option.value)}
            className={cx(
              "rounded-md px-3 py-1 text-[11px] font-bold transition duration-150",
              selected ? "bg-white/[0.12] text-neutral-100 shadow-sm" : "text-neutral-500 hover:text-neutral-200",
            )}
          >
            {option.label}
            {option.count !== undefined ? <span className="ml-1 tabular-nums text-neutral-500">{option.count}</span> : null}
          </button>
        );
      })}
    </div>
  );
}
