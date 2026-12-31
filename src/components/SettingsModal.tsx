"use client";

import { useEffect, useState } from "react";
import { CheckCircle2, KeyRound, Loader2, Lock, ShieldCheck, Unlock, X, XCircle } from "lucide-react";
import { LLMConfig, LLMProvider } from "@/lib/types";

interface SettingsModalProps {
  open: boolean;
  onClose: () => void;
  config: LLMConfig;
  onSave: (cfg: LLMConfig) => void;
  envKeys: { gemini: boolean; groq: boolean; nvidia?: boolean; openrouter: boolean };
  authState?: { authRequired: boolean; authConfigured: boolean; reviewerUnlocked: boolean };
  onAuthChange?: () => void;
  activeJobId?: string;
}

interface JobAiUsage {
  models: Array<{ provider: string; model: string; callsMinute: number; callsDay: number }>;
  appLimitRpm: number;
  providerLimitRpm: number;
}

export function SettingsModal({
  open,
  onClose,
  config,
  onSave,
  envKeys,
  authState,
  onAuthChange,
  activeJobId,
}: SettingsModalProps) {
  const [draft, setDraft] = useState<LLMConfig>(config);
  const [testing, setTesting] = useState<"gemini" | "groq" | "nvidia" | "openrouter" | null>(null);
  const [testResult, setTestResult] = useState<Record<string, { ok: boolean; msg: string }>>({});
  const [passcode, setPasscode] = useState("");
  const [authBusy, setAuthBusy] = useState(false);
  const [authMsg, setAuthMsg] = useState<{ ok: boolean; msg: string } | null>(null);
  const [jobUsage, setJobUsage] = useState<JobAiUsage | null>(null);
  const [usageError, setUsageError] = useState("");

  // Sync draft whenever the modal opens or saved config finishes loading from localStorage
  useEffect(() => {
    if (open) {
      setDraft(config);
      setTestResult({});
    }
  }, [open, config]);

  useEffect(() => {
    if (!open) return;
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") onClose();
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  useEffect(() => {
    if (!open || !activeJobId) return;
    const controller = new AbortController();
    setJobUsage(null);
    setUsageError("");
    const load = () => {
      fetch(`/api/jobs/${activeJobId}/ai-usage`, { cache: "no-store", signal: controller.signal })
        .then(async (response) => {
          if (!response.ok) throw new Error(`Usage unavailable (HTTP ${response.status})`);
          return response.json() as Promise<JobAiUsage>;
        })
        .then((data) => { setJobUsage(data); setUsageError(""); })
        .catch((error) => { if (!controller.signal.aborted) setUsageError(error instanceof Error ? error.message : "Usage unavailable"); });
    };
    load();
    const timer = window.setInterval(load, 30_000);
    return () => { controller.abort(); window.clearInterval(timer); };
  }, [open, activeJobId]);

  if (!open) return null;

  async function handleTest(provider: "gemini" | "groq" | "nvidia" | "openrouter") {
    const apiKey =
      provider === "gemini"
        ? draft.geminiApiKey
        : provider === "groq"
        ? draft.groqApiKey
        : provider === "nvidia"
        ? draft.nvidiaApiKey
        : draft.openrouterApiKey;

    const model =
      provider === "gemini"
        ? draft.geminiModel
        : provider === "groq"
        ? draft.groqModel
        : provider === "nvidia"
        ? draft.nvidiaModel
        : draft.openrouterModel;

    if (!apiKey?.trim()) {
      setTestResult((prev) => ({
        ...prev,
        [provider]: { ok: false, msg: "Paste a free API key first." },
      }));
      return;
    }

    setTesting(provider);
    try {
      const res = await fetch("/api/test-llm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider, apiKey, model }),
      });
      const data = await res.json();
      setTestResult((prev) => ({
        ...prev,
        [provider]: data.ok
          ? { ok: true, msg: `Connected (${data.model})` }
          : { ok: false, msg: data.error || "Connection failed" },
      }));
    } catch (err) {
      setTestResult((prev) => ({
        ...prev,
        [provider]: { ok: false, msg: err instanceof Error ? err.message : "Network error" },
      }));
    } finally {
      setTesting(null);
    }
  }

  async function handleUnlock() {
    if (!passcode.trim()) return;
    setAuthBusy(true);
    setAuthMsg(null);
    try {
      const res = await fetch("/api/auth/unlock", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ passcode: passcode.trim() }),
      });
      const data = await res.json();
      if (data.ok) {
        setPasscode("");
        setAuthMsg({ ok: true, msg: "Reviewer AI access unlocked (HttpOnly cookie)." });
        onAuthChange?.();
      } else {
        setAuthMsg({ ok: false, msg: data.error || "Invalid passcode." });
      }
    } catch {
      setAuthMsg({ ok: false, msg: "Network error unlocking session." });
    } finally {
      setAuthBusy(false);
    }
  }

  async function handleLock() {
    setAuthBusy(true);
    setAuthMsg(null);
    try {
      await fetch("/api/auth/lock", { method: "POST" });
      setAuthMsg({ ok: true, msg: "Locked back to Heuristic ($0) / BYOK mode." });
      onAuthChange?.();
    } catch {
      setAuthMsg({ ok: false, msg: "Could not lock session." });
    } finally {
      setAuthBusy(false);
    }
  }

  return (
    <div
      className="animate-fade-in fixed inset-0 z-50 flex items-center justify-center bg-black/65 p-4 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-labelledby="settings-modal-title"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="glass-panel animate-modal-in flex max-h-[90vh] w-full max-w-xl flex-col rounded-2xl border border-border shadow-2xl">
        <div className="flex shrink-0 items-center justify-between border-b border-border-subtle px-5 py-4">
          <div className="flex items-center gap-2.5">
            <KeyRound className="h-4 w-4 text-accent" aria-hidden="true" />
            <h2 id="settings-modal-title" className="text-sm font-semibold text-ink">
              AI provider settings
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="btn-tactile rounded-lg p-1.5 text-ink-muted hover:bg-surface-elevated hover:text-ink"
            aria-label="Close settings"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        <div className="flex-1 space-y-5 overflow-y-auto p-5">
          <div className="rounded-lg border border-sky-500/20 bg-sky-500/5 px-3.5 py-2.5 text-xs text-ink-muted">
            <div className="flex items-start gap-2">
              <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0 text-accent" />
              <span>
                Enter a provider key and choose its model here. For signed-in jobs, the key is sent to the backend
                when you create a job and stored encrypted for its background work. Settings keys stay in memory
                during your session. If no provider key is available, the platform uses{" "}
                <strong className="text-ink">Heuristic Mode</strong>.
              </span>
            </div>
          </div>

          {/* Reviewer Access Passcode Gate */}
          <div className="space-y-2 rounded-lg border border-violet-500/25 bg-violet-500/5 p-3.5">
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-ink">
                {authState?.reviewerUnlocked || !authState?.authConfigured ? (
                  <Unlock className="h-3.5 w-3.5 text-emerald-400" />
                ) : (
                  <Lock className="h-3.5 w-3.5 text-violet-300" />
                )}
                Reviewer / Mentor Access
              </span>
              <span
                className={`rounded px-2 py-0.5 text-[10px] font-medium ${
                  authState?.reviewerUnlocked || !authState?.authConfigured
                    ? "bg-emerald-500/15 text-emerald-400"
                    : "bg-surface-elevated text-ink-dim"
                }`}
              >
                {authState?.reviewerUnlocked
                  ? "Unlocked (Server AI)"
                  : authState?.authConfigured
                  ? "Locked · Heuristic/BYOK"
                  : "Open (rate limited)"}
              </span>
            </div>

            {!authState?.authConfigured ? (
              <p className="text-[11px] leading-relaxed text-ink-muted">
                No passcode is currently set — server AI is available to signed-in users within burst rate limits.
              </p>
            ) : authState?.reviewerUnlocked ? (
              <button
                type="button"
                disabled={authBusy}
                onClick={() => void handleLock()}
                className="btn-tactile rounded-lg border border-border bg-surface-elevated px-3 py-1.5 text-xs font-medium text-ink hover:border-rose-400 disabled:opacity-50"
              >
                {authBusy ? "Locking…" : "Lock session"}
              </button>
            ) : (
              <div className="flex gap-2">
                <input
                  type="password"
                  value={passcode}
                  onChange={(e) => setPasscode(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      void handleUnlock();
                    }
                  }}
                  placeholder="Enter reviewer passcode"
                  className="flex-1 rounded-lg border border-border bg-surface-elevated px-3 py-1.5 font-mono text-xs text-ink focus:border-accent"
                />
                <button
                  type="button"
                  disabled={authBusy || !passcode.trim()}
                  onClick={() => void handleUnlock()}
                  className="rounded-lg border border-violet-500/40 bg-violet-500/15 px-3 py-1.5 text-xs font-medium text-violet-200 hover:bg-violet-500/25 disabled:opacity-50"
                >
                  {authBusy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : "Unlock"}
                </button>
              </div>
            )}
            {authMsg && (
              <p className={`text-[11px] ${authMsg.ok ? "text-emerald-400" : "text-rose-400"}`}>
                {authMsg.msg}
              </p>
            )}
          </div>

          <div>
            <label className="mb-1.5 block text-xs font-medium text-ink-muted">
              Classification Mode
            </label>
            <select
              value={draft.provider}
              onChange={(e) => setDraft({ ...draft, provider: e.target.value as LLMProvider })}
              className="w-full rounded-lg border border-border bg-surface-elevated px-3 py-2 text-sm text-ink focus:border-accent"
            >
              <option value="auto">Auto (Gemini business classification)</option>
              <option value="groq">Groq first (auto-fallback to other models/providers)</option>
              <option value="gemini">Google Gemini (business classification)</option>
              <option value="nvidia">NVIDIA NIM first (auto-fallback to other models/providers)</option>
              <option value="openrouter">OpenRouter first (auto-fallback to other models/providers)</option>
              <option value="heuristic">Legacy heuristic (no AI)</option>
            </select>
          </div>

          {activeJobId && (
            <section className="rounded-lg border border-border-subtle bg-canvas/50 p-3.5" aria-label="AI usage for current job">
              <h3 className="text-xs font-semibold text-ink">AI activity · current job</h3>
              <p className="mt-1 text-[11px] text-ink-muted">
                Calls recorded by this app for models this job actually used. Provider-wide remaining quota and free or paid tier cannot be read from a Gemini API key.
              </p>
              {jobUsage ? (
                <>
                  <p className="mt-2 text-[11px] text-ink-muted">App pacing: up to {jobUsage.appLimitRpm} AI calls/min across all jobs; {jobUsage.providerLimitRpm}/min per provider.</p>
                  {jobUsage.models.length ? (
                    <div className="mt-2 space-y-1.5">
                      {jobUsage.models.map((entry) => (
                        <div key={`${entry.provider}:${entry.model}`} className="flex flex-wrap items-center justify-between gap-2 rounded-md bg-surface-elevated px-2.5 py-1.5 text-[11px]">
                          <span className="font-mono text-ink">{entry.provider} · {entry.model}</span>
                          <span className="text-ink-muted">{entry.callsMinute} last minute · {entry.callsDay} last 24 hours</span>
                        </div>
                      ))}
                    </div>
                  ) : <p className="mt-2 text-[11px] text-ink-dim">No AI calls recorded for this job in the last 24 hours.</p>}
                </>
              ) : <p className="mt-2 text-[11px] text-ink-dim">{usageError || "Loading activity…"}</p>}
            </section>
          )}

          {/* Gemini */}
          <div className="space-y-2 rounded-lg border border-border-subtle bg-canvas/50 p-3.5">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold text-ink">
                Google Gemini API (Recommended Free Tier)
                {(draft.geminiApiKey?.trim() || envKeys.gemini) && (
                  <span className="ml-2 rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-medium text-emerald-400">
                    {draft.geminiApiKey?.trim() ? "Settings key" : "Server key fallback"}
                  </span>
                )}
              </span>
              <a
                href="https://aistudio.google.com/apikey"
                target="_blank"
                rel="noreferrer"
                className="text-[11px] text-accent hover:underline"
              >
                Get free key ↗
              </a>
            </div>
            <div className="flex gap-2">
              <input
                type="password"
                value={draft.geminiApiKey || ""}
                onChange={(e) => setDraft({ ...draft, geminiApiKey: e.target.value })}
                placeholder="AIza..."
                className="flex-1 rounded-lg border border-border bg-surface-elevated px-3 py-1.5 font-mono text-xs text-ink outline-none focus:border-accent"
              />
              <button
                type="button"
                onClick={() => handleTest("gemini")}
                disabled={testing === "gemini"}
                className="rounded-lg border border-border bg-surface-elevated px-3 py-1.5 text-xs font-medium text-ink transition hover:border-accent disabled:opacity-50"
              >
                {testing === "gemini" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : "Test"}
              </button>
            </div>
            <p className="text-[11px] text-ink-muted">
              New Gemini jobs use the key saved here. Leave this field blank to use the server key if configured.
            </p>
            {testResult.gemini && (
              <p
                className={`flex items-center gap-1.5 text-[11px] ${
                  testResult.gemini.ok ? "text-emerald-400" : "text-rose-400"
                }`}
              >
                {testResult.gemini.ok ? (
                  <CheckCircle2 className="h-3.5 w-3.5" />
                ) : (
                  <XCircle className="h-3.5 w-3.5" />
                )}
                {testResult.gemini.msg}
              </p>
            )}
          </div>

          {/* Groq */}
          <div className="space-y-2 rounded-lg border border-border-subtle bg-canvas/50 p-3.5">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold text-ink">
                Groq API (Fast Free Fallback)
                {envKeys.groq && (
                  <span className="ml-2 rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-medium text-emerald-400">
                    env configured
                  </span>
                )}
              </span>
              <a
                href="https://console.groq.com/keys"
                target="_blank"
                rel="noreferrer"
                className="text-[11px] text-accent hover:underline"
              >
                Get free key ↗
              </a>
            </div>
            <div className="flex gap-2">
              <input
                type="password"
                value={draft.groqApiKey || ""}
                onChange={(e) => setDraft({ ...draft, groqApiKey: e.target.value })}
                placeholder="gsk_..."
                className="flex-1 rounded-lg border border-border bg-surface-elevated px-3 py-1.5 font-mono text-xs text-ink outline-none focus:border-accent"
              />
              <button
                type="button"
                onClick={() => handleTest("groq")}
                disabled={testing === "groq"}
                className="rounded-lg border border-border bg-surface-elevated px-3 py-1.5 text-xs font-medium text-ink transition hover:border-accent disabled:opacity-50"
              >
                {testing === "groq" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : "Test"}
              </button>
            </div>
            {testResult.groq && (
              <p
                className={`flex items-center gap-1.5 text-[11px] ${
                  testResult.groq.ok ? "text-emerald-400" : "text-rose-400"
                }`}
              >
                {testResult.groq.ok ? (
                  <CheckCircle2 className="h-3.5 w-3.5" />
                ) : (
                  <XCircle className="h-3.5 w-3.5" />
                )}
                {testResult.groq.msg}
              </p>
            )}
          </div>

          {/* NVIDIA NIM */}
          <div className="space-y-2 rounded-lg border border-border-subtle bg-canvas/50 p-3.5">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold text-ink">
                NVIDIA NIM API (Optional Free Tier)
                {envKeys.nvidia && (
                  <span className="ml-2 rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-medium text-emerald-400">
                    env configured
                  </span>
                )}
              </span>
              <a
                href="https://build.nvidia.com/"
                target="_blank"
                rel="noreferrer"
                className="text-[11px] text-accent hover:underline"
              >
                Get free key ↗
              </a>
            </div>
            <div className="flex gap-2">
              <input
                type="password"
                value={draft.nvidiaApiKey || ""}
                onChange={(e) => setDraft({ ...draft, nvidiaApiKey: e.target.value })}
                placeholder="nvapi-..."
                className="flex-1 rounded-lg border border-border bg-surface-elevated px-3 py-1.5 font-mono text-xs text-ink outline-none focus:border-accent"
              />
              <button
                type="button"
                onClick={() => handleTest("nvidia")}
                disabled={testing === "nvidia"}
                className="rounded-lg border border-border bg-surface-elevated px-3 py-1.5 text-xs font-medium text-ink transition hover:border-accent disabled:opacity-50"
              >
                {testing === "nvidia" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : "Test"}
              </button>
            </div>
            <input
              type="text"
              value={draft.nvidiaModel || ""}
              onChange={(e) => setDraft({ ...draft, nvidiaModel: e.target.value })}
              placeholder="Model (default: meta/llama-3.1-8b-instruct)"
              className="w-full rounded-lg border border-border bg-surface-elevated px-3 py-1.5 font-mono text-[11px] text-ink focus:border-accent"
            />
            {testResult.nvidia && (
              <p
                className={`flex items-center gap-1.5 text-[11px] ${
                  testResult.nvidia.ok ? "text-emerald-400" : "text-rose-400"
                }`}
              >
                {testResult.nvidia.ok ? (
                  <CheckCircle2 className="h-3.5 w-3.5" />
                ) : (
                  <XCircle className="h-3.5 w-3.5" />
                )}
                {testResult.nvidia.msg}
              </p>
            )}
          </div>

          {/* OpenRouter */}
          <div className="space-y-2 rounded-lg border border-border-subtle bg-canvas/50 p-3.5">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold text-ink">
                OpenRouter API (Free Models)
                {envKeys.openrouter && (
                  <span className="ml-2 rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-medium text-emerald-400">
                    env configured
                  </span>
                )}
              </span>
              <a
                href="https://openrouter.ai/keys"
                target="_blank"
                rel="noreferrer"
                className="text-[11px] text-accent hover:underline"
              >
                Get free key ↗
              </a>
            </div>
            <div className="flex gap-2">
              <input
                type="password"
                value={draft.openrouterApiKey || ""}
                onChange={(e) => setDraft({ ...draft, openrouterApiKey: e.target.value })}
                placeholder="sk-or-v1-..."
                className="flex-1 rounded-lg border border-border bg-surface-elevated px-3 py-1.5 font-mono text-xs text-ink outline-none focus:border-accent"
              />
              <button
                type="button"
                onClick={() => handleTest("openrouter")}
                disabled={testing === "openrouter"}
                className="rounded-lg border border-border bg-surface-elevated px-3 py-1.5 text-xs font-medium text-ink transition hover:border-accent disabled:opacity-50"
              >
                {testing === "openrouter" ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  "Test"
                )}
              </button>
            </div>
            {testResult.openrouter && (
              <p
                className={`flex items-center gap-1.5 text-[11px] ${
                  testResult.openrouter.ok ? "text-emerald-400" : "text-rose-400"
                }`}
              >
                {testResult.openrouter.ok ? (
                  <CheckCircle2 className="h-3.5 w-3.5" />
                ) : (
                  <XCircle className="h-3.5 w-3.5" />
                )}
                {testResult.openrouter.msg}
              </p>
            )}
          </div>
          {/* Google Sheets Free Webhook */}
          <div className="space-y-2 rounded-lg border border-emerald-500/20 bg-emerald-500/5 p-3.5">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold text-ink">
                Google Sheets Push URL (Optional · $0 Apps Script)
              </span>
              <span className="text-[10px] text-emerald-300">No OAuth needed</span>
            </div>
            <input
              type="url"
              value={draft.sheetsWebhookUrl || ""}
              onChange={(e) => setDraft({ ...draft, sheetsWebhookUrl: e.target.value })}
              placeholder="https://script.google.com/macros/s/.../exec"
              className="w-full rounded-lg border border-border bg-surface-elevated px-3 py-1.5 font-mono text-xs text-ink focus:border-accent"
            />
            <input
              type="password"
              value={draft.sheetsWebhookSecret || ""}
              onChange={(e) => setDraft({ ...draft, sheetsWebhookSecret: e.target.value })}
              placeholder="Optional shared secret (matches WARPBAY_SECRET Script Property)"
              className="w-full rounded-lg border border-border bg-surface-elevated px-3 py-1.5 font-mono text-xs text-ink focus:border-accent"
            />
            <p className="text-[11px] text-ink-dim">
              Paste <code className="font-mono text-ink-muted">scripts/google_sheets_webhook.gs</code> into
              Google Sheet → Extensions → Apps Script → Deploy as Web App.
            </p>
          </div>
        </div>

        <div className="flex shrink-0 items-center justify-end gap-2 border-t border-border-subtle px-5 py-3.5">
          <button
            onClick={onClose}
            className="rounded-lg px-3.5 py-2 text-xs font-medium text-ink-muted transition hover:bg-surface-elevated hover:text-ink"
          >
            Cancel
          </button>
          <button
            onClick={() => {
              onSave(draft);
              onClose();
            }}
            className="wb-btn-primary rounded-lg px-4 py-2 text-xs font-semibold"
          >
            Save Settings
          </button>
        </div>
      </div>
    </div>
  );
}
