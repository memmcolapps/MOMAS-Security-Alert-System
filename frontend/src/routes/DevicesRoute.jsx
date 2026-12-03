import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Plus, Radio } from "lucide-react";
import { useMemo, useState } from "react";
import { deleteDevice, getOrgAdmin, listDevices, listOrganizations, setDeviceTypes } from "../lib/api";
import { MODULES, moduleSet } from "../lib/modules";
import { isPlatformOperator, isPlatformStaff } from "../lib/platform-roles";
import { FilterBar } from "../components/FilterBar";
import { Toast, useToast } from "../components/Toast";
import { DeviceForm } from "../components/devices/DeviceForm";
import { DeviceTable } from "../components/devices/DeviceTable";
import { RadioConsolePanel } from "../components/devices/RadioConsolePanel";
import { useDeviceFilters } from "../components/devices/use-device-filters";
import { useDeviceForm } from "../components/devices/use-device-form";
import { useMe } from "../lib/use-me";
import { Button, SegmentedControl, useConfirm } from "../components/ui";

export function DevicesRoute() {
  const confirm = useConfirm();
  const queryClient = useQueryClient();
  const [selectedRadio, setSelectedRadio] = useState(null);
  const { toast, notify, dismiss: dismissToast } = useToast();

  const devicesQuery = useQuery({
    queryKey: ["devices"],
    queryFn: listDevices,
  });

  const meQuery = useMe();
  const isPlatformAdmin = isPlatformStaff(meQuery.data?.user);
  const orgRole = meQuery.data?.user?.active_membership?.role || meQuery.data?.user?.memberships?.[0]?.role;
  const canManageDevices = isPlatformOperator(meQuery.data?.user) || ["org_owner", "org_admin", "admin"].includes(orgRole);
  // Type decides whether a device is a Radio or a Vehicle (two modules), so
  // only the platform team sets it.
  const canSetType = isPlatformOperator(meQuery.data?.user);
  const membershipModules = isPlatformAdmin
    ? new Set(MODULES)
    : moduleSet((meQuery.data?.user?.active_membership || meQuery.data?.user?.memberships?.[0])?.modules);
  const showKindTabs = membershipModules.has("radio") && membershipModules.has("vehicle");

  const orgsQuery = useQuery({
    queryKey: ["organizations"],
    queryFn: listOrganizations,
    enabled: isPlatformAdmin,
  });
  const orgAdminQuery = useQuery({
    queryKey: ["org-admin"],
    queryFn: getOrgAdmin,
    enabled: !isPlatformAdmin && canManageDevices,
  });

  const [selected, setSelected] = useState(() => new Set());

  const allDevices = useMemo(() => devicesQuery.data?.devices || [], [devicesQuery.data?.devices]);
  const organizations = useMemo(() => orgsQuery.data?.organizations || [], [orgsQuery.data?.organizations]);
  const units = orgAdminQuery.data?.units || [];
  const { search, setSearch, kind, setKind, kindCounts, devices, filterControls } = useDeviceFilters({
    allDevices,
    organizations,
    isPlatformAdmin,
    showKindTabs,
  });
  const deviceForm = useDeviceForm({ isPlatformAdmin, notify });

  const typeMutation = useMutation({
    mutationFn: ({ ids, type }) => setDeviceTypes(ids, type),
    onMutate: async ({ ids, type }) => {
      await queryClient.cancelQueries({ queryKey: ["devices"] });
      const previous = queryClient.getQueryData(["devices"]);
      const chosen = new Set(ids.map(String));
      queryClient.setQueryData(["devices"], (data) => data?.devices
        ? { ...data, devices: data.devices.map((device) => (chosen.has(String(device.device_id)) ? { ...device, device_type: type } : device)) }
        : data);
      setSelected(new Set());
      return { previous };
    },
    onError: (error, _vars, context) => {
      if (context?.previous) queryClient.setQueryData(["devices"], context.previous);
      notify(error.message || "Could not change the type", "error");
    },
    onSuccess: (_data, { ids, type }) => {
      notify(`${ids.length} device${ids.length === 1 ? "" : "s"} marked as ${type === "vehicle" ? "vehicles" : "radios"}`);
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: ["devices"] }),
  });

  const deleteMutation = useMutation({
    mutationFn: deleteDevice,
    onSuccess: async () => {
      notify("Device removed", "success");
      await queryClient.invalidateQueries({ queryKey: ["devices"] });
    },
    onError: (error) => notify(error.message, "error"),
  });

  async function removeDevice(device) {
    // The orphan case is the safe one and says so: the
    // network has already let this radio go, so there
    // is nothing left here to take out of service.
    const question = device.pocstars_orphaned
      ? {
          title: `Retire ${device.name || device.device_id}?`,
          message: "The radio network no longer lists it, so this only clears the record here.",
          confirmLabel: "Retire",
        }
      : { title: `Remove device ${device.device_id}?`, confirmLabel: "Remove" };
    if (await confirm(question)) deleteMutation.mutate(device.device_id);
  }

  return (
    <main className="device-page bg-ops-bg px-6 pb-8 pt-[calc(var(--ops-chrome)+2rem)] text-neutral-200">
      <header className="mb-7 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="flex items-center gap-2 text-xl font-bold text-ops-green">
            <Radio size={21} /> Device Registry
          </h1>
          <p className="mt-1 text-[11px] text-neutral-500">
            {isPlatformAdmin
              ? "Manage radios and vehicle trackers"
              : "View your assigned devices and update operational details"}
          </p>
        </div>
        {isPlatformAdmin ? (
          <Button tone="green" onClick={deviceForm.openAdd}>
            <Plus size={14} /> Add device
          </Button>
        ) : null}
      </header>

      {deviceForm.formOpen ? (
        <DeviceForm
          canManageDevices={canManageDevices}
          canSetType={canSetType}
          deviceForm={deviceForm}
          isPlatformAdmin={isPlatformAdmin}
          organizations={organizations}
          units={units}
        />
      ) : null}

      {showKindTabs ? (
        <SegmentedControl
          className="mb-3"
          label="Device kind"
          value={kind}
          onChange={(value) => { setKind(value); setSelected(new Set()); }}
          options={[
            { value: "all", label: "All", count: kindCounts.all },
            { value: "radio", label: "Radios", count: kindCounts.radio },
            { value: "vehicle", label: "Vehicles", count: kindCounts.vehicle },
          ]}
        />
      ) : null}

      <FilterBar
        accent="green"
        search={search}
        onSearchChange={setSearch}
        searchPlaceholder="Search by IMEI, name, operator or company"
        filters={filterControls}
        summary={
          devices.length === allDevices.length
            ? null
            : `${devices.length} of ${allDevices.length} devices`
        }
      />

      <DeviceTable
        canManageDevices={canManageDevices}
        canSetType={canSetType}
        devices={devices}
        isPlatformAdmin={isPlatformAdmin}
        loading={devicesQuery.isLoading}
        onEdit={deviceForm.openEdit}
        onOpenRadio={setSelectedRadio}
        onOperatorSaved={() => queryClient.invalidateQueries({ queryKey: ["devices"] })}
        onRemove={removeDevice}
        onSelectedChange={setSelected}
        selected={selected}
        typeMutation={typeMutation}
      />

      {selectedRadio ? <RadioConsolePanel device={selectedRadio} onClose={() => setSelectedRadio(null)} /> : null}

      <Toast toast={toast} onDismiss={dismissToast} />
    </main>
  );
}
