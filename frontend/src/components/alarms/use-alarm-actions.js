import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { reopenAlarm, resolveAlarm, startAlarmResponse } from "../../lib/api";
import { useFollow } from "../../lib/follow-session";
import { coordinates, displayName, radioSync } from "./alarm-model";

/**
 * Everything the drawer's buttons do: start a response, follow, resolve,
 * reopen and retry, with the notes being typed for each. It lives with the
 * page rather than the drawer, so an update still in flight keeps the buttons
 * held while the operator looks at another alarm.
 */
export function useAlarmActions({ selected, selectedId, radioDispatchReady }) {
  const queryClient = useQueryClient();
  const { follow } = useFollow();
  const [responseNote, setResponseNote] = useState("");
  const [resolutionNote, setResolutionNote] = useState("");
  const [reopenReason, setReopenReason] = useState("");
  const [reopening, setReopening] = useState(false);
  const [feedback, setFeedback] = useState(null);
  const sync = radioSync(selected);
  const position = coordinates(selected);

  // Keyed to the selection alone: a background refetch must never clear a
  // half-typed note or wipe the confirmation the operator just earned.
  useEffect(() => {
    setResolutionNote(selected?.resolution_note || "");
    setResponseNote("");
    setReopenReason("");
    setReopening(false);
    setFeedback(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedId]);

  async function refreshAlarm(alertKey) {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ["alarms"] }),
      queryClient.invalidateQueries({ queryKey: ["alarm", alertKey] }),
      queryClient.invalidateQueries({ queryKey: ["sos-log"] }),
    ]);
  }

  /**
   * `error.message` is already the operator-facing sentence the API sent; raw
   * upstream text never reaches this screen.
   *
   * The alarm takes its new status the moment the operator acts - list, counts
   * and detail together - instead of after the round trip and a reload. A
   * radio alarm shows "Updating radio" until the handset confirms; if the
   * server or the handset refuses, the reload puts the alarm back as it was.
   */
  function alarmMutation(mutationFn, successMessage, change, afterSuccess) {
    return {
      mutationFn,
      onMutate: async (variables) => {
        await Promise.all([
          queryClient.cancelQueries({ queryKey: ["alarms"] }),
          queryClient.cancelQueries({ queryKey: ["alarm", variables.alertKey] }),
        ]);
        const patch = (alert) => {
          if (String(alert.alert_key) !== String(variables.alertKey)) return alert;
          return {
            ...alert,
            ...change(variables),
            sync_status: alert.source === "geofence" ? alert.sync_status : "syncing",
          };
        };
        const COUNT_KEYS = { 0: "new", 1: "in_progress", 2: "resolved" };
        queryClient.setQueriesData({ queryKey: ["alarms"] }, (current) => {
          if (!current?.alerts) return current;
          const before = current.alerts.find((alert) => String(alert.alert_key) === String(variables.alertKey));
          const after = before ? patch(before) : null;
          const counts = { ...(current.counts || {}) };
          const from = COUNT_KEYS[Number(before?.status)];
          const to = COUNT_KEYS[Number(after?.status)];
          if (from && to && from !== to) {
            counts[from] = Math.max(0, Number(counts[from] || 0) - 1);
            counts[to] = Number(counts[to] || 0) + 1;
          }
          return { ...current, counts, alerts: current.alerts.map(patch) };
        });
        queryClient.setQueryData(["alarm", variables.alertKey], (current) =>
          current?.alert ? { ...current, alert: patch(current.alert) } : current,
        );
      },
      onSuccess: () => {
        setFeedback({ type: "success", message: successMessage });
        afterSuccess?.();
      },
      onError: (error) => setFeedback({ type: "error", message: error.message }),
      onSettled: (_, __, variables) => refreshAlarm(variables.alertKey),
    };
  }

  const startMutation = useMutation(
    alarmMutation(startAlarmResponse, "Response started.", () => ({ status: 1 })),
  );
  const resolveMutation = useMutation(
    alarmMutation(resolveAlarm, "Alarm resolved.", ({ note }) => ({
      status: 2,
      resolution_note: note,
      resolved_at: new Date().toISOString(),
    })),
  );
  const reopenMutation = useMutation(
    alarmMutation(
      reopenAlarm,
      "Alarm reopened.",
      () => ({ status: 1, resolved_at: null }),
      () => {
        setReopening(false);
        setReopenReason("");
      },
    ),
  );

  const pending = startMutation.isPending || resolveMutation.isPending || reopenMutation.isPending;
  const actionsBlocked = !radioDispatchReady || pending || sync?.state === "syncing";

  function startResponse() {
    if (!selected) return;
    startMutation.mutate({ alertKey: selected.alert_key, note: responseNote.trim() });
  }

  function followAlarm() {
    if (!selected || !position) return;
    follow({
      lat: position.lat,
      lon: position.lon,
      label: displayName(selected),
      alertKey: selected.alert_key,
      // Set for an alarm raised by a radio, so the destination moves with it.
      radioId: selected.source !== "geofence" || selected.asset_type === "radio" ? selected.device_id : null,
    });
    // Only open the response if it is still unacknowledged; following an alarm
    // someone else already took should not reopen or re-log it.
    if (Number(selected.status) === 0 && !actionsBlocked) startResponse();
  }

  // Navigating to an alarm already in progress does not touch its state, so it
  // is not held up by whatever blocks the lifecycle actions.
  const followDisabled = Number(selected?.status) === 0 && actionsBlocked;

  function submitResolution(event) {
    event.preventDefault();
    if (!selected) return;
    if (!resolutionNote.trim()) {
      setFeedback({ type: "error", message: "Record what was confirmed before closing the alarm." });
      return;
    }
    resolveMutation.mutate({ alertKey: selected.alert_key, note: resolutionNote.trim() });
  }

  function submitReopen(event) {
    event.preventDefault();
    if (!selected) return;
    if (!reopenReason.trim()) {
      setFeedback({ type: "error", message: "Record why this alarm is being reopened." });
      return;
    }
    reopenMutation.mutate({ alertKey: selected.alert_key, note: reopenReason.trim() });
  }

  /**
   * Re-attempts whichever update the handset refused. The alarm never advanced
   * — only the push failed — so the retry is the same action as before, which
   * the current status tells us.
   */
  function retrySync() {
    if (!selected) return;
    const status = Number(selected.status);
    if (status === 0) {
      startResponse();
      return;
    }
    if (status === 1) {
      if (!resolutionNote.trim()) {
        setFeedback({ type: "error", message: "Record the resolution outcome, then retry." });
        return;
      }
      resolveMutation.mutate({ alertKey: selected.alert_key, note: resolutionNote.trim() });
      return;
    }
    if (!reopenReason.trim()) {
      setReopening(true);
      setFeedback({ type: "error", message: "Record why this alarm is being reopened, then retry." });
      return;
    }
    reopenMutation.mutate({ alertKey: selected.alert_key, note: reopenReason.trim() });
  }

  return {
    sync,
    feedback,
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
    retrySync,
  };
}
