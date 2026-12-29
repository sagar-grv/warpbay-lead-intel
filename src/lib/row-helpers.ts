import type { AnalyzedRow } from "./types";
import { getDeduplicationKey } from "./url-utils";

/**
 * Single source of truth for rows that failed scraping/processing or timed out.
 * Used identically by overview counters, directory filter, and Retry button.
 */
export function isFailedOrBlockedRow(row: Pick<AnalyzedRow, "status" | "siteState">): boolean {
  return (
    row.status === "blocked" ||
    row.status === "error" ||
    row.siteState === "timeout" ||
    row.siteState === "server_error"
  );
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
