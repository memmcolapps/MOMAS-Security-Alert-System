import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Radio, RadioTower, Save } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { provisionOrganizationRadio, topUpOrganizationSeats, updateOrganizationAccess } from "../../../lib/api";
import { Button, Field } from "../../ui";
import { usePlatformTier } from "./use-platform-tier";
import { SaveRow } from "./SaveRow";
import { OnlineStatusPanel } from "./OnlineStatusPanel";

// Its place on the radio network: whether it exists there, how many concurrent
// sessions it may hold, and where its online status comes from.
export function RadioSection({
  organization,
  devices,
  onSaved,
  onDirtyChange,
}) {
  const { canWrite, canOwn } = usePlatformTier();
  const initial = useMemo(
    () => ({
      radio_seats: Number(organization.radio_seats ?? 2),
      platform_radio_seats: Number(organization.platform_radio_seats ?? 1),
    }),
    [organization],
  );
  const [draft, setDraft] = useState(initial);

  // A number input hands back a string, and the API hands back a number, so
  // comparing the two as JSON reported "Unsaved changes" forever after any
  // edit - including a save that had gone through perfectly.
  const changed = (next) =>
    Number(next.radio_seats) !== initial.radio_seats ||
    Number(next.platform_radio_seats) !== initial.platform_radio_seats;

  const edit = (next) => {
    setDraft(next);
    onDirtyChange(changed(next));
  };

  // The saved record comes back through the query, so the form has to follow it
  // rather than keep showing what was typed.
  useEffect(() => {
    setDraft(initial);
    onDirtyChange(false);
  }, [initial, onDirtyChange]);

  const seatsMutation = useMutation({
    mutationFn: (payload) =>
      updateOrganizationAccess(organization.id, {
        // Sent as numbers: the backend clamps with Math.max, and "5" would work
        // there by coercion, but nothing downstream should depend on that.
        radio_seats: Number(payload.radio_seats),
        platform_radio_seats: Number(payload.platform_radio_seats),
      }),
    onSuccess: onSaved,
  });
  const provisionMutation = useMutation({
    mutationFn: () => provisionOrganizationRadio(organization.id),
    onSuccess: onSaved,
  });
  const dirty = changed(draft);

  return (
    <section className="space-y-5">
      <div className="glass-panel rounded-lg p-5">
        <h2 className="text-[13px] font-bold text-ops-green">Radio network</h2>
        {organization.pocstars_company_id ? (
          <p className="mt-1 text-[11px] text-neutral-500">
            Linked to radio network company{" "}
            <span className="font-mono text-neutral-300">
              {organization.pocstars_company_id}
            </span>
            {organization.pocstars_company_name
              ? ` · ${organization.pocstars_company_name}`
              : ""}
            . Its dispatcher seats and channels are its own.
          </p>
        ) : (
          <>
            <p className="mt-1 max-w-2xl text-[11px] text-ops-amber-200">
              This organization has no company on the radio network, so it
              cannot hold channels or radios. This usually means the setup
              failed when the organization was created.
            </p>
            <Button
              tone="green"
              className="mt-3"
              hidden={!canWrite}
              disabled={provisionMutation.isPending}
              onClick={() => provisionMutation.mutate()}
            >
              <RadioTower size={13} />
              {provisionMutation.isPending
                ? "Setting up…"
                : "Set up on the radio network"}
            </Button>
            {provisionMutation.error ? (
              <p className="mt-2 text-xs text-ops-red">
                {provisionMutation.error.message}
              </p>
            ) : null}
          </>
        )}
      </div>

      <div className="glass-panel rounded-lg p-5">
        <h2 className="mb-1 text-[13px] font-bold text-ops-red">Seats</h2>
        <p className="mb-4 text-[11px] text-neutral-500">
          How many audio sessions can run at once. Platform seats are reserved
          for us, so our monitoring never consumes theirs. Saving here changes
          the allowance in EPAIL Intelligence only; use the button below to create the
          matching dispatcher seats on the radio network.
        </p>
        <div className="grid gap-3 md:grid-cols-2">
          <Field label="Radio seats (their concurrent audio sessions)">
            <input
              className="field-input"
              type="number"
              min="1"
              value={draft.radio_seats}
              onChange={(event) =>
                edit({ ...draft, radio_seats: event.target.value })
              }
            />
          </Field>
          <Field label="Platform seats (reserved for us)">
            <input
              className="field-input"
              type="number"
              min="0"
              value={draft.platform_radio_seats}
              onChange={(event) =>
                edit({ ...draft, platform_radio_seats: event.target.value })
              }
            />
          </Field>
        </div>
        {/* Seats are what this install is billed for, so they are the owner's
            alone - the backend refuses them from any other tier. */}
        <SaveRow
          mutation={seatsMutation}
          dirty={dirty}
          onSave={() => seatsMutation.mutate(draft)}
          label="Save seats"
          allowed={canOwn}
          deniedNote="Only a platform owner can change seat counts."
        />
        {/* Raising the allowance above is a MOMAS number; the radio network only
            hands out consoles it actually has. This provisions the shortfall,
            and does nothing when there isn't one. */}
        {canWrite && organization.pocstars_company_id ? (
          <SeatTopUpButton organization={organization} />
        ) : null}
      </div>

      {organization.pocstars_company_id ? (
        <OnlineStatusPanel
          organization={organization}
          devices={devices}
          canWrite={canWrite}
        />
      ) : null}

    </section>
  );
}

// Retry or top-up after the allowance was raised. Idempotent on the server, so
// pressing it when nothing is missing is harmless.
function SeatTopUpButton({ organization }) {
  const queryClient = useQueryClient();
  const [message, setMessage] = useState("");
  const mutation = useMutation({
    mutationFn: () => topUpOrganizationSeats(organization.id),
    onSuccess: (response) => {
      setMessage(
        response?.warning ||
          (response?.seats?.seats?.length
            ? `${response.seats.seats.length} seat(s) added on the radio network.`
            : "The radio network already has enough dispatcher seats."),
      );
      queryClient.invalidateQueries({
        queryKey: ["organization", String(organization.id)],
      });
    },
  });
  return (
    <div className="mt-2">
      <Button
        variant="outline"
        size="sm"
        disabled={mutation.isPending}
        onClick={() => {
          setMessage("");
          mutation.mutate();
        }}
      >
        {mutation.isPending ? "Checking…" : "Match seats on the radio network"}
      </Button>
      {message ? (
        <p className="mt-1 text-[11px] text-neutral-400">{message}</p>
      ) : null}
      {mutation.error ? (
        <p className="mt-1 text-[11px] text-ops-red">
          {mutation.error.message}
        </p>
      ) : null}
    </div>
  );
}
