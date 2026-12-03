import { useMutation } from "@tanstack/react-query";
import { Save } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { updateOrganizationAccess } from "../../../lib/api";
import { MODULES, MODULE_OPTIONS } from "../../../lib/modules";
import { NIGERIAN_STATES } from "../../../lib/domain";
import { Field } from "../../ui";
import { usePlatformTier } from "./use-platform-tier";
import { SaveRow } from "./SaveRow";

// Identity, status and intelligence access in one place - they were split
// across two tabs called "Access" and "Settings" for four fields.
export function OverviewSection({ organization, onSaved, onDirtyChange }) {
  const { canWrite } = usePlatformTier();
  const initial = useMemo(
    () => ({
      name: organization.name,
      status: organization.status,
      all_states: Boolean(organization.all_states),
      states: organization.states || [],
      modules: organization.modules?.length ? [...organization.modules].sort() : [...MODULES].sort(),
    }),
    [organization],
  );
  const [draft, setDraft] = useState(initial);

  // States are compared as a set. The API returns them alphabetically, the
  // checkboxes collect them in the order they were clicked, and comparing those
  // two as JSON left the form claiming unsaved changes after a clean save.
  const changed = (next) =>
    next.name !== initial.name ||
    next.status !== initial.status ||
    Boolean(next.all_states) !== initial.all_states ||
    [...(next.states || [])].sort().join("|") !==
      [...initial.states].sort().join("|") ||
    [...(next.modules || [])].sort().join("|") !== initial.modules.join("|");

  const edit = (next) => {
    setDraft(next);
    onDirtyChange(changed(next));
  };

  useEffect(() => {
    setDraft(initial);
    onDirtyChange(false);
  }, [initial, onDirtyChange]);

  const mutation = useMutation({
    mutationFn: (payload) => updateOrganizationAccess(organization.id, payload),
    onSuccess: onSaved,
  });
  const dirty = changed(draft);

  return (
    <section className="space-y-5">
      <div className="glass-panel rounded-lg p-5">
        <h2 className="mb-4 text-[13px] font-bold text-ops-red">Organization</h2>
        <div className="grid gap-3 md:grid-cols-2">
          <Field label="Name">
            <input
              className="field-input"
              value={draft.name}
              onChange={(event) => edit({ ...draft, name: event.target.value })}
            />
          </Field>
          <Field label="Status">
            <select
              className="field-input"
              value={draft.status}
              onChange={(event) =>
                edit({ ...draft, status: event.target.value })
              }
            >
              <option value="active">Active</option>
              <option value="suspended">Suspended</option>
            </select>
          </Field>
        </div>
        <p className="text-[11px] text-neutral-500">
          Suspending keeps everything intact and blocks the organization from using
          the platform. Slug{" "}
          <span className="font-mono text-neutral-400">
            {organization.slug}
          </span>{" "}
          is fixed once created.
        </p>

        <h3 className="mb-1 mt-5 text-[12px] font-bold text-ops-red">
          Intelligence access
        </h3>
        <p className="mb-3 text-[11px] text-neutral-500">
          Which Nigerian states this organization sees in the operations console.
        </p>
        <StatePicker value={draft} onChange={edit} />

        <h3 className="mb-1 mt-5 text-[12px] font-bold text-ops-red">Available modules</h3>
        <p className="mb-3 text-[11px] text-neutral-500">Choose which modules this organization can open. At least one must remain enabled.</p>
        <div className="flex flex-wrap gap-2">
          {MODULE_OPTIONS.map(([value, label]) => {
            const checked = draft.modules.includes(value);
            return (
              <label key={value} className={`inline-flex items-center gap-2 rounded-md border px-3 py-2 text-xs ${checked ? "border-ops-red/50 bg-ops-red/10 text-neutral-100" : "border-white/10 bg-white/[0.02] text-neutral-400"}`}>
                <input
                  type="checkbox"
                 
                  checked={checked}
                  disabled={checked && draft.modules.length === 1}
                  onChange={() => edit({
                    ...draft,
                    modules: checked
                      ? draft.modules.filter((module) => module !== value)
                      : [...draft.modules, value],
                  })}
                />
                {label}
              </label>
            );
          })}
        </div>

        <SaveRow
          mutation={mutation}
          dirty={dirty}
          onSave={() => mutation.mutate(draft)}
          label="Save organization"
          allowed={canWrite}
          deniedNote="Your role can view this organization but not change it."
        />
      </div>

    </section>
  );
}

function StatePicker({ value, onChange }) {
  const states = value.states || [];
  const toggleState = (state) => {
    const next = states.includes(state)
      ? states.filter((item) => item !== state)
      : [...states, state];
    onChange({ ...value, states: next, all_states: false });
  };
  return (
    <div>
      <label className="mb-3 flex items-center gap-2 text-xs text-neutral-300">
        <input
          type="checkbox"
          checked={Boolean(value.all_states)}
          onChange={(event) =>
            onChange({ ...value, all_states: event.target.checked })
          }
        />
        All states
      </label>
      {!value.all_states ? (
        <div className="grid max-h-52 grid-cols-2 gap-2 overflow-y-auto rounded border border-white/10 bg-white/[0.03] p-3 md:grid-cols-3">
          {NIGERIAN_STATES.map((state) => (
            <label
              className="flex items-center gap-2 text-[11px] text-neutral-400"
              key={state}
            >
              <input
                type="checkbox"
                checked={states.includes(state)}
                onChange={() => toggleState(state)}
              />
              {state}
            </label>
          ))}
        </div>
      ) : null}
    </div>
  );
}
