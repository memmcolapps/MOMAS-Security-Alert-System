import { cx } from "./cx";

// A boxed section. The default is the glass panel used for top-level page
// sections; `inset` is the quieter box for cards that sit inside a section.
// `title`, `icon` and `action` build an optional header row.
export function Card({ title, icon: Icon, action, inset = false, className, children }) {
  return (
    <section
      className={cx(
        "rounded-lg p-4",
        inset ? "border border-white/10 bg-white/[0.02]" : "glass-panel md:p-5",
        className,
      )}
    >
      {title || action ? (
        <div className="mb-3 flex items-center justify-between gap-3">
          <h2 className={cx("flex items-center gap-2 font-bold", inset ? "text-xs text-neutral-200" : "text-sm text-neutral-100")}>
            {Icon ? <Icon size={15} className="text-ops-red" /> : null}
            {title}
          </h2>
          {action}
        </div>
      ) : null}
      {children}
    </section>
  );
}

// A glass list with an optional header line (title on the left, action on the right).
export function List({ title, action, children }) {
  return (
    <div className="glass-panel overflow-hidden rounded-lg">
      {title || action ? (
        <div className="flex items-center justify-between gap-3 border-b border-white/10 px-4 py-3 text-[11px] text-neutral-500">
          <span>{title}</span>
          {action}
        </div>
      ) : null}
      <div className="divide-y divide-white/5">{children}</div>
    </div>
  );
}
