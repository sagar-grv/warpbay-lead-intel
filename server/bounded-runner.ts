export type RunnerKind = "scrape" | "classify";

/** Tracks running work without creating an unbounded queue of promises. */
export class BoundedRunner {
  private readonly limits: Record<RunnerKind, number>;
  private readonly active: Record<RunnerKind, number> = { scrape: 0, classify: 0 };
  private readonly running = new Set<Promise<void>>();
  private stopped = false;

  constructor(scrapeLimit: number, classifyLimit: number) {
    this.limits = { scrape: scrapeLimit, classify: classifyLimit };
  }

  available(): Record<RunnerKind, number> {
    return {
      scrape: this.stopped ? 0 : Math.max(0, this.limits.scrape - this.active.scrape),
      classify: this.stopped ? 0 : Math.max(0, this.limits.classify - this.active.classify),
    };
  }

  counts(): Record<RunnerKind, number> {
    return { ...this.active };
  }

  setLimit(kind: RunnerKind, limit: number): void {
    if (!Number.isInteger(limit) || limit < 1) throw new Error("Runner limit must be a positive integer");
    this.limits[kind] = limit;
  }

  start(kind: RunnerKind, work: () => Promise<void>, onError: (error: unknown) => void): boolean {
    if (this.available()[kind] === 0) return false;
    this.active[kind]++;
    const promise = Promise.resolve().then(work).catch((error) => {
      try { onError(error); }
      catch (handlerError) { console.error(JSON.stringify({ event: "bounded_runner_error_handler_failed", error: handlerError instanceof Error ? handlerError.name : "UnknownError" })); }
    }).finally(() => {
      this.active[kind]--;
      this.running.delete(promise);
    });
    this.running.add(promise);
    return true;
  }

  stop(): void { this.stopped = true; }

  async drain(timeoutMs: number): Promise<boolean> {
    this.stop();
    if (this.running.size === 0) return true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), timeoutMs); });
    const drained = Promise.allSettled([...this.running]).then(() => true);
    try { return await Promise.race([drained, timedOut]); }
    finally { if (timer) clearTimeout(timer); }
  }
}
