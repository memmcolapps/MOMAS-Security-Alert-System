import { Check, Search } from "lucide-react";
import { useMemo, useState } from "react";
import { useTeammates } from "../../lib/team-session";
import { SegmentedControl, SectionLabel, Skeleton } from "../ui";

/**
 * Who to share with: everyone, the team, or picked people.
 * `value` is { audience: "org" | "team" | "people", people: number[] }.
 */
export function AudiencePicker({ value, onChange }) {
  const teammates = useTeammates();
  const data = teammates.data;
  const people = useMemo(() => data?.people || [], [data]);
  const [query, setQuery] = useState("");
  const picked = new Set(value.people.map(Number));

  const options = [
    { value: "org", label: data?.platform ? "All staff" : "Whole org" },
    ...(data?.team ? [{ value: "team", label: "My team" }] : []),
    { value: "people", label: "Pick people" },
  ];

  const shown = useMemo(() => {
    const term = query.trim().toLowerCase();
    const list = term ? people.filter((person) => `${person.name} ${person.unit_name || ""}`.toLowerCase().includes(term)) : people;
    // Teammates first: they are who most shares are for.
    return [...list].sort((a, b) => Number(b.same_team) - Number(a.same_team));
  }, [people, query]);

  function toggle(id) {
    const next = new Set(picked);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    onChange({ ...value, people: [...next] });
  }

  const teamCount = people.filter((person) => person.same_team).length;
  const summary =
    value.audience === "org"
      ? `${people.length} ${people.length === 1 ? "person" : "people"}`
      : value.audience === "team"
        ? `${teamCount} ${teamCount === 1 ? "person" : "people"}`
        : `${picked.size} picked`;

  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-2">
        <SectionLabel>Share with</SectionLabel>
        {data ? <span className="text-[10px] tabular-nums text-neutral-500">{summary}</span> : null}
      </div>
      <SegmentedControl
        label="Share with"
        className="w-full [&>button]:flex-1"
        options={options}
        value={value.audience}
        onChange={(audience) => onChange({ ...value, audience })}
      />
      {value.audience === "people" ? (
        <div className="flex flex-col gap-1.5">
          <div className="relative">
            <Search size={13} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-neutral-500" />
            <input
              aria-label="Find a teammate"
              className="field-input pl-8"
              placeholder="Find a teammate"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
          </div>
          <div className="max-h-48 overflow-y-auto rounded-md border border-white/10">
            {teammates.isLoading ? (
              <div className="flex flex-col gap-2 p-2">
                <Skeleton className="h-6" />
                <Skeleton className="h-6" />
                <Skeleton className="h-6" />
              </div>
            ) : shown.length ? (
              shown.map((person) => {
                const on = picked.has(Number(person.id));
                return (
                  <button
                    key={person.id}
                    type="button"
                    onClick={() => toggle(Number(person.id))}
                    aria-pressed={on}
                    className="flex w-full items-center gap-2.5 border-b border-white/5 px-2.5 py-2 text-left last:border-0 hover:bg-white/[0.04]"
                  >
                    <span
                      className={`flex h-4 w-4 shrink-0 items-center justify-center rounded border ${
                        on ? "border-ops-red bg-ops-red text-black" : "border-white/25"
                      }`}
                    >
                      {on ? <Check size={11} strokeWidth={3} /> : null}
                    </span>
                    <span className="min-w-0 flex-1 truncate text-[12px] text-neutral-200">{person.name}</span>
                    {person.unit_name ? <span className="shrink-0 truncate text-[10px] text-neutral-500">{person.unit_name}</span> : null}
                  </button>
                );
              })
            ) : (
              <p className="px-3 py-4 text-center text-[11px] text-neutral-500">
                {people.length ? "Nobody matches that name." : "Nobody else is in your organization yet."}
              </p>
            )}
          </div>
        </div>
      ) : null}
    </div>
  );
}

/** The request fields for an AudiencePicker value. */
export function audiencePayload(value) {
  return { audience: value.audience, recipient_ids: value.audience === "people" ? value.people : [] };
}

export function audienceReady(value) {
  return value.audience !== "people" || value.people.length > 0;
}
