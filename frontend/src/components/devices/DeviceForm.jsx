import { Save, X } from "lucide-react";
import { Button, Field } from "../ui";

/** Onboard a new radio, or edit an existing device. */
export function DeviceForm({ deviceForm, organizations, units, isPlatformAdmin, canManageDevices, canSetType }) {
  const {
    editingId,
    editingOriginal,
    form,
    pickedOrgId,
    orgChannelsQuery,
    pickedOrgChannels,
    saveMutation,
    editSaveMutation,
    onboardMutation,
    closeForm,
    updateField,
    toggleFormChannel,
    submitForm,
  } = deviceForm;

  return (
    <form className="glass-panel mb-7 rounded-lg border-ops-green/30 p-5" onSubmit={submitForm}>
      <div className="mb-4 flex items-center justify-between">
        <h2 className="text-[13px] font-bold text-ops-green">{editingId ? "Edit device" : "Onboard a radio"}</h2>
        <button type="button" className="rounded p-1 text-neutral-500 hover:text-neutral-200" onClick={closeForm}>
          <X size={16} />
        </button>
      </div>
      <div className="grid grid-cols-1 gap-3 md:grid-cols-2 lg:grid-cols-3">
        {editingId ? (
          <>
            <Field label="Device ID">
              <input className="field-input font-mono" value={form.device_id} disabled />
            </Field>
            <Field label="IMEI">
              <input className="field-input font-mono" value={form.imei || "—"} disabled />
            </Field>
          </>
        ) : (
          <Field label="IMEI" required>
            <input className="field-input font-mono" value={form.imei} onChange={(event) => updateField("imei", event.target.value)} placeholder="15 digits, printed on the handset" />
          </Field>
        )}
        <Field label="Name" required={!editingId}>
          <input className="field-input" value={form.name} onChange={(event) => updateField("name", event.target.value)} placeholder="e.g. TK-100 Gate" />
        </Field>
        {isPlatformAdmin ? (
          <Field label="Company">
            <select className="field-input" value={form.organization_id} onChange={(event) => updateField("organization_id", event.target.value)}>
              <option value="">{editingId ? "Unassigned" : "Unallocated - hold in pool"}</option>
              {organizations.map((org) => (
                <option value={org.id} key={org.id}>{org.name}</option>
              ))}
            </select>
          </Field>
        ) : null}
        {isPlatformAdmin && editingId && editingOriginal?.pocstars_managed ? (
          <Field label="Channels" wide>
            {!pickedOrgId ? (
              <p className="rounded border border-white/10 bg-white/[0.03] px-3 py-2 text-[11px] text-neutral-500">
                Pick a company first — channels unlock once the radio has an owner.
              </p>
            ) : orgChannelsQuery.isLoading ? (
              <p className="px-1 py-2 text-[11px] text-neutral-500">Loading channels…</p>
            ) : orgChannelsQuery.error ? (
              <p className="px-1 py-2 text-[11px] text-ops-red">Could not load channels: {orgChannelsQuery.error.message}</p>
            ) : !pickedOrgChannels.length ? (
              <p className="rounded border border-white/10 bg-white/[0.03] px-3 py-2 text-[11px] text-neutral-500">
                This organization has no channels yet. Create one on its Channels tab first.
              </p>
            ) : (
              <div className="flex flex-wrap gap-2">
                {pickedOrgChannels.map((channel) => {
                  const id = String(channel.id);
                  const checked = form.channel_ids.includes(id);
                  const live = Boolean(channel.pocstars_group_id);
                  return (
                    <label
                      key={channel.id}
                      title={live ? channel.name : `${channel.name} · not live on the radio network yet`}
                      className={`inline-flex cursor-pointer items-center gap-2 rounded px-2 py-1 text-[11px] ${
                        !live
                          ? "cursor-not-allowed border border-white/5 text-neutral-600"
                          : checked
                            ? "bg-ops-green font-bold text-black"
                            : "border border-white/10 text-neutral-400 hover:border-ops-green hover:text-ops-green"
                      }`}
                    >
                      <input
                        type="checkbox"
                        className="sr-only"
                        checked={checked}
                        disabled={!live}
                        onChange={() => toggleFormChannel(id)}
                      />
                      {channel.name}
                      {!live ? <span className="text-[9px] uppercase">not live</span> : null}
                    </label>
                  );
                })}
              </div>
            )}
          </Field>
        ) : null}
        {!isPlatformAdmin && canManageDevices ? (
          <Field label="Unit">
            <select className="field-input" value={form.unit_id} onChange={(event) => updateField("unit_id", event.target.value)}>
              <option value="">No unit</option>
              {units.map((unit) => (
                <option value={unit.id} key={unit.id}>{unit.name}</option>
              ))}
            </select>
          </Field>
        ) : null}
        <Field label="Assigned Operator">
          <input className="field-input" value={form.operator} onChange={(event) => updateField("operator", event.target.value)} placeholder="e.g. John Doe" />
        </Field>
        <Field label="Device Type">
          <select
            className="field-input disabled:opacity-60"
            value={form.device_type}
            disabled={!canSetType}
            title={canSetType ? undefined : "Set by the platform team"}
            onChange={(event) => updateField("device_type", event.target.value)}
          >
            <option value="">Select</option>
            <option value="handheld">Handheld radio</option>
            <option value="vehicle">Vehicle</option>
            <option value="fixed">Fixed unit</option>
            <option value="other">Other</option>
          </select>
        </Field>
        {editingId ? (
          editingOriginal?.pocstars_managed ? (
            // On a radio the network owns, status is an observation, not a
            // setting. Offering the dropdown invited operators to "fix" a
            // radio the sync had marked inactive, which the next sync
            // undid; the honest answer is to say who decides.
            <Field label="Status">
              <p className="field-input flex items-center text-neutral-500">
                {form.active === "true" ? "Active" : "Not on the radio network"}
              </p>
              <span className="text-[10px] text-neutral-600">
                Set by the radio network, not editable here.
              </span>
            </Field>
          ) : (
            <Field label="Status">
              <select className="field-input" value={form.active} onChange={(event) => updateField("active", event.target.value)}>
                <option value="true">Active</option>
                <option value="false">Inactive (hidden from map)</option>
              </select>
            </Field>
          )
        ) : null}
        {!editingId ? (
          <>
            <Field label="Service expires">
              <input type="date" className="field-input" value={form.service_ends_at} onChange={(event) => updateField("service_ends_at", event.target.value)} />
            </Field>
            <Field label="Location reporting">
              <select className="field-input" value={form.gps_enabled} onChange={(event) => updateField("gps_enabled", event.target.value)}>
                <option value="true">On, every {form.gps_frequency}s</option>
                <option value="false">Off</option>
              </select>
            </Field>
          </>
        ) : null}
        <Field label="Notes" wide>
          <textarea className="field-input min-h-[68px] resize-y" value={form.notes} onChange={(event) => updateField("notes", event.target.value)} placeholder="Any additional details" />
        </Field>
      </div>
      <div className="mt-4 flex justify-end gap-2">
        <button type="button" className="rounded bg-white/10 px-4 py-2 text-xs text-neutral-400 hover:text-neutral-100" onClick={closeForm}>
          Cancel
        </button>
        <Button tone="green" type="submit" disabled={saveMutation.isPending || editSaveMutation.isPending || onboardMutation.isPending}>
          <Save size={14} />
          {editingId
            ? (saveMutation.isPending || editSaveMutation.isPending ? "Saving..." : "Save device")
            : (onboardMutation.isPending ? "Onboarding on the radio network..." : "Onboard radio")}
        </Button>
      </div>
    </form>
  );
}
