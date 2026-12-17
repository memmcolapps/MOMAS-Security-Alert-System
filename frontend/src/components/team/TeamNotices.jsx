import { useNavigate } from "@tanstack/react-router";
import { MapPin, Radio, X } from "lucide-react";
import { useEffect } from "react";
import { useTeam } from "../../lib/team-session";
import { Button } from "../ui";

const INFO_MS = 6_000;
const SHARE_MS = 30_000;

/** "Ade shared a location" with a View button, top right, on any page. */
export function TeamNotices() {
  const team = useTeam();
  const navigate = useNavigate();
  const { notices, dismissNotice } = team;

  // Notices go on their own; the share stays on the map until dismissed.
  useEffect(() => {
    if (!notices.length) return undefined;
    const timers = notices.map((notice) =>
      window.setTimeout(() => dismissNotice(notice.key), notice.kind === "info" ? INFO_MS : SHARE_MS),
    );
    return () => timers.forEach((timer) => window.clearTimeout(timer));
  }, [notices, dismissNotice]);

  if (!notices.length) return null;
  return (
    <div className="pointer-events-none fixed right-3 top-[calc(var(--ops-chrome)+0.75rem)] z-[1210] flex w-[min(340px,calc(100vw-1.5rem))] flex-col gap-2">
      {notices.map((notice) => {
        if (notice.kind === "info") {
          return (
            <div key={notice.key} role="status" className="pointer-events-auto flex items-center gap-2 rounded-xl border border-white/10 bg-neutral-950/95 px-3.5 py-2.5 text-[12px] text-neutral-200 shadow-2xl backdrop-blur">
              <span className="min-w-0 flex-1">{notice.text}</span>
              <button type="button" aria-label="Dismiss" className="rounded p-1 text-neutral-500 hover:text-neutral-100" onClick={() => dismissNotice(notice.key)}>
                <X size={13} />
              </button>
            </div>
          );
        }
        const share = notice.share;
        const live = share.kind === "live";
        const Icon = live ? Radio : MapPin;
        return (
          <div key={notice.key} role="status" aria-live="polite" className="pointer-events-auto rounded-xl border border-white/10 bg-neutral-950/95 p-3 shadow-2xl backdrop-blur">
            <div className="flex items-start gap-2.5">
              <span className={`mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full ${live ? "bg-blue-500/20 text-blue-300" : "bg-ops-red/15 text-ops-red"}`}>
                <Icon size={14} />
              </span>
              <div className="min-w-0 flex-1">
                <p className="text-[12px] font-bold text-neutral-100">
                  {share.sender_name} {live ? "is sharing their live location" : share.place_id || share.label ? "shared a place" : "shared a location"}
                </p>
                {share.label || share.note ? (
                  <p className="mt-0.5 truncate text-[11px] text-neutral-400">{[share.label, share.note].filter(Boolean).join(" · ")}</p>
                ) : null}
              </div>
              <button type="button" aria-label="Dismiss" className="rounded p-1 text-neutral-500 hover:text-neutral-100" onClick={() => dismissNotice(notice.key)}>
                <X size={13} />
              </button>
            </div>
            <div className="mt-2.5 flex justify-end">
              <Button
                size="sm"
                onClick={() => {
                  dismissNotice(notice.key);
                  navigate({ to: "/", search: { share: String(share.id) } });
                }}
              >
                Show on map
              </Button>
            </div>
          </div>
        );
      })}
    </div>
  );
}
