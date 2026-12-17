import { useState } from "react";
import { useTeam } from "../../lib/team-session";
import { Button } from "../ui";
import { audienceLabel, timeLeft } from "./team-format";

/**
 * Under the header while your location is live, on every page: you can always
 * see that it is on, and one tap ends it.
 */
export function LiveShareStrip({ platform = false }) {
  const team = useTeam();
  const [stopping, setStopping] = useState(false);
  const [error, setError] = useState("");
  const share = team.myLive;
  if (!share) return null;

  async function stop() {
    setStopping(true);
    setError("");
    try {
      await team.stopLiveShare();
    } catch (failure) {
      setError(failure.message);
    } finally {
      setStopping(false);
    }
  }

  const problem = error || team.gpsError || team.sendError;
  return (
    <div className="border-b border-sky-400/25 bg-sky-950/80 backdrop-blur">
      <div className="flex min-h-9 flex-wrap items-center gap-x-3 gap-y-1 px-3 py-1.5 text-[12px] md:px-4">
        <span className="relative flex h-2.5 w-2.5 shrink-0">
          {team.sendingHere && !problem ? <span className="absolute inset-0 animate-ping rounded-full bg-sky-400/60" /> : null}
          <span className={`relative h-2.5 w-2.5 rounded-full ${problem ? "bg-ops-amber" : "bg-sky-400"}`} />
        </span>
        <span className="min-w-0 truncate font-bold text-neutral-100">
          {team.sendingHere ? "Sharing your live location" : "Your location is shared from another device"}
        </span>
        <span className="shrink-0 text-neutral-400">
          with {audienceLabel(share, { platform })} · {timeLeft(share.expires_at, team.now)}
        </span>
        {problem ? <span className="min-w-0 text-[11px] text-ops-amber-200">{problem}</span> : null}
        <Button size="xs" className="ml-auto shrink-0" onClick={stop} disabled={stopping}>
          {stopping ? "Stopping…" : "Stop"}
        </Button>
      </div>
    </div>
  );
}
