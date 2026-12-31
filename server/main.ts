import { once } from "node:events";
import { refreshGeminiScopes } from "./gemini-pause";
import { config } from "./config";
import { assertScreeningSchema, database, migrate } from "./db";
import { createHttp } from "./http";
import { CloudTaskQueue, dispatchOnce, LocalQueue } from "./queue";
import { logPerformanceWindow } from "./performance";
import { activeWorkerCounts } from "./worker";

async function occupiedPort(port: number) {
  const health = await fetch(`http://localhost:${port}/healthz`, {
    signal: AbortSignal.timeout(1500), redirect: "error",
  }).then((response) => response.ok ? response.json() : null).catch(() => null);
  const warpBay = health?.service === "warpbay-prospect" ||
    (health?.ok === true && ["local_worker", "cloud_tasks"].includes(health.delivery));
  return `Port ${port} is occupied (EADDRINUSE). ${warpBay
    ? "An existing WarpBay backend appears to be running."
    : "The listener could not be identified as WarpBay."} Stop the existing service from its own terminal before starting WarpBay.`;
}

async function run() {
  const cfg = config();
  const setup = process.argv[2] === "migrate";
  const migrationUrl = process.env.MIGRATION_DATABASE_URL?.trim();
  const db = database(setup && migrationUrl ? { ...cfg, databaseUrl: migrationUrl } : cfg);
  if (setup) {
    try {
      const applied = await migrate(db);
      await assertScreeningSchema(db);
      console.info(applied ? `Database ready. Applied ${applied} migration(s).` : "Database ready. All migrations already applied.");
    } finally {
      await db.end();
    }
    return;
  }

  let initialized = false;
  let stopping = false;
  let bound = false;
  let queue: LocalQueue | CloudTaskQueue | undefined;
  let activeTick: Promise<void> | undefined;
  let interval: ReturnType<typeof setInterval> | undefined;
  let shutdown: Promise<void> | undefined;
  const http = createHttp(db, cfg, () => initialized && !stopping);
  const close = () => new Promise<void>((resolve) => {
    if (http.listening) http.close(() => resolve());
    else resolve();
  });

  let finishInitialization: () => void = () => {};
  const initialization = new Promise<void>((resolve) => { finishInitialization = resolve; });
  function stop(signal: string) {
    if (shutdown) return shutdown;
    stopping = true;
    clearInterval(interval);
    if (queue instanceof LocalQueue) queue.stop();
    const closed = close();
    console.info(JSON.stringify({ event: "screening_shutdown_started", signal }));
    const drain = async () => {
      await initialization;
      const drained = queue instanceof LocalQueue ? await queue.drain(30_000) : true;
      await Promise.all([activeTick, closed, close()]);
      if (queue instanceof CloudTaskQueue) await queue.close();
      await db.end();
      if (!drained) throw new Error("Worker drain exceeded its deadline");
    };
    let timer: ReturnType<typeof setTimeout>;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Shutdown deadline elapsed")), 30_000);
    });
    shutdown = Promise.race([drain(), deadline]).then(() => {
      console.info(JSON.stringify({ event: "screening_shutdown_completed" }));
      if (process.connected) process.disconnect?.();
    }).catch(() => {
      console.error("Backend shutdown timed out. Unfinished tasks can recover after their leases expire.");
      http.closeAllConnections();
      process.exit(1);
    }).finally(() => clearTimeout(timer));
    return shutdown;
  }

  const terminate = () => { void stop("SIGTERM"); };
  const interrupt = () => { void stop("SIGINT"); };
  process.on("SIGTERM", terminate);
  process.on("SIGINT", interrupt);
  process.on("disconnect", terminate);
  process.on("message", (message) => { if (message === "warpbay:stop") terminate(); });
  http.on("error", (error) => {
    if (!bound || stopping) return;
    console.error(`Backend HTTP server failed (${(error as NodeJS.ErrnoException).code || "HTTP_ERROR"}).`);
    process.exitCode = 1;
    void stop("http_error");
  });

  try {
    await assertScreeningSchema(db);
    if (stopping) return;
    const listening = once(http, "listening");
    http.listen(cfg.port);
    await listening;
    bound = true;
    if (stopping) return;
    await refreshGeminiScopes(db);
    if (stopping) return;
    try { queue = cfg.queueMode === "cloud" ? new CloudTaskQueue(cfg) : new LocalQueue(db, cfg); }
    catch (error) { throw new Error("Worker initialization failed. Check queue configuration.", { cause: error }); }
    const deliveryQueue = queue;
    const tick = () => {
      if (activeTick || stopping || !cfg.dispatchEnabled) return;
      activeTick = (async () => {
        await dispatchOnce(db, cfg, deliveryQueue);
        await logPerformanceWindow(db, activeWorkerCounts());
      })().catch(() => console.error("Backend dispatcher tick failed. Retrying on the next tick."))
        .finally(() => { activeTick = undefined; });
    };
    initialized = true;
    console.info(JSON.stringify({ event: "screening_queue_ready", port: cfg.port,
      delivery: cfg.queueMode === "local" ? "local_worker" : "cloud_tasks" }));
    interval = setInterval(tick, 1000);
    tick();
  } catch (error) {
    process.exitCode = 1;
    if ((error as NodeJS.ErrnoException).code === "EADDRINUSE") console.error(await occupiedPort(cfg.port));
    else throw error;
  } finally {
    finishInitialization();
    if (!initialized || stopping) await stop("startup_cleanup");
  }
}

try {
  await run();
} catch (error) {
  const message = error instanceof Error ? error.message : "";
  const code = (error as NodeJS.ErrnoException)?.code;
  console.error(/^(Database (setup|schema|migration)|Worker initialization failed|Missing required environment variable|Set DATABASE_URL|[A-Z_]+ must|QUEUE_MODE)/.test(message)
    ? message : `Backend initialization failed${code && /^[A-Z0-9_]+$/.test(code) ? ` (${code})` : ""}. Check the database connection and backend configuration.`);
  process.exitCode = 1;
}
