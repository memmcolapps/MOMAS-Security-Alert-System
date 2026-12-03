import { Plus } from "lucide-react";
import { RuleCard } from "./RuleCard";
import { newRule } from "./zone-model";

/** "Radios to watch": one card per rule, each with its own alarm steps. */
export function RulesSection({ rules, setRules, focusRule, setFocusKey, index, targets, verdictByKey, updateRule, toggleTarget }) {
  return (
    <section>
      <h2 className="mb-2 text-[10px] font-bold uppercase tracking-wide text-neutral-500">Radios to watch</h2>
      <div className="space-y-2">
        {rules.map((rule) => (
          <RuleCard
            focused={focusRule?.key === rule.key}
            index={index}
            key={rule.key}
            onChange={(patch) => updateRule(rule.key, patch)}
            onFocus={() => setFocusKey(rule.key)}
            onRemove={() => setRules((current) => current.filter((item) => item.key !== rule.key))}
            onToggle={(type, id) => toggleTarget(rule.key, type, id)}
            removable={rules.length > 1}
            rule={rule}
            targets={targets}
            verdict={verdictByKey.get(rule.key)}
          />
        ))}
      </div>
      <button
        className="mt-2 inline-flex w-full items-center justify-center gap-1.5 rounded-md border border-dashed border-white/15 px-3 py-2 text-[10px] font-bold text-neutral-400 hover:border-white/30 hover:text-neutral-200"
        onClick={() => {
          const rule = newRule();
          setRules((current) => [...current, rule]);
          setFocusKey(rule.key);
        }}
        type="button"
      >
        <Plus size={12} /> Add radios with a different alarm
      </button>
      <p className="mt-1.5 text-[9px] text-neutral-600">Tip: click radios on the map to add or remove them.</p>
    </section>
  );
}
