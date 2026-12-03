import { cx } from "./cx";

// A small status label: "Online", "Blocked", "3 new".
const TONES = {
  neutral: "border-white/10 bg-white/[0.04] text-neutral-300",
  red: "border-red-500/30 bg-red-500/10 text-red-300",
  green: "border-ops-green/30 bg-ops-green/10 text-ops-green",
  amber: "border-amber-400/30 bg-amber-400/10 text-amber-200",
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
