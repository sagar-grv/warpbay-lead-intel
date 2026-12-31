import { AsyncLocalStorage } from "node:async_hooks";

export interface ScrapeTelemetry {
  httpRequests: number;
  responseBytes: number;
  redirects: number;
  pythonFallbacks: number;
  dnsMs: number;
  responseHeaderMs: number;
  downloadMs: number;
  parseMs: number;
  pythonMs: number;
  sitemapMs: number;
  variants: number;
  rescueRequests: number;
}

const context = new AsyncLocalStorage<ScrapeTelemetry>();

export async function withScrapeTelemetry<T>(fn: () => Promise<T>): Promise<{ value: T; telemetry: ScrapeTelemetry }> {
  const telemetry: ScrapeTelemetry = { httpRequests: 0, responseBytes: 0, redirects: 0, pythonFallbacks: 0, dnsMs: 0,
    responseHeaderMs: 0, downloadMs: 0, parseMs: 0, pythonMs: 0, sitemapMs: 0, variants: 0, rescueRequests: 0 };
  const value = await context.run(telemetry, fn);
  return { value, telemetry };
}

export function addScrapeMeasurement(field: keyof ScrapeTelemetry, amount: number) {
  const stats = context.getStore();
  if (stats) stats[field] += amount;
}

export function recordScrapeRequest() {
  const stats = context.getStore();
  if (stats) stats.httpRequests++;
}

export function recordScrapeHttp(bytes: number, redirected = false) {
  const stats = context.getStore();
  if (!stats) return;
  stats.responseBytes += bytes;
  if (redirected) stats.redirects++;
}

export function recordPythonFallback(bytes: number) {
  const stats = context.getStore();
  if (!stats) return;
  stats.pythonFallbacks++;
  stats.httpRequests++;
  stats.responseBytes += bytes;
}
