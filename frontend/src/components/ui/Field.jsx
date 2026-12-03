import { cx } from "./cx";
import { SectionLabel } from "./SectionLabel";

// A label above a form control. `required` adds a star; `wide` spans the full
// row of the 3-column device and drone forms; `hint` is a line of help below.
export function Field({ label, required = false, wide = false, hint, className, children }) {
  return (
    <label className={cx("flex flex-col gap-1", wide && "md:col-span-2 lg:col-span-3", className)}>
      <SectionLabel>
        {label}
        {required ? <span className="ml-0.5 text-ops-red">*</span> : null}
      </SectionLabel>
      {children}
      {hint ? <span className="text-[10px] text-neutral-500">{hint}</span> : null}
    </label>
  );
}
