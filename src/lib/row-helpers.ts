import type { AnalyzedRow, BatchJob, BusinessDecision, ClassificationSummary } from "./types";
import { getDeduplicationKey } from "./url-utils";

/**
 * Single source of truth for rows that failed scraping/processing or timed out.
 * Used identically by overview counters, directory filter, and Retry button.
 */
export function classificationDecision(row: AnalyzedRow): BusinessDecision | null {
  if (row.status !== "done") return null;
  if (row.classification) return row.classification.acceptedDecision;
  if (row.siteState !== "ok") return null;
  if (row.type === "Not checked") return "INSUFFICIENT_EVIDENCE";
  return row.score >= 70 ? "CONFIRMED_ORGANISER" : row.score >= 50 ? "NEEDS_REVIEW" : "NOT_ORGANISER";
}

export function businessScore(row: AnalyzedRow) {
  const decision = classificationDecision(row);
  if (!decision || decision === "INSUFFICIENT_EVIDENCE") return null;
  return row.classification ? row.classification.acceptedScore : row.score;
}

export function summarizeClassifications(rows: AnalyzedRow[]): ClassificationSummary {
  const summary: ClassificationSummary = { scoreBands: [0, 0, 0, 0, 0], gemini: 0, confirmed: 0, review: 0,
    negative: 0, insufficient: 0, blocked: 0, unavailable: 0, technical: 0 };
  for (const row of rows) {
    const score = businessScore(row);
    const decision = classificationDecision(row);
    if (score !== null) summary.scoreBands[score >= 80 ? 0 : score >= 70 ? 1 : score >= 50 ? 2 : score >= 20 ? 3 : 4]++;
    if (decision === "CONFIRMED_ORGANISER") summary.confirmed++;
    if (decision === "NEEDS_REVIEW") summary.review++;
    if (decision === "NOT_ORGANISER") summary.negative++;
    if (decision === "INSUFFICIENT_EVIDENCE") summary.insufficient++;
    if (row.status === "blocked") summary.blocked++;
    if (row.status === "dead") summary.unavailable++;
    if (row.status === "error") summary.technical++;
    if (row.status === "done" && row.providerUsed.startsWith("gemini (") && (!row.classification || row.classification.validation === "verified")) summary.gemini++;
  }
  return summary;
}

export function isFailedOrBlockedRow(row: Pick<AnalyzedRow, "status" | "siteState" | "classification">): boolean {
  if (row.status === "done" && row.classification?.source === "gemini") return false;
  return (
    row.status === "blocked" ||
    row.status === "error" ||
    row.siteState === "timeout" ||
    row.siteState === "server_error"
  );
}

export function isLegacyBatchTransportError(row: Pick<AnalyzedRow, "type" | "notes">): boolean {
  return row.type === "Error" && row.notes.startsWith("Batch error:");
}

/**
 * Computes remaining URLs for a resumed batch using set difference instead of
 * processedCount slicing, preventing skipped or duplicated URLs when parallel
 * chunks finish out of order.
 */
export function getRemainingUrls(urls: string[], results: Pick<AnalyzedRow, "website">[]): string[] {
  const doneKeys = new Set(results.map((r) => getDeduplicationKey(r.website)));
  return urls.filter((u) => !doneKeys.has(getDeduplicationKey(u)));
}

/** Retry failed rows while preserving URLs that have never been attempted. */
export function prepareLegacyRetry(batch: BatchJob): BatchJob {
  const results = batch.results.filter((row) => !isFailedOrBlockedRow(row));
  return {
    ...batch,
    urls: batch.urls,
    results,
    processedCount: results.length,
    status: "running",
    updatedAt: new Date().toISOString(),
  };
}

/** An interrupted browser job must be resumable after a page reload. */
export function markInterruptedLegacyJobs(batches: BatchJob[]): BatchJob[] {
  return batches.map((batch) => !batch.remote && batch.status === "running"
    ? { ...batch, status: "paused" as const }
    : batch);
}
