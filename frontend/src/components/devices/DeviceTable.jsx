import { MessageSquare, Radio, Trash2 } from "lucide-react";
import { useMemo } from "react";
import { deviceTypeLabel } from "../../lib/domain";
import { formatDate } from "../../lib/format";
import { Button, Muted } from "../ui";
import { OperatorCell } from "./OperatorCell";

/**
 * The device list. Platform staff can tick rows and mark them as vehicles or
 * radios; managers can set who carries each radio in place.
 */
export function DeviceTable({
  devices,
  loading,
  selected,
  onSelectedChange: setSelected,
  typeMutation,
  canSetType,
  isPlatformAdmin,
  canManageDevices,
  onOpenRadio,
  onEdit,
  onRemove,
  onOperatorSaved,
}) {
  const shownIds = devices.map((device) => String(device.device_id));
  const allShownSelected = shownIds.length > 0 && shownIds.every((id) => selected.has(id));
  const toggleSelected = (id) => setSelected((current) => {
    const next = new Set(current);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    return next;
  });
  const toggleAllShown = () => setSelected(allShownSelected ? new Set() : new Set(shownIds));

  const activeCount = useMemo(() => devices.filter((device) => device.active).length, [devices]);
  const orphanCount = useMemo(() => devices.filter((device) => device.pocstars_orphaned).length, [devices]);

  return (
    <section className="glass-panel overflow-hidden rounded-lg border-ops-green/25">
      {canSetType && selected.size ? (
        <div className="flex flex-wrap items-center gap-2 border-b border-white/10 bg-white/[0.04] px-4 py-2.5 text-[12px]">
          <span className="font-bold text-neutral-200">{selected.size} selected</span>
          <Button
            tone="green"
            size="sm"
            disabled={typeMutation.isPending}
            onClick={() => typeMutation.mutate({ ids: [...selected], type: "vehicle" })}
          >
            Mark as vehicle
          </Button>
          <Button
            variant="outline"
            size="sm"
            disabled={typeMutation.isPending}
            onClick={() => typeMutation.mutate({ ids: [...selected], type: "handheld" })}
          >
            Mark as radio
          </Button>
          <button className="ml-auto text-[11px] text-neutral-500 hover:text-neutral-200" onClick={() => setSelected(new Set())}>
            Clear
          </button>
        </div>
      ) : null}
      <div className="border-b border-white/10 px-4 py-3 text-[11px] text-neutral-500">
        {loading ? "Loading..." : `${devices.length} device${devices.length === 1 ? "" : "s"} · ${activeCount} active`}
        {!loading && orphanCount ? (
          <span className="text-ops-amber-300">
            {" · "}{orphanCount} not on network
          </span>
        ) : null}
      </div>
      <div className="overflow-x-auto">
        <table className="card-table w-full border-collapse text-left text-xs">
          <thead>
            <tr className="border-b border-white/10 text-[9px] uppercase tracking-wide text-neutral-500">
              {canSetType ? (
                <th className="w-8 py-3 pl-4">
                  <input type="checkbox" aria-label="Select every device shown" checked={allShownSelected} onChange={toggleAllShown} className="accent-ops-green" />
                </th>
              ) : null}
              <th className="px-4 py-3">Device ID</th>
              <th className="px-4 py-3">Name</th>
              {isPlatformAdmin ? <th className="px-4 py-3">Company</th> : null}
              <th className="px-4 py-3">Channels</th>
              <th className="px-4 py-3">Operator</th>
              <th className="px-4 py-3">Type</th>
              <th className="px-4 py-3">Status</th>
              <th className="px-4 py-3">Added</th>
              <th className="px-4 py-3">Actions</th>
            </tr>
          </thead>
          <tbody>
            {loading ? (
              <tr>
                <td className="px-4 py-10 text-center text-neutral-500" colSpan={(isPlatformAdmin ? 9 : 8) + (canSetType ? 1 : 0)}>Loading devices...</td>
              </tr>
            ) : devices.length ? (
              devices.map((device) => (
                <tr className={`border-b border-white/5 hover:bg-white/[0.03] ${selected.has(String(device.device_id)) ? "bg-white/[0.04]" : ""}`} key={device.device_id}>
                  {canSetType ? (
                    <td data-card="select" className="w-8 py-3 pl-4">
                      <input
                        type="checkbox"
                        aria-label={`Select ${device.name || device.device_id}`}
                        checked={selected.has(String(device.device_id))}
                        onChange={() => toggleSelected(String(device.device_id))}
                        className="accent-ops-green"
                      />
                    </td>
                  ) : null}
                  <td data-label="Device ID" className="px-4 py-3 font-mono text-[11px] text-ops-green">{device.device_id}</td>
                  <td data-label="Name" className="px-4 py-3">{device.name || <Muted />}</td>
                  {isPlatformAdmin ? (
                    <td data-label="Company" className="px-4 py-3">{device.organization_name || <span className="text-neutral-700">Unassigned</span>}</td>
                  ) : null}
                  <td data-label="Channels" className="px-4 py-3">
                    {(device.channels || []).length ? (
                      <div className="flex flex-wrap gap-1">
                        {device.channels.map((channel) => (
                          <span key={channel.id} className="rounded bg-white/[0.06] px-1.5 py-0.5 text-[10px] text-neutral-300">
                            {channel.name}
                          </span>
                        ))}
                      </div>
                    ) : <span className="text-neutral-700">No channel</span>}
                  </td>
                  <td data-label="Operator" className="px-4 py-3">
                    <OperatorCell
                      device={device}
                      canEdit={canManageDevices}
                      onSaved={onOperatorSaved}
                    />
                  </td>
                  <td data-label="Type" className="px-4 py-3">{device.device_type ? deviceTypeLabel(device.device_type) : <Muted />}</td>
                  <td data-label="Status" className="px-4 py-3">
                    {/* A radio the network has dropped reads as its own state.
                        Shown as plain "Inactive" it was indistinguishable
                        from a handset that is merely switched off, so nobody
                        could tell there was anything to clean up. */}
                    {device.pocstars_orphaned ? (
                      <span
                        className="rounded-full border border-ops-amber/40 bg-ops-amber/10 px-2 py-0.5 text-[9px] font-bold text-ops-amber-300"
                        title={`Not listed by the radio network since ${formatDate(device.pocstars_missing_since)}. The handset was retired on the network, or re-registered under a new id.`}
                      >
                        Not on network
                      </span>
                    ) : (
                      <span className={`rounded-full border px-2 py-0.5 text-[9px] font-bold ${
                        device.active && (!device.pocstars_managed || device.pocstars_online)
                          ? "border-ops-green/30 bg-ops-green/10 text-ops-green"
                          : "border-white/10 bg-white/5 text-neutral-500"
                      }`}>
                        {!device.active
                          ? "Inactive"
                          : device.pocstars_managed
                            ? (device.pocstars_online ? "Online" : "Offline")
                            : "Active"}
                      </span>
                    )}
                  </td>
                  <td data-label="Added" className="px-4 py-3 text-[11px] text-neutral-600">{formatDate(device.created_at)}</td>
                  <td data-card="actions" className="px-4 py-3">
                    <div className="flex flex-wrap gap-2">
                      <Button variant="outline" tone="green" size="xs" onClick={() => onOpenRadio(device)}>
                        <MessageSquare size={11} /> Open radio
                      </Button>
                      {canManageDevices ? (
                      <Button variant="outline" size="xs" onClick={() => onEdit(device)}>
                        Edit
                      </Button>
                      ) : null}
                      {isPlatformAdmin ? (
                        <button
                          className={`inline-flex items-center gap-1 rounded border px-2 py-1 text-[10px] ${
                            device.pocstars_orphaned
                              ? "border-ops-amber/40 text-ops-amber-300 hover:bg-ops-amber/10"
                              : "border-ops-red/20 text-ops-red-400/70 hover:border-ops-red hover:text-ops-red"
                          }`}
                          onClick={() => onRemove(device)}
                        >
                          <Trash2 size={11} /> {device.pocstars_orphaned ? "Retire" : "Remove"}
                        </button>
                      ) : null}
                    </div>
                  </td>
                </tr>
              ))
            ) : (
              <tr>
                <td className="px-4 py-12 text-center text-neutral-500" colSpan={(isPlatformAdmin ? 9 : 8) + (canSetType ? 1 : 0)}>
                  <Radio className="mx-auto mb-2" size={28} /> No devices yet
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </section>
  );
}
