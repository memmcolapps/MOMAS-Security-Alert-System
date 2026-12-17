import { X } from "lucide-react";
import { Button, useEscapeKey } from "../ui";

/** A dialog: a bottom sheet on a phone, a centred card on a wider screen. */
export function Sheet({ title, subtitle, onClose, children, footer }) {
  useEscapeKey(onClose);
  return (
    <div className="fixed inset-0 z-[1300] flex items-end justify-center sm:items-center" role="dialog" aria-modal="true" aria-label={title}>
      <button type="button" aria-label="Close" className="absolute inset-0 cursor-default bg-black/50 backdrop-blur-[2px]" onClick={onClose} />
      <section className="relative flex max-h-[min(640px,calc(100dvh-1rem))] w-full flex-col overflow-hidden rounded-t-2xl border border-white/10 bg-neutral-950/95 shadow-2xl backdrop-blur sm:max-w-[400px] sm:rounded-2xl">
        <header className="flex items-start justify-between gap-3 px-5 pb-2 pt-4">
          <div className="min-w-0">
            <h2 className="text-[15px] font-bold text-neutral-100">{title}</h2>
            {subtitle ? <p className="mt-0.5 text-[11px] leading-snug text-neutral-500">{subtitle}</p> : null}
          </div>
          <Button variant="ghost" size="sm" square aria-label="Close" onClick={onClose}>
            <X size={16} />
          </Button>
        </header>
        <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-5 py-3">{children}</div>
        {footer ? (
          <footer className="flex items-center justify-end gap-2 border-t border-white/10 px-5 pb-[calc(12px+env(safe-area-inset-bottom))] pt-3 sm:pb-3">
            {footer}
          </footer>
        ) : null}
      </section>
    </div>
  );
}
