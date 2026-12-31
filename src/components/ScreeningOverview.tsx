"use client";

import { useEffect, useMemo, useState } from "react";
import {
  Check,
  ChevronRight,
  Download,
  FileText,
  Info,
  Loader2,
  Search,
  Trash2,
} from "lucide-react";
import { classificationDecision, isFailedOrBlockedRow } from "@/lib/row-helpers";
import type { BatchJob } from "@/lib/types";

interface ScreeningOverviewProps {
  batches: BatchJob[];
  serverManaged?: boolean;
  submissionUsage?: { daily: number; monthly: number } | null;
  onOpenBatch: (batchId: string) => void;
  onOpenDirectory: (filter?: "all" | "organizers" | "hybrid" | "agencies" | "not_organiser" | "insufficient" | "dead" | "blocked") => void;
  onDeleteBatch: (batchId: string) => void;
  onDeleteBatches: (batchIds: string[]) => void;
  onExportBatches: (batchIds: string[]) => void;
  onClearAllData: () => void;
  onNewJob: () => void;
}

function formatShortDate(iso: string): string {
  try {
    return new Date(iso).toLocaleDateString("en-GB", {
      day: "numeric",
      month: "short",
    });
  } catch {
    return "";
  }
}

export function ScreeningOverview({
  batches,
  serverManaged = false,
  submissionUsage = null,
  onOpenBatch,
  onOpenDirectory,
  onDeleteBatch,
  onDeleteBatches,
  onExportBatches,
  onClearAllData,
  onNewJob,
}: ScreeningOverviewProps) {
  const [query, setQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<string>("all");
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());

  useEffect(() => {
    const available = new Set(batches.map((batch) => batch.id));
    setSelectedIds((previous) => {
      if ([...previous].every((id) => available.has(id))) return previous;
      return new Set([...previous].filter((id) => available.has(id)));
    });
  }, [batches]);

  const totals = useMemo(() => {
    let confirmed = 0;
    let needsReview = 0;
    let notOrganiser = 0;
    let failed = 0;
    let insufficient = 0;
    let dailyUsed = 0;
    let monthlyUsed = 0;
    let upcomingEvents = 0;

    const now = new Date();
    const todayKey = now.toISOString().slice(0, 10);
    const monthKey = now.toISOString().slice(0, 7);

    for (const b of batches) {
      const bDate = (b.createdAt || "").slice(0, 10);
      const bMonth = (b.createdAt || "").slice(0, 7);
      if (bDate === todayKey) dailyUsed += b.remote ? b.totalUrls : b.processedCount;
      if (bMonth === monthKey) monthlyUsed += b.remote ? b.totalUrls : b.processedCount;

      if (b.remote) {
        confirmed += b.organizerCount || 0;
        needsReview += b.hybridCount || 0;
        failed += b.failedResultCount || 0;
        notOrganiser += (b.agencyCount || 0) + (b.lowScoreCount || 0);
        insufficient += b.insufficientCount ?? b.classificationSummary?.insufficient ?? 0;
        upcomingEvents += b.upcomingEventsCount || 0;
        continue;
      }

      for (const r of b.results) {
        const decision = classificationDecision(r);
        if (decision === "CONFIRMED_ORGANISER") confirmed++;
        else if (decision === "NEEDS_REVIEW") needsReview++;
        else if (decision === "NOT_ORGANISER") notOrganiser++;
        else if (decision === "INSUFFICIENT_EVIDENCE") insufficient++;
        else if (isFailedOrBlockedRow(r) || r.status === "dead") failed++;
        if (r.upcomingEvents && r.upcomingEvents.length > 0) {
          upcomingEvents += r.upcomingEvents.length;
        }
      }
    }

    const total = confirmed + needsReview + notOrganiser + failed + insufficient;
    return {
      total,
      confirmed,
      needsReview,
      notOrganiser,
      failed,
      insufficient,
      dailyUsed: serverManaged && submissionUsage ? submissionUsage.daily : dailyUsed,
      monthlyUsed: serverManaged && submissionUsage ? submissionUsage.monthly : monthlyUsed,
      upcomingEvents,
    };
  }, [batches, serverManaged, submissionUsage]);

  const radius = 56;
  const circumference = 2 * Math.PI * radius;
  const safeTotal = Math.max(totals.total, 1);
  const segs = [
    { key: "confirmed", value: totals.confirmed, color: "#34d399" },
    { key: "insufficient", value: totals.insufficient, color: "#94a3b8" },
    { key: "review", value: totals.needsReview, color: "#f59e0b" },
    { key: "failed", value: totals.failed, color: "#f87171" },
    { key: "not", value: totals.notOrganiser, color: "#64748b" },
  ];
  let cumulative = 0;

  const filteredBatches = useMemo(() => {
    const q = query.trim().toLowerCase();
    return batches.filter((b) => {
      const hasFailures = b.results.some((r) => isFailedOrBlockedRow(r));
      const statusTag =
        b.status === "running"
          ? "running"
          : b.status === "paused"
          ? "paused"
          : hasFailures
          ? "failures"
          : "complete";

      if (statusFilter !== "all" && statusFilter !== statusTag) return false;
      if (!q) return true;
      return b.name.toLowerCase().includes(q);
    });
  }, [batches, query, statusFilter]);

  const visibleIds = filteredBatches.map((b) => b.id);
  const selectedVisibleCount = visibleIds.filter((id) => selectedIds.has(id)).length;
  const allVisibleSelected =
    visibleIds.length > 0 && selectedVisibleCount === visibleIds.length;
  const selectedList = Array.from(selectedIds).filter((id) =>
    batches.some((b) => b.id === id)
  );

  function toggleOne(id: string) {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function toggleAllVisible() {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (allVisibleSelected) {
        visibleIds.forEach((id) => next.delete(id));
      } else {
        visibleIds.forEach((id) => next.add(id));
      }
      return next;
    });
  }

  function handleBulkDelete() {
    if (selectedList.length === 0) return;
    onDeleteBatches(selectedList);
  }

  function handleBulkExport() {
    if (selectedList.length === 0) return;
    onExportBatches(selectedList);
  }

  const activeJobs = batches.filter((b) => b.status === "running").length;

  return (
    <div className="space-y-5 animate-float-in">
      {/* 2-Column Overview Cards */}
      <div className="grid gap-4 lg:grid-cols-12">
        <section className="wb-card animate-float-in stagger-1 flex flex-col justify-between rounded-2xl p-6 lg:col-span-8">
          <div className="flex flex-col items-start gap-7 sm:flex-row sm:items-center">
            <div className="relative h-36 w-36 shrink-0">
              <svg viewBox="0 0 140 140" className="h-full w-full -rotate-90" aria-hidden="true">
                <circle
                  cx="70"
                  cy="70"
                  r={radius}
                  fill="none"
                  stroke="var(--wb-elevated)"
                  strokeWidth="12"
                />
                {totals.total > 0 &&
                  segs.map((seg) => {
                    if (seg.value === 0) return null;
                    const frac = seg.value / safeTotal;
                    const dashLen = frac * circumference;
                    const dashOffset = -cumulative * circumference;
                    cumulative += frac;
                    return (
                      <circle
                        key={seg.key}
                        cx="70"
                        cy="70"
                        r={radius}
                        fill="none"
                        stroke={seg.color}
                        strokeWidth="12"
                        strokeDasharray={`${dashLen} ${circumference}`}
                        strokeDashoffset={dashOffset}
                        strokeLinecap="butt"
                        className="wb-donut-seg"
                      />
                    );
                  })}
              </svg>
              <div className="absolute inset-0 flex flex-col items-center justify-center text-center">
                <span className="text-3xl font-bold tracking-tight text-ink tabular-nums">
                  {totals.total.toLocaleString()}
                </span>
                <span className="text-[11px] text-ink-dim">processed</span>
              </div>
            </div>

            <div className="w-full flex-1">
              <h2 className="text-base font-semibold text-ink">Screening outcomes</h2>
              <p className="text-xs text-ink-dim">
                Current workspace · {batches.length} {batches.length === 1 ? "job" : "jobs"}
              </p>

              <div className="mt-5 grid grid-cols-2 gap-x-8 gap-y-4">
                <button
                  type="button"
                  onClick={() => onOpenDirectory("organizers")}
                  className="btn-tactile group text-left"
                >
                  <div className="flex items-center gap-2 text-xs text-ink-muted">
                    <span className="h-2 w-2 rounded-full bg-emerald-400" />
                    Confirmed
                  </div>
                  <div className="mt-1 text-2xl font-bold text-ink tabular-nums transition-colors group-hover:text-emerald-400">
                    {totals.confirmed.toLocaleString()}
                  </div>
                </button>

                <button
                  type="button"
                  onClick={() => onOpenDirectory("hybrid")}
                  className="btn-tactile group text-left"
                >
                  <div className="flex items-center gap-2 text-xs text-ink-muted">
                    <span className="h-2 w-2 rounded-full bg-amber-400" />
                    Needs review
                  </div>
                  <div className="mt-1 text-2xl font-bold text-ink tabular-nums transition-colors group-hover:text-amber-300">
                    {totals.needsReview.toLocaleString()}
                  </div>
                </button>

                <button
                  type="button"
                  onClick={() => onOpenDirectory("not_organiser")}
                  className="btn-tactile group text-left"
                >
                  <div className="flex items-center gap-2 text-xs text-ink-muted">
                    <span className="h-2 w-2 rounded-full bg-slate-500" />
                    Not organiser
                  </div>
                  <div className="mt-1 text-2xl font-bold text-ink tabular-nums transition-colors group-hover:text-slate-300">
                    {totals.notOrganiser.toLocaleString()}
                  </div>
                </button>

                <button
                  type="button"
                  onClick={() => onOpenDirectory("blocked")}
                  className="btn-tactile group text-left"
                >
                  <div className="flex items-center gap-2 text-xs text-ink-muted">
                    <span className="h-2 w-2 rounded-full bg-rose-400" />
                    Failed
                  </div>
                  <div className="mt-1 text-2xl font-bold text-ink tabular-nums transition-colors group-hover:text-rose-300">
                    {totals.failed.toLocaleString()}
                  </div>
                </button>
                <button type="button" onClick={() => onOpenDirectory("insufficient")} className="btn-tactile group text-left">
                  <div className="flex items-center gap-2 text-xs text-ink-muted">
                    <span className="h-2 w-2 rounded-full bg-slate-400" />
                    Insufficient evidence
                  </div>
                  <div className="mt-1 text-2xl font-bold text-ink tabular-nums">{totals.insufficient.toLocaleString()}</div>
                </button>
              </div>
            </div>
          </div>
        </section>

        <section className="wb-card animate-float-in stagger-2 flex flex-col justify-between rounded-2xl p-6 lg:col-span-4">
          <div>
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-sm font-semibold text-ink">Workspace activity</h2>
              <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-500/25 bg-emerald-500/10 px-2.5 py-0.5 text-[11px] font-medium text-emerald-400">
                <span className="wb-pulse-dot h-1.5 w-1.5 rounded-full bg-emerald-400" aria-hidden="true" />
                Active
              </span>
            </div>

            <div className="mt-6 flex items-end gap-2">
              <div className="text-4xl font-semibold tracking-tight text-ink tabular-nums">
                {totals.dailyUsed.toLocaleString()}
              </div>
              <div className="pb-1 text-xs text-ink-muted">{serverManaged ? "URLs submitted today" : "URLs processed today"}</div>
            </div>

            <div className="mt-5 flex items-center justify-between border-t border-border-subtle pt-4 text-xs">
              <span className="text-ink-muted">{serverManaged ? "Submitted this month" : "Processed this month"}</span>
              <strong className="font-mono font-semibold text-ink tabular-nums">{totals.monthlyUsed.toLocaleString()}</strong>
            </div>
          </div>

          <div className="mt-4 flex items-center gap-1.5 text-[11px] text-ink-dim">
            <Info className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span>{serverManaged ? "No submission cap. Counts follow UTC calendar periods; worker pacing still applies." : "Worker request pacing still applies."}</span>
          </div>
        </section>
      </div>

      {/* Job Queue Table Card */}
      <section className="wb-card animate-float-in stagger-3 overflow-hidden rounded-2xl">
        <div className="flex flex-wrap items-start justify-between gap-3 px-6 pb-4 pt-5">
          <div>
            <h2 className="text-lg font-semibold text-ink">Job queue</h2>
            <p className="text-xs text-ink-dim">
              Select individual jobs or all jobs to bulk export CSV or delete.
            </p>
          </div>
          <span className="font-mono text-[10px] font-semibold uppercase tracking-wider text-ink-dim">
            {batches.length.toLocaleString()} {batches.length === 1 ? "job" : "jobs"}
          </span>
        </div>

        {/* Search / Filter / Bulk Action Bar */}
        <div className="flex flex-wrap items-center justify-between gap-3 px-6 pb-4">
          <div className="flex flex-wrap items-center gap-2.5">
            <div className="relative w-64">
              <Search className="pointer-events-none absolute left-3 top-2.5 h-3.5 w-3.5 text-ink-dim" aria-hidden="true" />
              <input
                type="text"
                name="jobSearch"
                aria-label="Search screening jobs"
                autoComplete="off"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search jobs on this page…"
                className="w-full rounded-lg border border-border bg-surface-elevated py-2 pl-9 pr-3 text-xs text-ink placeholder:text-ink-dim focus:border-accent"
              />
            </div>
            <select
              aria-label="Filter jobs by status"
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
              className="rounded-lg border border-border bg-surface-elevated px-3 py-2 text-xs text-ink focus:border-accent"
            >
              <option value="all">All statuses</option>
              <option value="complete">Complete</option>
              <option value="failures">Complete with failures</option>
              <option value="running">Running</option>
              <option value="paused">Paused</option>
            </select>

            {selectedList.length > 0 && (
              <div className="inline-flex items-center gap-2 rounded-lg border border-violet-500/35 bg-violet-500/10 px-2.5 py-1.5 text-xs">
                <span className="font-mono font-semibold text-violet-300 tabular-nums">
                  {selectedList.length} selected
                </span>
                <button
                  type="button"
                  onClick={handleBulkExport}
                  className="btn-tactile inline-flex items-center gap-1 rounded-md bg-emerald-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-emerald-500"
                >
                  <Download className="h-3 w-3" />
                  Export CSV
                </button>
                <button
                  type="button"
                  onClick={handleBulkDelete}
                  className="btn-tactile inline-flex items-center gap-1 rounded-md border border-rose-500/40 bg-rose-500/15 px-2.5 py-1 text-[11px] font-semibold text-rose-300 hover:bg-rose-500/25"
                >
                  <Trash2 className="h-3 w-3" />
                  Delete
                </button>
                <button
                  type="button"
                  onClick={() => setSelectedIds(new Set())}
                  className="px-1 text-[11px] text-ink-muted hover:text-ink"
                >
                  Clear
                </button>
              </div>
            )}
          </div>

          <div className="flex items-center gap-3">
            {batches.length > 0 && (
              <button
                type="button"
                onClick={onClearAllData}
                className="btn-tactile inline-flex items-center gap-1 rounded-lg border border-rose-500/25 bg-rose-500/5 px-2.5 py-1.5 text-[11px] font-medium text-rose-300 hover:bg-rose-500/15"
              >
                <Trash2 className="h-3 w-3" />
                Clear all data
              </button>
            )}
            <span className="font-mono text-xs text-ink-dim tabular-nums">
              {filteredBatches.length} {filteredBatches.length === 1 ? "job" : "jobs"}
            </span>
          </div>
        </div>

        {filteredBatches.length === 0 ? (
          <div className="border-t border-border-subtle px-6 py-16 text-center">
            <p className="text-sm font-medium text-ink">No screening jobs yet</p>
            <p className="mt-1 text-xs text-ink-dim">
              Clean workspace ready — click <strong>+ New job</strong> to test fresh URLs.
            </p>
            <button
              type="button"
              onClick={onNewJob}
              className="wb-btn-primary mt-4 inline-flex items-center gap-1.5 rounded-lg px-4 py-2 text-xs font-semibold"
            >
              + New job
            </button>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-xs">
              <thead>
                <tr className="border-y border-border-subtle bg-canvas/40 text-[11px] font-medium text-ink-dim">
                  <th className="w-11 px-4 py-2.5 text-center">
                    <input
                      type="checkbox"
                      checked={allVisibleSelected}
                      onChange={toggleAllVisible}
                      aria-label="Select all jobs"
                      className="h-3.5 w-3.5 cursor-pointer accent-violet-500"
                    />
                  </th>
                  <th className="px-3 py-2.5">Batch</th>
                  <th className="w-28 px-4 py-2.5">Created</th>
                  <th className="w-60 px-4 py-2.5">Progress</th>
                  <th className="w-24 px-4 py-2.5 text-center">Confirmed</th>
                  <th className="w-44 px-4 py-2.5">Status</th>
                  <th className="w-16 px-4 py-2.5" />
                </tr>
              </thead>
              <tbody className="divide-y divide-border-subtle">
                {filteredBatches.map((b) => {
                  const pct = Math.round(
                    (b.processedCount / Math.max(b.totalUrls, 1)) * 100
                  );
                  const confirmedCount = b.remote ? b.organizerCount || 0 : b.results.filter((r) => classificationDecision(r) === "CONFIRMED_ORGANISER").length;
                  const failCount = b.results.filter((r) => isFailedOrBlockedRow(r)).length;
                  const checked = selectedIds.has(b.id);

                  return (
                    <tr
                      key={b.id}
                      onClick={() => onOpenBatch(b.id)}
                      className={`group cursor-pointer transition-colors ${
                        checked
                          ? "bg-violet-500/[0.08]"
                          : "hover:bg-surface-elevated/60"
                      }`}
                    >
                      <td
                        className="px-4 py-3.5 text-center"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => toggleOne(b.id)}
                          aria-label={`Select ${b.name}`}
                          className="h-3.5 w-3.5 cursor-pointer accent-violet-500"
                        />
                      </td>
                      <td className="px-3 py-3.5">
                        <div className="flex items-center gap-3.5">
                          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-violet-500/25 bg-violet-500/15 text-violet-300">
                            <FileText className="h-4 w-4" />
                          </div>
                          <div className="min-w-0">
                            <div className="truncate text-[13px] font-semibold text-ink">
                              {b.name}
                            </div>
                            <div className="mt-0.5 text-[11px] text-ink-dim tabular-nums">
                              Depth {b.depth ?? 2} · {b.totalUrls} websites
                              {b.duplicatesRemoved > 0 &&
                                ` · ${b.duplicatesRemoved} dupes removed`}
                            </div>
                          </div>
                        </div>
                      </td>
                      <td className="px-4 py-3.5 font-mono text-[11px] text-ink-dim">
                        {formatShortDate(b.createdAt)}
                      </td>
                      <td className="px-4 py-3.5">
                        <div className="mb-1.5 font-mono text-[11px] tabular-nums">
                          <strong className="text-ink">{b.processedCount}</strong>
                          <span className="text-ink-dim"> / {b.totalUrls}</span>
                        </div>
                        <div className="h-1.5 w-full overflow-hidden rounded-full bg-surface-elevated">
                          <div
                            className={`h-full w-full origin-left rounded-full bg-accent-strong transition-transform duration-300 ease-out ${
                              b.status === "running" ? "wb-progress-shimmer" : ""
                            }`}
                            style={{ transform: `scaleX(${pct / 100})` }}
                          />
                        </div>
                      </td>
                      <td className="px-4 py-3.5 text-center font-mono text-[13px] font-bold text-ink tabular-nums">
                        {confirmedCount}
                      </td>
                      <td className="px-4 py-3.5">
                        {b.status === "running" ? (
                          <span className="inline-flex items-center gap-1.5 rounded-md border border-violet-500/30 bg-violet-500/15 px-2.5 py-1 text-[11px] font-medium text-violet-300">
                            <Loader2 className="h-3 w-3 animate-spin" />
                            Running {pct}%
                          </span>
                        ) : b.status === "paused" ? (
                          <span className="inline-flex items-center gap-1.5 rounded-md border border-slate-500/30 bg-slate-500/15 px-2.5 py-1 text-[11px] font-medium text-slate-300">
                            Paused
                          </span>
                        ) : failCount > 0 ? (
                          <span className="inline-flex items-center gap-1 rounded-md border border-amber-500/30 bg-amber-500/15 px-2.5 py-1 text-[11px] font-medium text-amber-300">
                            Complete with failures
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 rounded-md border border-emerald-500/25 bg-emerald-500/10 px-2.5 py-1 text-[11px] font-medium text-emerald-400">
                            <Check className="h-3 w-3" />
                            Complete
                          </span>
                        )}
                      </td>
                      <td className="px-4 py-3.5 text-right">
                        <div className="flex items-center justify-end gap-1">
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              onDeleteBatch(b.id);
                            }}
                            className="rounded-md p-1.5 text-ink-dim opacity-0 transition-opacity hover:bg-rose-500/15 hover:text-rose-400 group-hover:opacity-100 focus-visible:opacity-100"
                            aria-label={`Delete ${b.name}`}
                          >
                            <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                          </button>
                          <ChevronRight className="h-4 w-4 text-ink-dim transition-transform duration-150 group-hover:translate-x-0.5 group-hover:text-ink" aria-hidden="true" />
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border-subtle px-6 py-3 text-[11px] text-ink-dim">
          <div className="flex flex-wrap items-center gap-3 tabular-nums">
            <span>
              {batches.length} jobs · {activeJobs} active
            </span>
            <span className="flex items-center gap-1.5">
              <span className="h-1.5 w-1.5 rounded-full bg-accent" />
              {totals.confirmed} confirmed organisers
            </span>
            {totals.upcomingEvents > 0 && (
              <span>{totals.upcomingEvents} upcoming events (JSON-LD)</span>
            )}
          </div>
          <button
            type="button"
            onClick={() => onOpenDirectory("all")}
            className="btn-tactile inline-flex items-center gap-1 font-medium text-accent hover:underline"
          >
            Open lead directory <ChevronRight className="h-3.5 w-3.5" />
          </button>
        </div>
      </section>
    </div>
  );
}
