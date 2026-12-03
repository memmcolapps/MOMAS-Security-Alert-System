import { useNavigate } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, Radio, Trash2 } from "lucide-react";
import { useState } from "react";
import { deleteOrganization, getOrganizationDeletionImpact } from "../../../lib/api";
import { Button } from "../../ui";
import { usePlatformTier } from "./use-platform-tier";

// Deletion is the only irreversible act on this page, so it is staged: open the
// panel, read what actually goes, then type the name. Suspending is offered
// alongside because it is what most people reaching for delete actually want.
export function DangerZone({ organization }) {
  const { canOwn } = usePlatformTier();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [confirmation, setConfirmation] = useState("");

  const impactQuery = useQuery({
    queryKey: ["organization-deletion-impact", organization.id],
    queryFn: () => getOrganizationDeletionImpact(organization.id),
    enabled: open,
  });

  const deleteMutation = useMutation({
    mutationFn: () => deleteOrganization(organization.id, confirmation.trim()),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["organizations"] });
      queryClient.invalidateQueries({ queryKey: ["pocstars-registry"] });
      queryClient.invalidateQueries({ queryKey: ["devices"] });
      navigate({ to: "/admin/organizations" });
    },
  });

  const counts = impactQuery.data?.counts;
  const radio = impactQuery.data?.radio;
  const matches = confirmation.trim() === organization.name.trim();

  // Nothing here is recoverable, so the panel is not shown at all below the
  // owner tier - a disabled delete button still invites the attempt.
  if (!canOwn) return null;

  return (
    <div className="mt-6 rounded-lg border border-ops-red/30 bg-ops-red/[0.04] p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="flex items-center gap-2 text-[12px] font-bold text-ops-red">
            <AlertTriangle size={14} /> Delete this organization
          </h3>
          <p className="mt-1 max-w-2xl text-[11px] text-neutral-500">
            Removes the workspace and everything filed under it. Its radios
            return to the unallocated pool. To stop it using the platform
            without losing its data, set its status to Suspended above instead.
          </p>
        </div>
        <Button
          variant="outline"
          tone="red"
          size="sm"
          className="shrink-0"
          onClick={() => {
            setOpen((value) => !value);
            setConfirmation("");
            deleteMutation.reset();
          }}
        >
          {open ? "Cancel" : "Delete organization"}
        </Button>
      </div>

      {open ? (
        <div className="mt-4 border-t border-ops-red/20 pt-4">
          {impactQuery.isLoading ? (
            <p className="text-[11px] text-neutral-500">
              Checking what this would remove…
            </p>
          ) : impactQuery.error ? (
            <p className="text-[11px] text-ops-red">
              {impactQuery.error.message}
            </p>
          ) : counts ? (
            <>
              <p className="text-[11px] font-bold text-neutral-300">
                Deleting {organization.name} will:
              </p>
              <ul className="mt-2 space-y-1 text-[11px] text-neutral-400">
                <ImpactLine
                  count={counts.radios}
                  one="radio returns"
                  many="radios return"
                  tail="to the unallocated pool"
                />
                <ImpactLine
                  count={counts.claimed_groups}
                  one="radio channel is released"
                  many="radio channels are released"
                  tail="back to the network registry"
                />
                <ImpactLine
                  count={counts.members}
                  one="admin loses access"
                  many="admins lose access"
                />
                <ImpactLine
                  count={counts.accounts_deleted}
                  one="login is deleted"
                  many="logins are deleted"
                  tail="(they belong to no other organization)"
                />
                <ImpactLine
                  count={counts.units}
                  one="unit is deleted"
                  many="units are deleted"
                />
                <ImpactLine
                  count={counts.channels}
                  one="channel record is deleted"
                  many="channel records are deleted"
                />
                <ImpactLine
                  count={counts.geofences}
                  one="geofence is deleted"
                  many="geofences are deleted"
                />
                <ImpactLine
                  count={counts.alerts}
                  one="alert is deleted"
                  many="alerts are deleted"
                />
                <ImpactLine
                  count={counts.audit_entries}
                  one="audit entry is deleted"
                  many="audit entries are deleted"
                />
              </ul>
              {radio?.company_id ? (
                <p className="mt-3 rounded border border-ops-amber/30 bg-ops-amber/10 px-3 py-2 text-[11px] text-ops-amber-200">
                  Radio network company {radio.company_id} is left in place —
                  the network is shared with other operators and keeps its
                  recordings. Retire it on the network itself if it is no longer
                  needed.
                  {radio.shared_with?.length
                    ? ` It is also claimed by ${radio.shared_with.map((org) => org.name).join(", ")}.`
                    : ""}
                </p>
              ) : null}
            </>
          ) : null}

          <label className="mt-4 flex flex-col gap-1">
            <span className="text-[10px] uppercase tracking-wide text-neutral-500">
              Type{" "}
              <span className="font-bold text-neutral-300">
                {organization.name}
              </span>{" "}
              to confirm
            </span>
            <input
              className="field-input"
              value={confirmation}
              onChange={(event) => setConfirmation(event.target.value)}
              placeholder={organization.name}
              autoComplete="off"
            />
          </label>

          {deleteMutation.error ? (
            <p className="mt-2 text-[11px] text-ops-red">
              {deleteMutation.error.message}
            </p>
          ) : null}

          <Button
            className="mt-3"
            disabled={
              !matches || deleteMutation.isPending || impactQuery.isLoading
            }
            onClick={() => deleteMutation.mutate()}
          >
            <Trash2 size={13} />
            {deleteMutation.isPending
              ? "Deleting…"
              : `Permanently delete ${organization.name}`}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

function ImpactLine({ count, one, many, tail }) {
  if (!count) return null;
  return (
    <li className="flex gap-2">
      <span className="text-neutral-600">•</span>
      <span>
        <span className="font-bold text-neutral-200">{count}</span>{" "}
        {count === 1 ? one : many}
        {tail ? ` ${tail}` : ""}
      </span>
    </li>
  );
}
