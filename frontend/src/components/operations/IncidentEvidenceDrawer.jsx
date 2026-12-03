import { Download, ExternalLink, FileSearch, RefreshCw, X } from "lucide-react";
import { getIncidentReport } from "../../lib/api";
import { safeUrl } from "../../lib/domain";
import { relativeDay } from "../../lib/format";
import { Button } from "../ui";

async function downloadIncidentReport(incidentId) {
  const result = await getIncidentReport(incidentId);
  const blob = new Blob([result.markdown || ""], { type: "text/markdown;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = `incident-${incidentId}-intelligence-report.md`;
  anchor.click();
  URL.revokeObjectURL(url);
}

function sourceLabel(item) {
  return [item.source_type, item.source].filter(Boolean).join(" / ") || "Unknown source";
}

function shortText(value, max = 190) {
  const text = String(value || "").trim();
  if (text.length <= max) return text;
  return `${text.slice(0, max)}...`;
}

function EvidenceScore({ value }) {
  const score = Number(value || 0);
  const color = score >= 75 ? "text-ops-green" : score >= 55 ? "text-yellow-300" : "text-orange-300";
  return <span className={`font-black ${color}`}>{score || "-"}%</span>;
}


/** An incident's linked evidence, its confidence, and a report download. */
export function IncidentEvidenceDrawer({ incident, evidence, loading, onClose }) {
  return (
    <section className="glass-panel absolute bottom-3 left-3 top-16 z-[1002] flex w-[380px] max-w-[calc(100vw-32px)] flex-col rounded-lg">
      <div className="border-b border-white/10 p-3.5">
        <div className="mb-2 flex items-start gap-2">
          <FileSearch size={15} className="mt-0.5 shrink-0 text-ops-red" />
          <div className="min-w-0 flex-1">
            <h2 className="line-clamp-2 text-xs font-bold text-neutral-100">{incident.title || "Incident evidence"}</h2>
            <p className="mt-1 text-[10px] text-neutral-500">
              Incident #{incident.id} · {[incident.location, incident.state].filter(Boolean).join(", ") || "Nigeria"}
            </p>
          </div>
          <button className="rounded p-1 text-neutral-500 hover:text-neutral-100" onClick={onClose}>
            <X size={14} />
          </button>
        </div>
        <Button
          variant="outline"
          tone="red"
          size="xs"
          className="mb-3"
          onClick={() => downloadIncidentReport(incident.id)}
        >
          <Download size={12} /> Download report
        </Button>

        <div className="grid grid-cols-3 gap-2 text-center">
          <div className="rounded border border-white/10 bg-black/25 p-2">
            <div className="text-base font-black text-ops-red">{evidence.length}</div>
            <div className="text-[8px] uppercase tracking-wide text-neutral-600">Evidence</div>
          </div>
          <div className="rounded border border-white/10 bg-black/25 p-2">
            <div className="text-base"><EvidenceScore value={incident.confidence_score} /></div>
            <div className="text-[8px] uppercase tracking-wide text-neutral-600">Confidence</div>
          </div>
          <div className="rounded border border-white/10 bg-black/25 p-2">
            <div className="text-base font-black text-neutral-200">{incident.report_count || 1}</div>
            <div className="text-[8px] uppercase tracking-wide text-neutral-600">Reports</div>
          </div>
        </div>

        {incident.confidence_reason ? (
          <p className="mt-3 rounded border border-white/10 bg-black/25 p-2 text-[10px] leading-relaxed text-neutral-400">
            {incident.confidence_reason}
          </p>
        ) : null}
      </div>

      <div className="flex-1 overflow-y-auto p-3.5">
        {loading ? (
          <div className="flex h-24 items-center justify-center gap-2 text-xs text-neutral-500">
            <RefreshCw size={14} className="animate-spin" /> Loading evidence...
          </div>
        ) : evidence.length ? (
          evidence.map((item) => (
            <article className="mb-3 rounded border border-white/10 bg-black/25 p-3" key={item.id}>
              <div className="mb-1 flex items-start gap-2">
                <span className="rounded border border-white/10 bg-white/5 px-1.5 py-0.5 text-[9px] font-bold text-neutral-400">
                  {item.status}
                </span>
                <h3 className="line-clamp-2 flex-1 text-[11px] font-bold leading-snug text-neutral-200">
                  {item.title || "Untitled evidence"}
                </h3>
              </div>
              <div className="flex items-center gap-2 text-[10px] text-neutral-500">
                <span className="min-w-0 flex-1 truncate">{sourceLabel(item)}</span>
                <EvidenceScore value={item.confidence_score} />
              </div>
              {item.confidence_reason ? (
                <p className="mt-2 text-[10px] leading-relaxed text-neutral-500">{item.confidence_reason}</p>
              ) : null}
              {item.description || item.content_text ? (
                <p className="mt-2 text-[10px] leading-relaxed text-neutral-400">
                  {shortText(item.description || item.content_text)}
                </p>
              ) : null}
              <div className="mt-2 flex items-center justify-between text-[10px] text-neutral-600">
                <span>{item.published_at ? relativeDay(item.published_at) : "No publish date"}</span>
                {safeUrl(item.source_url) ? (
                  <a className="inline-flex items-center gap-1 text-ops-red hover:text-ops-red-300" href={safeUrl(item.source_url)} target="_blank" rel="noreferrer">
                    Source <ExternalLink size={11} />
                  </a>
                ) : null}
              </div>
            </article>
          ))
        ) : (
          <div className="flex h-56 flex-col items-center justify-center text-center text-xs text-neutral-600">
            <FileSearch size={28} className="mb-2" />
            No linked evidence yet. New OSINT links will appear here.
          </div>
        )}
      </div>
    </section>
  );
}
