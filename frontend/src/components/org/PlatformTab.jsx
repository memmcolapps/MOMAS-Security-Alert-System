import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback } from "react";
import { getOrganization } from "../../lib/api";
import { DangerZone } from "./platform/DangerZone";
import { OverviewSection } from "./platform/OverviewSection";
import { PromotePanel } from "./platform/PromotePanel";
import { RadioSection } from "./platform/RadioSection";

// The platform's own controls for one organization: who it is and what it may
// see, its place on the radio network, its seats and online watcher, and the
// irreversible acts. Everything the organization arranges for itself - radios,
// channels, units, people - lives in the tabs it shares with its own admins.
export function PlatformTab({ orgId, devices = [] }) {
  const queryClient = useQueryClient();
  const orgQuery = useQuery({
    queryKey: ["organization", orgId],
    queryFn: () => getOrganization(orgId),
    enabled: Number.isFinite(orgId),
  });
  // Drafts are kept per section; nothing here switches tabs under them, so the
  // dirty flag only needs somewhere to go.
  const noteDirty = useCallback(() => {}, []);
  const refresh = () => {
    queryClient.invalidateQueries({ queryKey: ["organization", orgId] });
    queryClient.invalidateQueries({ queryKey: ["organizations"] });
    queryClient.invalidateQueries({ queryKey: ["org-admin", orgId] });
    queryClient.invalidateQueries({ queryKey: ["me"] });
  };

  if (orgQuery.isLoading) {
    return (
      <div className="space-y-5">
        {[0, 1, 2].map((key) => <div key={key} className="glass-panel h-40 animate-pulse rounded-lg" />)}
      </div>
    );
  }
  if (orgQuery.error) return <p className="text-xs text-ops-red">{orgQuery.error.message}</p>;
  const organization = orgQuery.data?.organization;
  if (!organization) return <p className="text-xs text-neutral-500">This organization could not be found.</p>;

  return (
    <section className="space-y-5">
      {organization.status === "discovered" ? <PromotePanel organization={organization} /> : null}
      <OverviewSection organization={organization} onSaved={refresh} onDirtyChange={noteDirty} />
      <RadioSection organization={organization} devices={devices} onSaved={refresh} onDirtyChange={noteDirty} />
      <DangerZone organization={organization} />
    </section>
  );
}
