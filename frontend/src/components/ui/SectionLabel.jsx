import { cx } from "./cx";

// The small grey uppercase label above a field, a group or a panel section.
export function SectionLabel({ as: Tag = "span", className, children, ...props }) {
  return (
    <Tag className={cx("text-[10px] font-bold uppercase tracking-wide text-neutral-500", className)} {...props}>
      {children}
    </Tag>
  );
}
