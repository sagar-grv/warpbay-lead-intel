import { fork } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const backendPort = Number(process.env.PORT || 8080);
const frontendPort = Number(process.env.FRONTEND_PORT || 3000);
const backend = `http://localhost:${backendPort}`;
const frontend = `http://localhost:${frontendPort}`;
const children = new Set();
const controller = new AbortController();

async function get(url) {
  return fetch(url, { signal: AbortSignal.timeout(1500), redirect: "manual" }).catch(() => null);
}

async function checkPort(port, label) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`Invalid ${label.toLowerCase()} port.`);
  const probe = createServer();
  try {
    probe.listen(port);
    await once(probe, "listening");
  } catch (error) {
    if (error.code !== "EADDRINUSE") throw error;
    const health = label === "Backend" ? await get(`${backend}/healthz`) : null;
    const payload = health?.ok ? await health.json().catch(() => null) : null;
    const warpBay = payload?.service === "warpbay-prospect" || ["local_worker", "cloud_tasks"].includes(payload?.delivery);
    throw new Error(`${label} port ${port} is occupied.${warpBay ? " An existing WarpBay backend appears to be running." : ""} Stop the existing service from its own terminal and try again.`);
  } finally {
    if (probe.listening) await new Promise((resolve) => probe.close(resolve));
  }
}

async function stop(failure = false) {
  if (failure) process.exitCode = 1;
  if (controller.signal.aborted) return;
  controller.abort();
  if (!children.size) {
    if (process.connected) process.disconnect?.();
    return;
  }
  console.log("Stopping WarpBay development services...");
  const pending = [...children].map(async (child) => {
    const done = once(child, "exit").catch(() => {});
    if (child.connected) child.send("warpbay:stop", () => {});
    else child.kill();
    const force = setTimeout(() => child.kill("SIGKILL"), 34_000);
    try { await done; } finally { clearTimeout(force); }
  });
  await Promise.allSettled(pending);
  if (process.connected) process.disconnect?.();
}

process.on("SIGINT", () => void stop());
process.on("SIGTERM", () => void stop());
if (process.connected) {
  process.on("message", (message) => { if (message === "warpbay:stop") void stop(); });
  process.on("disconnect", () => void stop());
}

function start(label, modulePath, args, options) {
  const child = fork(modulePath, args, { stdio: "inherit", ...options });
  children.add(child);
  child.on("error", () => {
    console.error(`${label} could not be started.`);
    void stop(true);
  });
  child.on("exit", (code) => {
    children.delete(child);
    if (!controller.signal.aborted) {
      console.error(`${label} stopped before development shutdown (exit ${code ?? "signal"}).`);
      void stop(true);
    }
  });
}

async function waitFor(url, label) {
  const deadline = Date.now() + 90_000;
  while (!controller.signal.aborted && Date.now() < deadline) {
    const response = await get(url);
    if (response?.ok || (label === "Frontend" && response?.status === 307)) return response;
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  if (controller.signal.aborted) return null;
  throw new Error(`${label} readiness timed out.`);
}

try {
  if (frontendPort === backendPort) throw new Error("Frontend and backend must use different ports.");
  await checkPort(backendPort, "Backend");
  await checkPort(frontendPort, "Frontend");
  if (!controller.signal.aborted) {
    start("Backend", "server/main.ts", [], { env: { ...process.env, QUEUE_MODE: "local", DISPATCH_ENABLED: "true" },
      execArgv: ["--import", "./tests/loader.mjs"] });
    const ready = await waitFor(`${backend}/readyz`, "Backend");
    if (ready && !controller.signal.aborted) {
      // Next resolves its own environment files. Set the routing target explicitly and
      // never copy the launcher's Gemini secret into its environment.
      const env = { ...process.env, API_BASE_URL: backend, NODE_ENV: "development" };
      delete env.GEMINI_API_KEY;
      start("Frontend", require.resolve("next/dist/bin/next"), ["dev", "--port", String(frontendPort)], {
        env, execArgv: ["--import", "./scripts/dev-child.mjs"],
      });
      if (await waitFor(`${frontend}/`, "Frontend")) {
        const health = await get(`${backend}/healthz`).then((response) => response?.json()).catch(() => null);
        console.log(`Frontend: ${frontend}\nBackend: ${backend}\nDatabase: Connected\nSchema: Ready\nWorker: Local\nGemini: ${health?.geminiConfigured ? "Configured (live connection unverified)" : "Configuration required"}\nGemini RPM: ${health?.geminiRpm ?? "unavailable"}`);
      }
    }
  }
} catch (error) {
  console.error(error.message);
  await stop(true);
}
