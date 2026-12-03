import { useMutation, useQueryClient } from "@tanstack/react-query";
import { MapPinned, Plus, Search, X } from "lucide-react";
import { useState } from "react";
import { deleteGeofence } from "../../lib/api";
import { useConfirm } from "../ui";
import { ZoneCard } from "./ZoneCard";

/** Every zone, with a filter once there are many, and delete. */
export function ZoneList({ zones, zonesQuery, index, canManage, feedback, setFeedback, onNew, onEdit, onFocus }) {
  const confirm = useConfirm();
  const queryClient = useQueryClient();
  const [filter, setFilter] = useState("");

  const deleteMutation = useMutation({
    mutationFn: deleteGeofence,
    // Gone from the list at once; put back if the server refuses.
    onMutate: async (id) => {
      await queryClient.cancelQueries({ queryKey: ["geofences"] });
      const previous = queryClient.getQueryData(["geofences"]);
      queryClient.setQueryData(["geofences"], (current) =>
        current ? { ...current, zones: current.zones.filter((item) => Number(item.id) !== Number(id)) } : current,
      );
      return { previous };
    },
    onError: (err, _id, context) => {
      if (context?.previous) queryClient.setQueryData(["geofences"], context.previous);
      setFeedback(err.message);
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: ["geofences"] }),
  });

  const visibleZones = filter.trim()
    ? zones.filter((item) => item.name.toLowerCase().includes(filter.trim().toLowerCase()))
    : zones;

  return (
    <>
      <header className="flex items-center gap-2 border-b border-white/10 px-3 py-2.5">
        <MapPinned className="text-ops-red-400" size={16} />
        <h1 className="text-[12px] font-bold text-neutral-100">Geofences</h1>
        <span className="text-[10px] text-neutral-600">{zones.length}</span>
        {canManage ? (
          <button
            className="ml-auto inline-flex items-center gap-1.5 rounded-md bg-ops-red-400 px-2.5 py-1.5 text-[10px] font-bold text-black hover:opacity-90 active:opacity-80"
            onClick={onNew}
            type="button"
          >
            <Plus size={12} /> New zone
          </button>
        ) : null}
      </header>

      {feedback ? (
        <div className="flex items-start gap-2 border-b border-ops-green-400/25 bg-ops-green-400/[0.07] px-3 py-2 text-[10px] text-ops-green-200" role="status">
          <span className="flex-1">{feedback}</span>
          <button aria-label="Dismiss" className="opacity-60 hover:opacity-100" onClick={() => setFeedback(null)} type="button">
            <X size={12} />
          </button>
        </div>
      ) : null}

      {zones.length > 6 ? (
        <div className="relative border-b border-white/10 px-3 py-2">
          <Search className="absolute left-[22px] top-1/2 -translate-y-1/2 text-neutral-600" size={12} />
          <input
            aria-label="Filter zones"
            className="field-input pl-8"
            onChange={(event) => setFilter(event.target.value)}
            placeholder="Filter zones"
            value={filter}
          />
        </div>
      ) : null}

      <div className="min-h-0 flex-1 space-y-2 overflow-y-auto p-3">
        {zonesQuery.isLoading
          ? [0, 1, 2].map((n) => <div className="h-20 animate-pulse rounded-lg bg-white/[0.03]" key={n} />)
          : null}
        {visibleZones.map((item) => (
          <ZoneCard
            canManage={canManage}
            index={index}
            key={item.id}
            onDelete={async () => {
              if (await confirm({ title: `Delete ${item.name}?`, message: "Its alarms stop.", confirmLabel: "Delete zone" })) {
                deleteMutation.mutate(item.id);
              }
            }}
            onEdit={() => onEdit(item)}
            onFocus={() => onFocus(item)}
            zone={item}
          />
        ))}
        {zonesQuery.isSuccess && !visibleZones.length ? (
          <div className="rounded-lg border border-white/10 p-6 text-center">
            <p className="text-xs font-bold text-neutral-300">{zones.length ? "No zones match." : "No zones yet"}</p>
            {!zones.length ? (
              <p className="mt-1 text-[10px] leading-relaxed text-neutral-500">
                Draw one with New zone, or click a radio on the map to start from it.
              </p>
            ) : null}
          </div>
        ) : null}
      </div>
    </>
  );
}
