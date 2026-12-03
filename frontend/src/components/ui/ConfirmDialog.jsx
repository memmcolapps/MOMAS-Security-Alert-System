import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import { Button } from "./Button";
import { useEscapeKey } from "./use-escape-key";

// A "are you sure?" dialog in the app's own style, in place of the browser's
// window.confirm. Mount <ConfirmProvider> once at the root, then:
//
//   const confirm = useConfirm();
//   if (await confirm({ title: "Remove Alpha?", confirmLabel: "Remove" })) ...
//
// `message` adds a line of detail. Actions are destructive by default (red
// button, focus starts on Cancel); pass `danger: false` for safe ones.

const ConfirmContext = createContext(null);

export function ConfirmProvider({ children }) {
  const [request, setRequest] = useState(null);

  const confirm = useCallback(
    (options) =>
      new Promise((resolve) => {
        setRequest({ ...(typeof options === "string" ? { title: options } : options), resolve });
      }),
    [],
  );

  const settle = useCallback(
    (answer) => {
      request?.resolve(answer);
      setRequest(null);
    },
    [request],
  );

  return (
    <ConfirmContext.Provider value={confirm}>
      {children}
      {request ? <Dialog request={request} onAnswer={settle} /> : null}
    </ConfirmContext.Provider>
  );
}

export function useConfirm() {
  const confirm = useContext(ConfirmContext);
  // Outside the provider (tests, a stray mount) fall back to the browser's own.
  return confirm || ((options) => Promise.resolve(window.confirm(typeof options === "string" ? options : options.title)));
}

function Dialog({ request, onAnswer }) {
  const { title, message, confirmLabel = "Confirm", cancelLabel = "Cancel", danger = true } = request;
  const cancelRef = useRef(null);
  const confirmRef = useRef(null);

  useEscapeKey(() => onAnswer(false));
  useEffect(() => {
    (danger ? cancelRef : confirmRef).current?.focus();
  }, [danger]);

  return (
    <div
      className="fixed inset-0 z-[3000] flex items-center justify-center bg-black/50 p-4 backdrop-blur-sm"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onAnswer(false);
      }}
    >
      <div
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="confirm-title"
        aria-describedby={message ? "confirm-message" : undefined}
        className="w-full max-w-sm rounded-xl border border-white/10 bg-ops-surface/95 p-5 shadow-2xl"
      >
        <h2 id="confirm-title" className="text-sm font-bold text-neutral-100">{title}</h2>
        {message ? <p id="confirm-message" className="mt-2 text-[12px] leading-relaxed text-neutral-400">{message}</p> : null}
        <div className="mt-5 flex justify-end gap-2">
          <Button ref={cancelRef} variant="outline" size="sm" onClick={() => onAnswer(false)}>
            {cancelLabel}
          </Button>
          <Button ref={confirmRef} size="sm" tone={danger ? "red" : "green"} onClick={() => onAnswer(true)}>
            {confirmLabel}
          </Button>
        </div>
      </div>
    </div>
  );
}
