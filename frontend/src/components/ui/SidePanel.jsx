import { X } from "lucide-react";
import { Button } from "./Button";
import { SectionLabel } from "./SectionLabel";
import { useEscapeKey } from "./use-escape-key";

// A side panel that slides over the right of the page, below the app chrome.
// Non-blocking reading, one at a time: opening another replaces it.
export function SidePanel({ title, subtitle, onClose, children }) {
  useEscapeKey(onClose);

  return (
    <>
      <button
        type="button"
        aria-label="Close panel"
        className="fixed inset-0 z-[1040] cursor-default bg-black/30"
        onClick={onClose}
      />
      <aside
        className="fixed bottom-0 right-0 z-[1050] flex w-full max-w-[440px] flex-col border-l border-white/10 bg-ops-surface/95 shadow-2xl backdrop-blur"
        style={{ top: "var(--ops-chrome, 80px)" }}
      >
        <header className="flex items-start justify-between gap-3 border-b border-white/10 px-5 py-4">
          <div className="min-w-0">
            <h2 className="truncate text-sm font-bold text-neutral-100">{title}</h2>
            {subtitle ? <p className="mt-0.5 truncate text-[11px] text-neutral-500">{subtitle}</p> : null}
          </div>
          <Button variant="ghost" size="sm" square aria-label="Close" onClick={onClose}>
            <X size={16} />
          </Button>
        </header>
        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">{children}</div>
      </aside>
    </>
  );
}

// A titled block inside a SidePanel.
export function PanelSection({ title, children, action }) {
  return (
    <section className="border-b border-white/5 px-5 py-4">
      <div className="mb-2 flex items-center justify-between gap-2">
        <SectionLabel as="h3">{title}</SectionLabel>
        {action}
      </div>
      {children}
    </section>
  );
}
