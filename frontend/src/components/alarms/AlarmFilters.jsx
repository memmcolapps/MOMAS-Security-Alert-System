import { Search } from "lucide-react";
import { FILTERS, SORTS } from "./alarm-model";

/** Search, date range, status filter with counts, and sort. */
export function AlarmFilters({ search, onSearch, from, onFrom, to, onTo, filter, onFilter, counts, sort, onSort }) {
  return (
    <section className="glass-panel mb-4 rounded-lg p-3">
      <div className="grid grid-cols-1 items-center gap-2 sm:grid-cols-[minmax(240px,1fr)_150px_auto_150px]">
        <label className="relative">
          <Search size={13} className="absolute left-3 top-1/2 -translate-y-1/2 text-neutral-600" />
          <input className="field-input pl-9" value={search} onChange={(event) => onSearch(event.target.value)} placeholder="Search device, operator, or group" />
        </label>
        <label className="w-full shrink-0 sm:w-[150px]">
          <span className="mb-1 block text-[8px] font-bold uppercase tracking-wide text-neutral-700 sm:hidden">From</span>
          <input className="field-input" type="date" value={from} onChange={(event) => onFrom(event.target.value)} aria-label="From date" />
        </label>
        <span className="text-[10px] text-neutral-600">to</span>
        <label className="w-full shrink-0 sm:w-[150px]">
          <span className="mb-1 block text-[8px] font-bold uppercase tracking-wide text-neutral-700 sm:hidden">To</span>
          <input className="field-input" type="date" value={to} onChange={(event) => onTo(event.target.value)} aria-label="To date" />
        </label>
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-1.5">
        {FILTERS.map(([key, label]) => (
          <button
            className={`rounded-md border px-3 py-1.5 text-[10px] font-bold ${
              filter === key ? "border-ops-red-400 bg-ops-red/15 text-ops-red-300" : "border-white/10 text-neutral-500 hover:text-neutral-200"
            }`}
            key={key}
            onClick={() => onFilter(key)}
          >
            {label} <span className="ml-1 text-[9px] opacity-60">{counts[key] ?? 0}</span>
          </button>
        ))}
        <label className="ml-auto flex items-center gap-2 text-[9px] font-bold uppercase tracking-wide text-neutral-600">
          Sort
          <select className="field-input w-[130px] py-1 text-[10px]" value={sort} onChange={(event) => onSort(event.target.value)}>
            {SORTS.map(([key, label]) => (
              <option key={key} value={key}>{label}</option>
            ))}
          </select>
        </label>
      </div>
    </section>
  );
}
