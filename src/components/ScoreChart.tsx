"use client";

import { useMemo } from "react";
import { BarChart3 } from "lucide-react";
import type { ClassificationSummary } from "@/lib/types";

interface ScoreChartProps {
  summary?: ClassificationSummary;
  submitted: number;
  processed: number;
  successful?: number;
  confirmed?: number;
  failed?: number;
  onFilterSelect?: (tier: "all" | "organizers" | "hybrid" | "agencies" | "dead") => void;
}

export function ScoreChart({ summary, submitted, processed, successful, confirmed, failed, onFilterSelect }: ScoreChartProps) {
  const total = summary?.scoreBands.reduce((sum, count) => sum + count, 0) ?? 0;
  const jobCounts = [
    { label: "Submitted", count: submitted },
    { label: "Processed", count: processed },
    { label: "Succeeded", count: successful },
    { label: "Confirmed", count: confirmed },
    { label: "Failed or unavailable", count: failed },
  ];
  const buckets = useMemo(() => {
    if (!summary) return [];
    const defs = [
      {
        label: "80–100",
        sub: "Strong Org",
        tier: "organizers" as const,
        count: summary.scoreBands[0],
        bar: "from-emerald-400 to-cyan-400",
        text: "text-emerald-300",
      },
      {
        label: "70–79",
        sub: "Likely Org",
        tier: "organizers" as const,
        count: summary.scoreBands[1],
        bar: "from-emerald-500/80 to-teal-400/80",
        text: "text-emerald-300/90",
      },
      {
        label: "50–69",
        sub: "Hybrid / Review",
        tier: "hybrid" as const,
        count: summary.scoreBands[2],
        bar: "from-amber-400 to-orange-400",
        text: "text-amber-200",
      },
      {
        label: "20–49",
        sub: "Agency / Supp.",
        tier: "agencies" as const,
        count: summary.scoreBands[3],
        bar: "from-slate-400 to-slate-500",
        text: "text-slate-300",
      },
      {
        label: "0–19",
        sub: "Not organiser",
        tier: "dead" as const,
        count: summary.scoreBands[4],
        bar: "from-rose-400 to-rose-600",
        text: "text-rose-300",
      },
    ];
    const max = Math.max(1, ...defs.map((d) => d.count));
    return defs.map((d) => ({
      ...d,
      pct: Math.round((d.count / Math.max(total, 1)) * 100),
      widthPct: d.count > 0 ? Math.max(6, Math.round((d.count / max) * 100)) : 0,
    }));
  }, [summary, total]);

  return (
    <section className="glass-card animate-float-in shrink-0 rounded-2xl px-4 py-3.5" aria-label="Screening job summary">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <BarChart3 className="h-3.5 w-3.5 text-accent" aria-hidden="true" />
          <h3 className="text-[11px] font-semibold uppercase tracking-[0.06em] text-ink-muted">
            {summary ? "Score Distribution" : "Job Summary"}
          </h3>
        </div>
        <div className="flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-ink-dim">
          <span>Full job{summary && " · " + total.toLocaleString() + " scored business results"}</span>
          {summary && jobCounts.filter(({ label, count }) => label !== "Confirmed" && count !== undefined).map(({ label, count }) => (
            <span key={label}>{label} <strong className="text-ink">{count?.toLocaleString()}</strong></span>
          ))}
        </div>
      </div>
      <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-5">
        {!summary && jobCounts.map(({ label, count }) => (
          <div key={label} className="rounded-xl border border-border-subtle bg-canvas/45 px-3 py-2">
            <div className="text-[11px] text-ink-muted">{label}</div>
            <div className="mt-1 font-mono text-sm font-semibold tabular-nums text-ink">{count?.toLocaleString() ?? "—"}</div>
          </div>
        ))}
        {buckets.map((bucket) => (
          <button key={bucket.label} type="button" onClick={() => onFilterSelect?.(bucket.tier)}
            className="btn-tactile rounded-xl border border-border-subtle bg-canvas/45 px-3 py-2 text-left hover:border-border hover:bg-surface-elevated/80">
            <div className="flex items-baseline justify-between gap-2">
              <span className="font-mono text-[11px] font-semibold text-ink tabular-nums">{bucket.label}</span>
              <span className={"font-mono text-sm font-semibold tabular-nums " + bucket.text}>{bucket.count.toLocaleString()}</span>
            </div>
            <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-surface-elevated">
              <div className={"h-full origin-left rounded-full bg-gradient-to-r " + bucket.bar} style={{ width: bucket.widthPct + "%" }} />
            </div>
            <div className="mt-1 flex items-center justify-between text-[10px] text-ink-dim">
              <span>{bucket.sub}</span><span className="font-mono tabular-nums">{bucket.pct}%</span>
            </div>
          </button>
        ))}
      </div>
    </section>
  );
}
