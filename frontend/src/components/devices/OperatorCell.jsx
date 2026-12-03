import { useMutation } from "@tanstack/react-query";
import { Check, X } from "lucide-react";
import { useState } from "react";
import { saveDevice } from "../../lib/api";
import { Button, Muted } from "../ui";

// Who is carrying this handset. MOMAS owns this fact - the radio network only
// knows the device label - so it is edited in place rather than imported.
export function OperatorCell({ device, canEdit, onSaved }) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(device.operator || "");
  const mutation = useMutation({
    mutationFn: (operator) => saveDevice({
      device_id: device.device_id,
      name: device.name,
      organization_id: device.organization_id,
      unit_id: device.unit_id,
      operator: operator.trim() || null,
      device_type: device.device_type,
      notes: device.notes,
      active: device.active,
    }),
    onSuccess: () => {
      setEditing(false);
      onSaved();
    },
  });

  if (!canEdit) return device.operator || <Muted />;
  if (!editing) {
    return (
      <button
        className="rounded px-1 py-0.5 text-left hover:bg-white/[0.06]"
        onClick={() => { setValue(device.operator || ""); setEditing(true); }}
        title="Set who is carrying this radio"
      >
        {device.operator || <span className="text-neutral-700">Assign…</span>}
      </button>
    );
  }
  return (
    <span className="flex items-center gap-1">
      <input
        className="w-28 rounded border border-white/15 bg-black/40 px-1.5 py-0.5 text-[11px] text-neutral-100 focus:outline-none"
        value={value}
        autoFocus
        placeholder="Name"
        onChange={(event) => setValue(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter") mutation.mutate(value);
          if (event.key === "Escape") setEditing(false);
        }}
      />
      <Button
        tone="green"
        size="xs"
        disabled={mutation.isPending}
        onClick={() => mutation.mutate(value)}
      >
        <Check size={10} />
      </Button>
      <button className="text-neutral-500 hover:text-neutral-200" onClick={() => setEditing(false)} aria-label="Cancel">
        <X size={11} />
      </button>
    </span>
  );
}
