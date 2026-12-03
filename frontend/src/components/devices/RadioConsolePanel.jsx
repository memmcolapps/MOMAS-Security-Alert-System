import { useQuery } from "@tanstack/react-query";
import { X } from "lucide-react";
import { useMemo } from "react";
import { getLocations } from "../../lib/api";
import { RadioConsole, radioChannelLabel } from "../RadioConsole";

/** The radio console for one device, in a panel on the right. */
export function RadioConsolePanel({ device: selectedRadio, onClose }) {
  // Only needed by the open console, which wants the handset's last position.
  const locationsQuery = useQuery({
    queryKey: ["locations"],
    queryFn: getLocations,
    enabled: Boolean(selectedRadio),
    staleTime: 15_000,
  });
  const latestLocations = useMemo(
    () => new Map((locationsQuery.data?.data || []).map((row) => [String(row.Uid), row])),
    [locationsQuery.data?.data],
  );

  return (
    <>
      <button
        aria-label="Close radio console"
        className="fixed inset-x-0 bottom-0 top-20 z-[998] cursor-default bg-black/60"
        onClick={onClose}
      />
      <aside className="fixed bottom-0 right-0 top-20 z-[999] flex w-full max-w-md flex-col border-l border-ops-green/25 bg-ops-surface shadow-2xl">
        <header className="flex items-start justify-between border-b border-white/10 px-5 py-4">
          <div>
            <p className="text-[9px] font-bold uppercase tracking-[0.2em] text-ops-green">Radio console</p>
            <h2 className="mt-1 text-base font-bold text-neutral-100">
              {selectedRadio.name || `Radio ${selectedRadio.device_id}`}
            </h2>
            <p className="mt-1 text-[10px] text-neutral-500">
              {radioChannelLabel(selectedRadio)}
              {selectedRadio.operator ? ` · ${selectedRadio.operator}` : ""}
            </p>
            <p className="mt-1 text-[10px] text-neutral-500">
              {selectedRadio.organization_name || "Unallocated"}
            </p>
          </div>
          <button className="rounded p-2 text-neutral-500 hover:bg-white/5 hover:text-neutral-100" onClick={onClose}>
            <X size={18} />
          </button>
        </header>

        <RadioConsole device={selectedRadio} location={latestLocations.get(String(selectedRadio.device_id))} />
      </aside>
    </>
  );
}
