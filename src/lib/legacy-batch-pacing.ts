// Legacy /api/analyze-batch accepts 20 requests per IP in a rolling 60 seconds.
// 3.1 seconds leaves a small scheduling margin between requests from one browser job.
export const LEGACY_BATCH_SPACING_MS = 3100;

export function reserveLegacyBatchSlot(now: number, nextRequestAt: number): { scheduledAt: number; nextRequestAt: number } {
  const scheduledAt = Math.max(now, nextRequestAt);
  return { scheduledAt, nextRequestAt: scheduledAt + LEGACY_BATCH_SPACING_MS };
}

export function minimumLegacyEtaSeconds(remainingUrls: number, chunkSize: number): number {
  return Math.ceil(Math.max(0, remainingUrls) / Math.max(1, chunkSize)) * LEGACY_BATCH_SPACING_MS / 1000;
}
