import { Eye, EyeOff } from "lucide-react";
import { useState } from "react";

// A password box with an eye button that shows or hides what was typed.
// Takes every normal <input> prop. `wrapperClassName` styles the outer box
// (use it for margins); `centered` keeps centred text truly centred by padding
// both sides; `defaultVisible` starts with the text shown.
export function PasswordInput({ className = "field-input", wrapperClassName = "", centered = false, defaultVisible = false, style, ...props }) {
  const [visible, setVisible] = useState(defaultVisible);
  const Icon = visible ? EyeOff : Eye;

  return (
    <div className={`relative ${wrapperClassName}`}>
      <input
        {...props}
        type={visible ? "text" : "password"}
        className={className}
        style={{ ...style, paddingRight: 34, ...(centered ? { paddingLeft: 34 } : null) }}
      />
      <button
        type="button"
        className="absolute inset-y-0 right-0 flex w-8 items-center justify-center rounded-r text-neutral-500 transition-colors hover:text-neutral-200 focus-visible:text-neutral-200 focus-visible:outline-none active:scale-95"
        aria-label={visible ? "Hide password" : "Show password"}
        aria-pressed={visible}
        title={visible ? "Hide" : "Show"}
        // Keep focus (and the phone keyboard) on the input.
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => setVisible((shown) => !shown)}
      >
        <Icon size={14} />
      </button>
    </div>
  );
}
