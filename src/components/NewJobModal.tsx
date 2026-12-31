"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { Loader2, Play, Upload, X } from "lucide-react";
import { SAMPLE_URLS } from "@/lib/sample-data";
import { CrawlDepth } from "@/lib/types";
import { parseAndDedupeUrls } from "@/lib/url-utils";

interface NewJobModalProps {
  open: boolean;
  serverManaged?: boolean;
  onClose: () => void;
  rawInput: string;
  setRawInput: (v: string) => void;
  batchName: string;
  setBatchName: (v: string) => void;
  depth: CrawlDepth;
  setDepth: (v: CrawlDepth) => void;
  chunkSize: number;
  setChunkSize: (v: number) => void;
  concurrency: number;
  setConcurrency: (v: number) => void;
  useCache: boolean;
  setUseCache: (v: boolean) => void;
  onStart: () => Promise<{ ok: boolean; error?: string }>;
}

const DEPTH_OPTIONS: Array<{
  value: CrawlDepth;
  title: string;
  badge?: string;
  description: string;
}> = [
  {
    value: 1,
    title: "Quick homepage",
    description: "Fast check. May miss events and contacts on other pages.",
  },
  {
    value: 2,
    title: "Company and events",
    badge: "Recommended",
    description: "Recommended for lead research. Checks contacts, portfolios and event pages.",
  },
  {
    value: 3,
    title: "Linked sites",
    description: "Also visits linked sites. External pages cannot prove ownership.",
  },
];

export function NewJobModal({
  open,
  serverManaged = false,
  onClose,
  rawInput,
  setRawInput,
  batchName,
  setBatchName,
  depth,
  setDepth,
  chunkSize,
  setChunkSize,
  concurrency,
  setConcurrency,
  useCache,
  setUseCache,
  onStart,
}: NewJobModalProps) {
  const [dragging, setDragging] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState("");
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const fileRef = useRef<HTMLInputElement>(null);
  const submittedCount = useRef(0);
  const submittingRef = useRef(false);

  const parsed = useMemo(() => parseAndDedupeUrls(rawInput), [rawInput]);

  function closeModal() {
    setSubmitError("");
    setElapsedSeconds(0);
    onClose();
  }

  useEffect(() => {
    if (!open) return;
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape" && !submitting) closeModal();
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose, submitting]);

  useEffect(() => {
    if (!submitting) return;
    const startedAt = Date.now();
    const timer = window.setInterval(() => setElapsedSeconds(Math.floor((Date.now() - startedAt) / 1000)), 1000);
    return () => window.clearInterval(timer);
  }, [submitting]);

  if (!open) return null;

  function handleFile(file: File) {
    if (submittingRef.current) return;
    const reader = new FileReader();
    reader.onload = () => {
      if (submittingRef.current) return;
      const content = String(reader.result || "");
      setRawInput(rawInput ? `${rawInput}\n${content}` : content);
    };
    reader.readAsText(file);
  }

  async function startScreening() {
    if (submittingRef.current || parsed.urls.length === 0) return;
    submittingRef.current = true;
    setSubmitting(true);
    setSubmitError("");
    setElapsedSeconds(0);
    submittedCount.current = parsed.urls.length;
    try {
      const result = await onStart();
      if (!result.ok) {
        setSubmitError(result.error || "Could not create the job. Please try again.");
        return;
      }
      closeModal();
    } catch (error) {
      setSubmitError(error instanceof Error ? error.message : "Could not create the job. Please try again.");
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  }

  return (
    <div
      className="animate-fade-in fixed inset-0 z-50 flex items-center justify-center bg-black/65 p-4 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-labelledby="new-job-title"
      aria-busy={submitting}
      onClick={(e) => {
        if (e.target === e.currentTarget && !submitting) closeModal();
      }}
    >
      <div
        className={`glass-panel animate-modal-in max-h-[92vh] w-full max-w-2xl overflow-y-auto rounded-2xl border p-6 shadow-2xl ${
          dragging ? "border-accent ring-2 ring-violet-500/30" : "border-border"
        }`}
        onDragOver={(e) => {
          e.preventDefault();
          if (!submitting) setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragging(false);
          if (submitting) return;
          const f = e.dataTransfer.files?.[0];
          if (f) handleFile(f);
        }}
      >
        <div className="mb-4 flex items-start justify-between">
          <div>
            <h2 id="new-job-title" className="text-lg font-semibold text-ink">
              New screening job
            </h2>
            <p className="mt-0.5 text-xs text-ink-dim">
              Paste URLs or upload a CSV/TXT file. Duplicate websites are screened once.
              {parsed.unsupportedEmailCount > 0 && (
                <span className="block">{parsed.unsupportedEmailCount} public mailbox addresses need a company website.</span>
              )}
            </p>
          </div>
          <button
            type="button"
            onClick={closeModal}
            disabled={submitting}
            aria-label="Close new screening job modal"
            className="btn-tactile rounded-lg p-1.5 text-ink-muted hover:bg-surface-elevated hover:text-ink"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        <div className="mb-3 flex flex-wrap items-center gap-2">
          <input
            type="text"
            name="batchName"
            autoComplete="off"
            aria-label="Job name"
            value={batchName}
            disabled={submitting}
            onChange={(e) => setBatchName(e.target.value)}
            placeholder="Job name (e.g. Meta benchmark v5)…"
            className="min-w-[200px] flex-1 rounded-lg border border-border bg-canvas px-3 py-2 text-xs text-ink focus:border-accent"
          />
          <button
            type="button"
            onClick={() => setRawInput(SAMPLE_URLS)}
            disabled={submitting}
            className="btn-tactile rounded-lg border border-border bg-surface-elevated px-3 py-2 text-xs font-medium text-ink-muted hover:border-accent hover:text-ink"
          >
            Load 15 samples
          </button>
          <button
            type="button"
            onClick={() => fileRef.current?.click()}
            disabled={submitting}
            className="btn-tactile inline-flex items-center gap-1.5 rounded-lg border border-border bg-surface-elevated px-3 py-2 text-xs font-medium text-ink-muted hover:border-accent hover:text-ink"
          >
            <Upload className="h-3.5 w-3.5" />
            Upload CSV/TXT
          </button>
          <input
            ref={fileRef}
            type="file"
            disabled={submitting}
            accept=".csv,.txt"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) handleFile(f);
              e.target.value = "";
            }}
            className="hidden"
          />
        </div>

        <textarea
          name="urls"
          aria-label="Website URLs to screen"
          spellCheck={false}
          value={rawInput}
          disabled={submitting}
          onChange={(e) => setRawInput(e.target.value)}
          rows={7}
          placeholder={
            "https://www.cems-global.com\nhttps://www.giftsworldexpo.com/\nhttps://www.hblfshow.com/\nhttps://www.hyve.group"
          }
          className="w-full resize-y rounded-xl border border-border bg-canvas px-3.5 py-2.5 font-mono text-xs leading-relaxed text-ink placeholder:text-ink-dim focus:border-accent"
        />

        {/* 02 CONFIGURATION — exact 3-depth selector */}
        <div className="mt-4 rounded-xl border border-border-subtle bg-canvas/50 p-4">
          <div className="mb-2.5 flex items-center gap-2">
            <span className="flex h-5 w-5 items-center justify-center rounded-full border border-violet-500/30 bg-violet-500/15 font-mono text-[10px] font-semibold text-violet-300">
              02
            </span>
            <span className="text-[10px] font-semibold uppercase tracking-wider text-ink-dim">
              Configuration · How thoroughly should we screen?
            </span>
          </div>

          <div className="space-y-2">
            {DEPTH_OPTIONS.map((opt) => {
              const active = depth === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  disabled={submitting}
                  onClick={() => setDepth(opt.value)}
                  className={`btn-tactile flex w-full items-start gap-3 rounded-xl border px-3.5 py-2.5 text-left transition ${
                    active
                      ? "border-violet-500/70 bg-violet-500/12"
                      : "border-border-subtle bg-surface/60 hover:border-border"
                  }`}
                >
                  <span
                    className={`mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full border ${
                      active ? "border-accent" : "border-ink-dim"
                    }`}
                  >
                    {active && <span className="h-2 w-2 rounded-full bg-accent" />}
                  </span>
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="text-[13px] font-semibold text-ink">{opt.title}</span>
                      {opt.badge && (
                        <span className="text-[10px] font-medium text-ink-muted">
                          {opt.badge}
                        </span>
                      )}
                    </div>
                    <p className="mt-0.5 text-[11px] text-ink-dim">{opt.description}</p>
                  </div>
                </button>
              );
            })}
          </div>
        </div>

        <div className="mt-3 flex flex-wrap items-center justify-between gap-3 text-xs">
          <div className="flex flex-wrap items-center gap-2.5">
            <span className="rounded-md bg-surface-elevated px-2.5 py-1 font-mono text-ink tabular-nums">
              {parsed.urls.length} unique URLs
            </span>
            {parsed.duplicatesRemoved > 0 && (
              <span className="rounded-md bg-amber-500/15 px-2.5 py-1 font-mono text-amber-300 tabular-nums">
                {parsed.duplicatesRemoved} duplicates removed
              </span>
            )}
            {serverManaged ? <span className="text-ink-dim">Pacing, caching and AI batches are managed by the server.</span> : <>
            <label className="flex items-center gap-1.5 text-ink-muted">
              Chunk
              <select
                value={chunkSize}
                disabled={submitting}
                onChange={(e) => setChunkSize(Number(e.target.value))}
                className="rounded border border-border bg-canvas px-1.5 py-1 font-mono text-xs text-ink focus:border-accent"
              >
                <option value={4}>4</option>
                <option value={6}>6</option>
                <option value={8}>8</option>
              </select>
            </label>
            <label className="flex items-center gap-1.5 text-ink-muted">
              Parallel
              <select
                value={concurrency}
                disabled={submitting}
                onChange={(e) => setConcurrency(Number(e.target.value))}
                className="rounded border border-border bg-canvas px-1.5 py-1 font-mono text-xs text-ink focus:border-accent"
              >
                <option value={2}>2</option>
                <option value={4}>4</option>
                <option value={6}>6</option>
              </select>
            </label>
            <label className="flex cursor-pointer items-center gap-1.5 text-ink-muted">
              <input
                type="checkbox"
                checked={useCache}
                disabled={submitting}
                onChange={(e) => setUseCache(e.target.checked)}
                className="accent-violet-500"
              />
              Reuse existing results
            </label>
            </>}
          </div>
        </div>

        {submitting && (
          <div role="status" className="mt-5 rounded-xl border border-violet-500/25 bg-violet-500/10 p-3 text-sm text-ink">
            <div className="flex items-center gap-2"><Loader2 className="h-4 w-4 animate-spin text-violet-300" aria-hidden="true" /> Creating job for {submittedCount.current.toLocaleString()} URLs…</div>
            <p className="mt-1 text-xs text-ink-muted">Waiting for the server to confirm that the job is saved. {elapsedSeconds >= 5 ? "Large uploads can take longer." : ""} <span aria-hidden="true">{Math.floor(elapsedSeconds / 60)}m {elapsedSeconds % 60}s elapsed</span></p>
          </div>
        )}
        {submitError && <p role="alert" className="mt-5 rounded-xl border border-rose-500/30 bg-rose-500/10 p-3 text-sm text-rose-200">{submitError}</p>}

        <div className="mt-5 flex items-center justify-end gap-2 border-t border-border-subtle pt-4">
          <button
            type="button"
            onClick={closeModal}
            disabled={submitting}
            className="btn-tactile rounded-lg px-4 py-2 text-xs font-medium text-ink-muted hover:bg-surface-elevated hover:text-ink"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={parsed.urls.length === 0 || submitting}
            onClick={() => void startScreening()}
            className="wb-btn-primary inline-flex items-center gap-1.5 rounded-lg px-4 py-2 text-xs font-semibold disabled:cursor-not-allowed disabled:opacity-40"
          >
            {submitting ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> : <Play className="h-3.5 w-3.5 fill-current" aria-hidden="true" />}
            {submitting ? "Creating job…" : `Start screening (${parsed.urls.length})`}
          </button>
        </div>
      </div>
    </div>
  );
}
