import { CheckCircle2, Navigation, RefreshCw, Undo2, UserRoundCheck } from "lucide-react";
import { Button } from "../ui";
import { REOPEN_NOTES, RESOLUTION_NOTES, RESPONSE_NOTES } from "./alarm-model";
import { QuickNotes } from "./AlarmParts";

/** The step the alarm is at: start a response, follow it, resolve it, or reopen it. */
export function AlarmActions({ selected, position, actions }) {
  const {
    responseNote,
    setResponseNote,
    resolutionNote,
    setResolutionNote,
    reopenReason,
    setReopenReason,
    reopening,
    setReopening,
    startMutation,
    resolveMutation,
    reopenMutation,
    actionsBlocked,
    followDisabled,
    startResponse,
    followAlarm,
    submitResolution,
    submitReopen,
  } = actions;

  return (
    <>
      {Number(selected.status) === 0 ? (
        <section className="mt-5 rounded-lg border border-ops-amber/20 bg-ops-amber/[0.035] p-4">
          <label className="text-[10px] font-bold uppercase tracking-wide text-neutral-500" htmlFor="response-note">
            Who is responding? <span className="font-normal normal-case tracking-normal text-neutral-600">(optional)</span>
          </label>
          <QuickNotes options={RESPONSE_NOTES} value={responseNote} onChange={setResponseNote} />
          <textarea
            id="response-note"
            className="field-input mt-2 min-h-16 resize-y"
            value={responseNote}
            onChange={(event) => setResponseNote(event.target.value)}
            placeholder="Unit, patrol, or contact being sent"
          />
          <Button
            tone="amber"
            className="mt-3 w-full"
            disabled={actionsBlocked}
            onClick={startResponse}
          >
            {startMutation.isPending ? <RefreshCw size={14} className="animate-spin" /> : <UserRoundCheck size={14} />}
            Start response
          </Button>
        </section>
      ) : null}

      {/* Available while the alarm is open, not only before someone takes
          it: a unit sent as backup, or one that acknowledged first and
          then wanted navigation, needs this just as much. Opening the
          response is the part that stays conditional. */}
      {position && Number(selected.status) < 2 ? (
        <Button
          variant="outline"
          tone="red"
          className="mt-3 w-full"
          disabled={followDisabled}
          onClick={followAlarm}
        >
          <Navigation size={14} />
          {Number(selected.status) === 0 ? "Follow — I am responding" : "Follow this alarm"}
        </Button>
      ) : null}

      {Number(selected.status) === 1 ? (
        <form className="mt-5 rounded-lg border border-ops-green-400/20 bg-ops-green-400/[0.035] p-4" onSubmit={submitResolution}>
          <label className="text-[10px] font-bold uppercase tracking-wide text-neutral-500" htmlFor="resolution-note">Resolution outcome</label>
          <QuickNotes options={RESOLUTION_NOTES} value={resolutionNote} onChange={setResolutionNote} />
          <textarea
            id="resolution-note"
            className="field-input mt-2 min-h-24 resize-y"
            value={resolutionNote}
            onChange={(event) => setResolutionNote(event.target.value)}
            placeholder="What was confirmed and how was the alarm resolved?"
          />
          <button
            className="mt-3 inline-flex w-full items-center justify-center gap-2 rounded-md bg-ops-green-400 px-4 py-2.5 text-xs font-bold text-black disabled:cursor-not-allowed disabled:opacity-40"
            disabled={actionsBlocked}
            type="submit"
          >
            {resolveMutation.isPending ? <RefreshCw size={14} className="animate-spin" /> : <CheckCircle2 size={14} />}
            Resolve alarm
          </button>
        </form>
      ) : null}

      {Number(selected.status) === 2 ? (
        <section className="mt-5 rounded-lg border border-ops-green-400/20 bg-ops-green-400/[0.035] p-4">
          <h3 className="text-[10px] font-bold uppercase tracking-wide text-ops-green-300">Resolution outcome</h3>
          <p className="mt-2 whitespace-pre-wrap text-[11px] leading-relaxed text-neutral-300">
            {selected.resolution_note || "No outcome was recorded."}
          </p>
          {reopening ? (
            <form className="mt-3 border-t border-white/10 pt-3" onSubmit={submitReopen}>
              <label className="text-[10px] font-bold uppercase tracking-wide text-neutral-500" htmlFor="reopen-reason">Why is this being reopened?</label>
              <QuickNotes options={REOPEN_NOTES} value={reopenReason} onChange={setReopenReason} />
              <textarea
                id="reopen-reason"
                className="field-input mt-2 min-h-16 resize-y"
                value={reopenReason}
                onChange={(event) => setReopenReason(event.target.value)}
                placeholder="Closed in error, situation continued, new information…"
              />
              <div className="mt-2 flex gap-2">
                <Button
                  variant="outline"
                  tone="amber"
                  size="sm"
                  className="flex-1"
                  disabled={actionsBlocked}
                  type="submit"
                >
                  {reopenMutation.isPending ? <RefreshCw size={12} className="animate-spin" /> : <Undo2 size={12} />}
                  Reopen alarm
                </Button>
                <Button variant="outline" size="sm" onClick={() => setReopening(false)}>
                  Cancel
                </Button>
              </div>
            </form>
          ) : (
            <button
              className="mt-3 inline-flex items-center gap-1.5 text-[10px] font-bold text-neutral-500 hover:text-ops-amber-200"
              onClick={() => setReopening(true)}
              type="button"
            >
              <Undo2 size={11} /> Reopen this alarm
            </button>
          )}
        </section>
      ) : null}
    </>
  );
}
