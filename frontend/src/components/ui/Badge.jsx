import { cx } from "./cx";

// A small status label: "Online", "Expired", "3 SOS". Pick the tone for what
// it means and the size for where it sits; the shape is the same everywhere.
const TONES = {
  neutral: "border-white/10 bg-white/[0.04] text-neutral-300",
  // Off, idle, inactive, disabled.
  muted: "border-white/10 bg-white/5 text-neutral-400",
  red: "border-ops-red/30 bg-ops-red/10 text-ops-red-300",
  green: "border-ops-green/30 bg-ops-green/10 text-ops-green",
  amber: "border-ops-amber/30 bg-ops-amber/10 text-ops-amber-200",
  sky: "border-sky-400/30 bg-sky-400/10 text-sky-300",
  // No-go zones, which are drawn rose on the map.
  rose: "border-rose-400/30 bg-rose-400/10 text-rose-300",
};

const SIZES = {
  sm: "px-2 py-0.5 text-[10px]",
  // Inside table cells and dense rows.
  xs: "px-2 py-0.5 text-[9px]",
};

export function Badge({ tone = "neutral", size = "sm", className, children, ...props }) {
  return (
    <span
      className={cx("inline-flex shrink-0 items-center gap-1 rounded-full border font-bold", SIZES[size], TONES[tone], className)}
      {...props}
    >
      {children}
    </span>
  );
}
