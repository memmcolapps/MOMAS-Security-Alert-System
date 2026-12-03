import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { allocateRadioToOrganization, getOrganization, onboardRadio, saveDevice } from "../../lib/api";

const emptyForm = {
  device_id: "",
  // Onboarding identifies a handset by the IMEI printed on it. The radio
  // network assigns the uid, so device_id is an outcome of onboarding rather
  // than something anyone can type in.
  imei: "",
  name: "",
  organization_id: "",
  channel_ids: [],
  unit_id: "",
  operator: "",
  device_type: "",
  active: "true",
  notes: "",
  service_ends_at: defaultServiceEnd(),
  gps_enabled: "true",
  gps_frequency: "3",
};

// Radios are sold with a service window and are refused at sign-in once it
// lapses, so a new handset needs a real date rather than an open-ended one.
function defaultServiceEnd() {
  const date = new Date();
  date.setFullYear(date.getFullYear() + 2);
  return date.toISOString().slice(0, 10);
}

/**
 * The add/edit device form: its fields, and the three ways it saves - onboard
 * a new radio, edit a radio the network manages, or edit anything else.
 */
export function useDeviceForm({ isPlatformAdmin, notify }) {
  const queryClient = useQueryClient();
  const [formOpen, setFormOpen] = useState(false);
  const [editingId, setEditingId] = useState(null);
  const [form, setForm] = useState(emptyForm);
  // Snapshot of the radio before editing: company/channel changes are applied
  // through the allocate call (network move + memberships), while plain field
  // edits go through saveDevice against the original company.
  const [editingOriginal, setEditingOriginal] = useState(null);

  const saveMutation = useMutation({
    mutationFn: saveDevice,
    onSuccess: async () => {
      notify("Device updated", "success");
      closeForm();
      await queryClient.invalidateQueries({ queryKey: ["devices"] });
    },
    onError: (error) => notify(error.message, "error"),
  });

  // Platform edit of a radio handset: plain fields go through saveDevice
  // against the original company, then a company and/or channel change goes
  // through allocate, which moves the radio on the radio network and mirrors
  // the picked channels there and in channel_devices together.
  const editSaveMutation = useMutation({
    mutationFn: async (snapshot) => {
      const saved = await saveDevice({
        device_id: snapshot.device_id,
        name: snapshot.name,
        organization_id: snapshot.originalOrgId ? Number(snapshot.originalOrgId) : null,
        unit_id: snapshot.originalUnitId ? Number(snapshot.originalUnitId) : null,
        operator: snapshot.operator,
        device_type: snapshot.device_type,
        notes: snapshot.notes,
        active: snapshot.active,
      });
      if (snapshot.orgChanged || snapshot.channelsChanged) {
        await allocateRadioToOrganization(
          snapshot.device_id,
          snapshot.newOrgId ? Number(snapshot.newOrgId) : null,
          snapshot.channelIds.map(Number),
        );
      }
      return saved;
    },
    onSuccess: async () => {
      notify("Device updated", "success");
      closeForm();
      await queryClient.invalidateQueries({ queryKey: ["devices"] });
      await queryClient.invalidateQueries({ queryKey: ["organizations"] });
      await queryClient.invalidateQueries({ queryKey: ["organization"] });
    },
    onError: (error) => notify(error.message, "error"),
  });

  // Channels of the company picked in the edit form. The picker stays
  // unpickable until a company is chosen; changing company drops the
  // selection (see updateField).
  const pickedOrgId = form.organization_id || "";
  const showChannelPicker = Boolean(
    isPlatformAdmin && formOpen && editingId && editingOriginal?.pocstars_managed && pickedOrgId,
  );
  const orgChannelsQuery = useQuery({
    queryKey: ["organization", pickedOrgId ? Number(pickedOrgId) : "none"],
    queryFn: () => getOrganization(Number(pickedOrgId)),
    enabled: showChannelPicker,
  });
  const pickedOrgChannels = useMemo(
    () => orgChannelsQuery.data?.channels || [],
    [orgChannelsQuery.data?.channels],
  );

  const onboardMutation = useMutation({
    mutationFn: onboardRadio,
    onSuccess: async (result) => {
      // The uid is worth showing: it is how the radio is identified everywhere
      // else, and the person holding the handset only knows its IMEI.
      notify(`Radio onboarded as ${result?.radio?.uid ?? "a new device"}`, "success");
      closeForm();
      await queryClient.invalidateQueries({ queryKey: ["devices"] });
    },
    onError: (error) => notify(error.message, "error"),
  });

  function openAdd() {
    setEditingId(null);
    setEditingOriginal(null);
    setForm(emptyForm);
    setFormOpen(true);
  }

  function openEdit(device) {
    setEditingId(device.device_id);
    const channelIds = (device.channels || []).map((channel) => String(channel.id));
    setEditingOriginal({
      organization_id: device.organization_id ? String(device.organization_id) : "",
      channel_ids: channelIds,
      unit_id: device.unit_id ? String(device.unit_id) : "",
      pocstars_managed: Boolean(device.pocstars_managed),
    });
    setForm({
      device_id: device.device_id || "",
      imei: device.imei || "",
      name: device.name || "",
      organization_id: device.organization_id ? String(device.organization_id) : "",
      channel_ids: channelIds,
      unit_id: device.unit_id ? String(device.unit_id) : "",
      operator: device.operator || "",
      device_type: device.device_type || "",
      active: String(Boolean(device.active)),
      notes: device.notes || "",
    });
    setFormOpen(true);
  }

  function closeForm() {
    setEditingId(null);
    setEditingOriginal(null);
    setForm(emptyForm);
    setFormOpen(false);
  }

  function updateField(field, value) {
    // Channels belong to one company, so picking another company drops the
    // channel selection (and the unit, which lives under the old company).
    // The channel picker stays unpickable until a company is chosen.
    if (field === "organization_id") {
      setForm((current) => ({ ...current, organization_id: value, channel_ids: [], unit_id: "" }));
      return;
    }
    setForm((current) => ({ ...current, [field]: value }));
  }

  function toggleFormChannel(channelId) {
    const id = String(channelId);
    setForm((current) => ({
      ...current,
      channel_ids: current.channel_ids.includes(id)
        ? current.channel_ids.filter((entry) => entry !== id)
        : [...current.channel_ids, id],
    }));
  }

  function submitForm(event) {
    event.preventDefault();

    // A new radio is created on the radio network; an existing one is only
    // edited here. They are different operations against different systems.
    if (!editingId) {
      const imei = form.imei.trim();
      if (!/^\d{10,20}$/.test(imei)) {
        notify("Enter the IMEI printed on the handset", "error");
        return;
      }
      if (!form.name.trim()) {
        notify("Give the radio a name", "error");
        return;
      }
      onboardMutation.mutate({
        imei,
        name: form.name.trim(),
        // Left blank the radio goes to the unallocated pool, which is the
        // normal case: handsets are bought before anyone is given one.
        organization_id: form.organization_id ? Number(form.organization_id) : null,
        unit_id: form.unit_id ? Number(form.unit_id) : null,
        service_ends_at: `${form.service_ends_at} 00:00:00`,
        gps_enabled: form.gps_enabled === "true",
        gps_frequency: Number(form.gps_frequency) || 3,
        operator: form.operator.trim() || null,
        device_type: form.device_type || "handheld",
        notes: form.notes.trim() || null,
      });
      return;
    }

    const deviceId = form.device_id.trim();
    if (!deviceId) {
      notify("Device ID is required", "error");
      return;
    }
    // Radio handsets edited by platform staff save in two steps: fields first,
    // then the company/channel move with its network mirror. Anything else
    // (trackers, org admins) keeps the single saveDevice call.
    if (isPlatformAdmin && editingOriginal?.pocstars_managed) {
      const originalOrgId = editingOriginal.organization_id || "";
      const newOrgId = form.organization_id || "";
      const before = [...(editingOriginal.channel_ids || [])].map(String).sort().join("|");
      const after = [...(form.channel_ids || [])].map(String).sort().join("|");
      editSaveMutation.mutate({
        device_id: deviceId,
        name: form.name.trim() || null,
        originalOrgId,
        originalUnitId: editingOriginal.unit_id || "",
        newOrgId,
        orgChanged: originalOrgId !== newOrgId,
        channelsChanged: before !== after,
        channelIds: form.channel_ids || [],
        operator: form.operator.trim() || null,
        device_type: form.device_type || null,
        notes: form.notes.trim() || null,
        active: form.active === "true",
      });
      return;
    }
    saveMutation.mutate({
      device_id: deviceId,
      name: form.name.trim() || null,
      organization_id: form.organization_id ? Number(form.organization_id) : null,
      unit_id: form.unit_id ? Number(form.unit_id) : null,
      operator: form.operator.trim() || null,
      device_type: form.device_type || null,
      notes: form.notes.trim() || null,
      active: form.active === "true",
    });
  }

  return {
    formOpen,
    editingId,
    editingOriginal,
    form,
    pickedOrgId,
    orgChannelsQuery,
    pickedOrgChannels,
    saveMutation,
    editSaveMutation,
    onboardMutation,
    openAdd,
    openEdit,
    closeForm,
    updateField,
    toggleFormChannel,
    submitForm,
  };
}
