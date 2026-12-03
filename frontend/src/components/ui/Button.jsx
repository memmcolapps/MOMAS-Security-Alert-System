import { forwardRef } from "react";
import { cx } from "./cx";

// The one button. Pick a look with `variant`, a colour with `tone` and a size
// with `size`; extra classes (margins, width) go in `className`.
//
//   solid    the main action on a form or page. One per area.
//   outline  everything else: cancel, edit, remove, secondary actions.
//   ghost    quiet toolbar and icon buttons.
//
// Tone follows the page's colour (red app-wide, green on Devices, sky on
// Drones, amber on alarms); `neutral` is for outline and ghost buttons.
// `square` makes an icon-only button. Defaults to type="button" so a button
// inside a form never submits by accident: pass type="submit" when it should.

const BASE =
  "inline-flex items-center justify-center rounded-md font-bold transition duration-150 " +
  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/30 " +
  "active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-50 disabled:active:scale-100";

const SIZES = {
  xs: "h-6 gap-1 text-[10px]",
  sm: "h-7 gap-1.5 text-[11px]",
  md: "h-8 gap-2 text-xs",
  lg: "h-12 gap-2 rounded-lg text-[14px]",
};

// Side padding for text buttons; a square (icon) button gets a fixed width instead.
const PADDING = { xs: "px-2", sm: "px-3", md: "px-4", lg: "px-5" };
const SQUARE = { xs: "w-6", sm: "w-7", md: "w-8", lg: "w-12" };

const TONES = {
  solid: {
    red: "bg-ops-red text-black hover:opacity-90",
    green: "bg-ops-green text-black hover:opacity-90",
    sky: "bg-sky-400 text-black hover:opacity-90",
    amber: "bg-ops-amber text-black hover:opacity-90",
    neutral: "bg-white/[0.12] text-neutral-100 hover:bg-white/[0.18]",
  },
  outline: {
    neutral: "border border-white/15 text-neutral-200 hover:bg-white/[0.06] hover:border-white/25",
    red: "border border-ops-red/30 text-ops-red-300 hover:bg-ops-red/10 hover:border-ops-red",
    green: "border border-ops-green/40 text-ops-green hover:bg-ops-green/10",
    sky: "border border-sky-400/40 text-sky-300 hover:bg-sky-400/10",
    amber: "border border-ops-amber/40 text-ops-amber-200 hover:bg-ops-amber/10",
  },
  ghost: {
    neutral: "text-neutral-400 hover:bg-white/[0.08] hover:text-neutral-100",
    red: "text-ops-red-300 hover:bg-ops-red/10 hover:text-ops-red",
    green: "text-ops-green hover:bg-ops-green/10",
    sky: "text-sky-300 hover:bg-sky-400/10",
    amber: "text-ops-amber-200 hover:bg-ops-amber/10",
  },
};

export const Button = forwardRef(function Button(
  { variant = "solid", tone, size = "md", square = false, type = "button", className, children, ...props },
  ref,
) {
  const colours = TONES[variant] || TONES.solid;
  const resolvedTone = tone || (variant === "solid" ? "red" : "neutral");
  return (
    <button
      ref={ref}
      type={type}
      className={cx(BASE, SIZES[size], square ? SQUARE[size] : PADDING[size], colours[resolvedTone], className)}
      {...props}
    >
      {children}
    </button>
  );
});
