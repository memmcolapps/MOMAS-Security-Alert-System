import { cx } from "./cx";

// What a list or panel shows when it has nothing in it. `compact` for small
// panels; pass a border in `className` for a dashed drop-zone look.
export function Empty({ compact = false, className, children }) {
  return (
    <div className={cx("text-center text-neutral-500", compact ? "py-4 text-[11px]" : "px-4 py-10 text-[12px]", className)}>
      {children}
    </div>
  );
}

// A dash for a table cell with no value.
export function Muted() {
  return <span className="text-neutral-700">-</span>;
}
