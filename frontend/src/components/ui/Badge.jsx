import { cx } from "./cx";

// A small status label: "Online", "Blocked", "3 new".
const TONES = {
  neutral: "border-white/10 bg-white/[0.04] text-neutral-300",
  red: "border-ops-red/30 bg-ops-red/10 text-ops-red-300",
  green: "border-ops-green/30 bg-ops-green/10 text-ops-green",
  amber: "border-ops-amber/30 bg-ops-amber/10 text-ops-amber-200",
  sky: "border-sky-400/30 bg-sky-400/10 text-sky-300",
};

export function Badge({ tone = "neutral", className, children, ...props }) {
  return (
    <span
      className={cx("inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-bold", TONES[tone], className)}
      {...props}
    >
      {children}
    </span>
  );
}
