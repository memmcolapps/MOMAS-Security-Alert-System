import { LocateFixed, Radio } from "lucide-react";
import { useState } from "react";
import { locateOnce, useTeam } from "../../lib/team-session";
import { Button, SegmentedControl, SectionLabel } from "../ui";
import { AudiencePicker, audiencePayload, audienceReady } from "./AudiencePicker";
import { Sheet } from "./Sheet";

const DURATIONS = [
  { value: "15", label: "15 min" },
  { value: "60", label: "1 hour" },
  { value: "until_stopped", label: "Until I stop" },
];

/** "Share my location": once, or live for a while. */
export function ShareLocationSheet({ onClose, onSent }) {
  const team = useTeam();
  const [mode, setMode] = useState("live");
  const [duration, setDuration] = useState("60");
  const [audience, setAudience] = useState({ audience: "team", people: [] });
  const [note, setNote] = useState("");
  const [step, setStep] = useState("idle");
  const [error, setError] = useState("");

  async function share() {
    setError("");
    try {
      if (mode === "live") {
        setStep("locating");
        await team.startLiveShare({ ...audiencePayload(audience), duration_min: duration, note });
      } else {
        setStep("locating");
        const position = await locateOnce();
        setStep("sending");
        await team.sendSpot({ ...audiencePayload(audience), ...position, label: "My location", note });
      }
      onSent?.(mode);
      onClose();
    } catch (failure) {
      setError(failure.message);
      setStep("idle");
    }
  }

  const busy = step !== "idle";
  const choice = (value, Icon, title, text) => (
    <button
      type="button"
      onClick={() => setMode(value)}
      aria-pressed={mode === value}
      className={`flex w-full items-start gap-3 rounded-xl border px-3.5 py-3 text-left transition ${
        mode === value ? "border-ops-red/60 bg-ops-red/[0.08]" : "border-white/10 hover:border-white/20 hover:bg-white/[0.03]"
      }`}
    >
      <Icon size={18} className={`mt-0.5 shrink-0 ${mode === value ? "text-ops-red" : "text-neutral-500"}`} />
      <span className="min-w-0">
        <span className="block text-[13px] font-bold text-neutral-100">{title}</span>
        <span className="mt-0.5 block text-[11px] leading-snug text-neutral-500">{text}</span>
      </span>
    </button>
  );

  return (
    <Sheet
      title="Share my location"
      onClose={onClose}
      footer={
        <>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button onClick={share} disabled={busy || !audienceReady(audience)}>
            {step === "locating" ? "Finding you…" : step === "sending" ? "Sending…" : mode === "live" ? "Start sharing" : "Send"}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-2">
        {choice("live", Radio, "Share live", "Your dot moves as you do. Keep EPAIL open on screen; sharing pauses if you lock the phone.")}
        {choice("once", LocateFixed, "Send where I am now", "One pin of your current spot. It doesn't update.")}
      </div>

      {mode === "live" ? (
        <div className="flex flex-col gap-2">
          <SectionLabel>For how long</SectionLabel>
          <SegmentedControl label="For how long" className="w-full [&>button]:flex-1" options={DURATIONS} value={duration} onChange={setDuration} />
          {duration === "until_stopped" ? (
            <p className="text-[10px] text-neutral-500">Stops on its own after 12 hours.</p>
          ) : null}
        </div>
      ) : null}

      <AudiencePicker value={audience} onChange={setAudience} />

      <label className="flex flex-col gap-1.5">
        <SectionLabel>Note (optional)</SectionLabel>
        <input className="field-input" maxLength={500} placeholder="e.g. At the north gate" value={note} onChange={(event) => setNote(event.target.value)} />
      </label>

      {team.myLive && mode === "live" ? (
        <p className="text-[11px] text-ops-amber-200">This replaces the live share you already have running.</p>
      ) : null}
      {error ? <p className="text-[11px] text-ops-red-300">{error}</p> : null}
    </Sheet>
  );
}
