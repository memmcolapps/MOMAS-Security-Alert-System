import { Save } from "lucide-react";
import { Button } from "../../ui";

// Every save on this page reports the same way. Access used to confirm,
// Settings said nothing at all, so you could not tell a saved edit from a
// dropped one.
export function SaveRow({
  mutation,
  dirty,
  onSave,
  label,
  allowed = true,
  deniedNote,
}) {
  if (!allowed) {
    return <p className="mt-4 text-[11px] text-neutral-500">{deniedNote}</p>;
  }
  return (
    <div className="mt-4 flex flex-wrap items-center gap-3">
      <Button
        disabled={mutation.isPending || !dirty}
        onClick={onSave}
      >
        <Save size={13} /> {mutation.isPending ? "Saving…" : label}
      </Button>
      {dirty ? (
        <span className="text-[11px] text-ops-amber-300">Unsaved changes</span>
      ) : null}
      {mutation.error ? (
        <span className="text-xs text-ops-red">{mutation.error.message}</span>
      ) : null}
      {mutation.isSuccess && !dirty ? (
        <span className="text-xs text-ops-green">Saved</span>
      ) : null}
    </div>
  );
}
