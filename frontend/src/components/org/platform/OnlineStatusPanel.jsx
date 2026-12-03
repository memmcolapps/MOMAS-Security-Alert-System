import { useMutation, useQueryClient } from "@tanstack/react-query";
import { setOrganizationPresenceWatcher } from "../../../lib/api";
import { Switch } from "../../ui";

// Where this company's online dots come from. Radios report their own status
// about every 15 seconds; the tk4849 watcher also covers radios that never send
// those reports, at the price of a stranger in every channel's member list.
export function OnlineStatusPanel({ organization, devices, canWrite }) {
  const queryClient = useQueryClient();
  const key = ["organization", Number(organization.id)];
  const enabled = organization.presence_watcher_enabled !== false;
  const discovered = organization.status === "discovered";
  // Online right now only because the watcher sees them: these are the radios
  // that switching it off would show as offline.
  const watcherOnly = (devices || []).filter(
    (device) =>
      device.pocstars_managed &&
      device.active &&
      device.pocstars_online &&
      !(
        device.heartbeat_at &&
        Date.now() - Date.parse(device.heartbeat_at) < 75_000
      ),
  ).length;

  // The switch moves at once; the server catches up, and a refusal puts it back.
  const mutation = useMutation({
    mutationFn: (next) => setOrganizationPresenceWatcher(organization.id, next),
    onMutate: async (next) => {
      await queryClient.cancelQueries({ queryKey: key });
      const previous = queryClient.getQueryData(key);
      queryClient.setQueryData(
        key,
        (data) =>
          data && {
            ...data,
            organization: {
              ...data.organization,
              presence_watcher_enabled: next,
            },
          },
      );
      return { previous };
    },
    onError: (_error, _next, context) => {
      if (context?.previous) queryClient.setQueryData(key, context.previous);
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: key }),
  });

  return (
    <div className="glass-panel rounded-lg p-5">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <h2 className="text-[13px] font-bold text-ops-red">Online status</h2>
          <p className="mt-1 max-w-2xl text-[11px] text-neutral-500">
            Radios report their battery and signal about every 15 seconds, and
            that is enough to show them online. The watcher adds the radios that
            never send these reports. While on, it is a member called tk4849 in
            every one of this company&apos;s channels; turning it off removes it
            from all of them.
          </p>
        </div>
        <Switch
          className="mt-0.5"
          label="Watcher"
          checked={enabled}
          disabled={!canWrite || mutation.isPending}
          onChange={(next) => mutation.mutate(next)}
        />
      </div>
      <p className="mt-3 text-[11px] text-neutral-400">
        {discovered
          ? "Not operated by EPAIL yet, so no watcher runs here. Online status comes from radio reports."
          : enabled
            ? "Watcher on: a radio is online when it reports or the watcher sees it."
            : "Watcher off: tk4849 is in none of the channels, and a radio is online only while it is reporting."}
      </p>
      {!discovered && enabled && watcherOnly ? (
        <p className="mt-1 text-[11px] text-ops-amber-300/90">
          {watcherOnly} online radio{watcherOnly === 1 ? " is" : "s are"} not
          sending reports and would show offline with the watcher off.
        </p>
      ) : null}
      {mutation.error ? (
        <p className="mt-2 text-xs text-ops-red">{mutation.error.message}</p>
      ) : null}
    </div>
  );
}
