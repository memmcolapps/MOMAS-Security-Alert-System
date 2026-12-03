import { useEffect, useMemo, useState } from "react";
import { isVehicle } from "../../lib/modules";

/**
 * Which devices the registry shows: by company (platform staff), channel,
 * kind and a search term, with the counts each filter option carries.
 */
export function useDeviceFilters({ allDevices, organizations, isPlatformAdmin, showKindTabs }) {
  const [orgFilter, setOrgFilter] = useState("all");
  const [channelFilter, setChannelFilter] = useState("all");
  const [search, setSearch] = useState("");
  const [kind, setKind] = useState("all");

  const organizationDevices = useMemo(() => {
    if (orgFilter === "all") return allDevices;
    if (orgFilter === "unassigned") return allDevices.filter((device) => !device.organization_id);
    return allDevices.filter((device) => String(device.organization_id) === String(orgFilter));
  }, [allDevices, orgFilter]);
  const channels = useMemo(() => {
    const seen = new Map();
    for (const device of organizationDevices) {
      for (const channel of device.channels || []) {
        if (!seen.has(String(channel.id))) {
          seen.set(String(channel.id), {
            id: String(channel.id),
            name: channel.name,
            organizationName: device.organization_name,
          });
        }
      }
    }
    return [...seen.values()];
  }, [organizationDevices]);
  const kindCounts = useMemo(() => {
    const vehicles = organizationDevices.filter(isVehicle).length;
    return { all: organizationDevices.length, radio: organizationDevices.length - vehicles, vehicle: vehicles };
  }, [organizationDevices]);
  const devices = useMemo(() => {
    const term = search.trim().toLowerCase();
    let list = organizationDevices;
    if (showKindTabs && kind !== "all") list = list.filter((device) => (kind === "vehicle") === isVehicle(device));
    if (channelFilter === "unassigned") {
      list = list.filter((device) => !(device.channels || []).length);
    } else if (channelFilter !== "all") {
      list = list.filter((device) =>
        (device.channels || []).some((channel) => String(channel.id) === channelFilter));
    }
    if (!term) return list;
    // Search covers what people actually know: the IMEI printed on the handset,
    // the network uid, the radio name, who carries it, and which company owns it.
    return list.filter((device) => [
      device.imei,
      device.device_id,
      device.name,
      device.operator,
      device.organization_name,
    ].filter(Boolean).some((value) => String(value).toLowerCase().includes(term)));
  }, [channelFilter, kind, organizationDevices, search, showKindTabs]);
  // Both dimensions carry their counts in the option text, so the operator can
  // see how the fleet splits without the page having to render a chip per row.
  const filterControls = useMemo(() => {
    const controls = [];
    if (isPlatformAdmin) {
      controls.push({
        key: "org",
        label: "Company",
        value: orgFilter,
        onChange: setOrgFilter,
        options: [
          { value: "all", label: `All companies (${allDevices.length})` },
          {
            value: "unassigned",
            label: `Unassigned (${allDevices.filter((device) => !device.organization_id).length})`,
          },
          ...organizations.map((org) => ({
            value: String(org.id),
            label: `${org.name} (${allDevices.filter((device) => String(device.organization_id) === String(org.id)).length})`,
          })),
        ],
      });
    }
    controls.push({
      key: "channel",
      label: "Channel",
      value: channelFilter,
      onChange: setChannelFilter,
      options: [
        { value: "all", label: `All channels (${organizationDevices.length})` },
        {
          value: "unassigned",
          label: `On no channel (${organizationDevices.filter((device) => !(device.channels || []).length).length})`,
        },
        ...channels.map((channel) => ({
          value: channel.id,
          label:
            isPlatformAdmin && orgFilter === "all" && channel.organizationName
              ? `${channel.organizationName} / ${channel.name}`
              : channel.name,
        })),
      ],
    });
    return controls;
  }, [allDevices, channelFilter, channels, isPlatformAdmin, orgFilter, organizationDevices, organizations]);

  useEffect(() => {
    setChannelFilter("all");
  }, [orgFilter]);

  return { search, setSearch, kind, setKind, kindCounts, devices, filterControls };
}
