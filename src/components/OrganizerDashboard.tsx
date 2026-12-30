"use client";

import { useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Building2,
  Check,
  ChevronRight,
  Copy,
  Download,
  ExternalLink,
  Layers,
  Loader2,
  Mail,
  MessageSquare,
  Moon,
  Pause,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Send,
  Settings,
  ShieldCheck,
  Sparkles,
  Sun,
  Table2,
  Trash2,
} from "lucide-react";
import { buildCsv, buildTsvForSheets, sortRowsByScore } from "@/lib/export";
import { getRemainingUrls, isFailedOrBlockedRow } from "@/lib/row-helpers";
import {
  buildDomainCache,
  clearAllBatches,
  deleteBatchById,
  loadAllBatches,
  saveBatch,
} from "@/lib/storage";
import { AnalyzedRow, BatchJob, CrawlDepth, LLMConfig } from "@/lib/types";
import { getDeduplicationKey, parseAndDedupeUrls } from "@/lib/url-utils";
import { DataChatDrawer } from "./DataChatDrawer";
import { NewJobModal } from "./NewJobModal";
import { ParentOrganizerView } from "./ParentOrganizerView";
import { RowDetailDrawer } from "./RowDetailDrawer";
import { ScoreChart } from "./ScoreChart";
import { ScreeningOverview } from "./ScreeningOverview";
import { SettingsModal } from "./SettingsModal";

type ActiveNav = "jobs" | "directory";
type FilterTier =
  | "all"
  | "organizers"
  | "hybrid"
  | "agencies"
  | "dead"
  | "mismatch"
  | "blocked";

const STORAGE_CONFIG_KEY = "warpbay_llm_config_v1";
const STORAGE_THEME_KEY = "warpbay_theme_v1";

const DEFAULT_CONFIG: LLMConfig = {
  provider: "auto",
  geminiApiKey: "",
  groqApiKey: "",
  nvidiaApiKey: "",
  openrouterApiKey: "",
  sheetsWebhookUrl: "",
};

function scoreBadgeClass(score: number): string {
  if (score >= 70) return "bg-emerald-500/15 text-emerald-400 border-emerald-500/30";
  if (score >= 50) return "bg-amber-500/15 text-amber-300 border-amber-500/30";
  if (score >= 20) return "bg-slate-500/15 text-slate-300 border-slate-500/30";
  return "bg-rose-500/15 text-rose-400 border-rose-500/30";
}

function scoreBarClass(score: number): string {
  if (score >= 70) return "bg-emerald-400";
  if (score >= 50) return "bg-amber-400";
  if (score >= 20) return "bg-slate-400";
  return "bg-rose-400";
}

function typePillClass(type: string, score: number): string {
  const lower = type.toLowerCase();
  if (score >= 70 || lower.includes("organizer")) {
    return "border-emerald-500/20 bg-emerald-500/10 text-emerald-400";
  }
  if (score >= 50 || lower.includes("media") || lower.includes("hybrid")) {
    return "border-amber-500/20 bg-amber-500/10 text-amber-300";
  }
  if (score < 20 || lower.includes("dead") || lower.includes("sale") || lower.includes("parked")) {
    return "border-rose-500/20 bg-rose-500/10 text-rose-400";
  }
  return "border-border bg-surface-elevated text-ink-muted";
}

const PAGE_SIZE = 100;

export function OrganizerDashboard() {
  const [nav, setNav] = useState<ActiveNav>("jobs");
  const [theme, setTheme] = useState<"dark" | "light">("dark");

  const [rawInput, setRawInput] = useState("");
  const [batchName, setBatchName] = useState("");
  const [depth, setDepth] = useState<CrawlDepth>(2);
  const [chunkSize, setChunkSize] = useState(6);
  const [concurrency, setConcurrency] = useState(4);
  const [useCache, setUseCache] = useState(true);

  const [llmConfig, setLlmConfig] = useState<LLMConfig>(DEFAULT_CONFIG);
  const [envKeys, setEnvKeys] = useState({
    gemini: false,
    groq: false,
    nvidia: false,
    openrouter: false,
  });
  const [authState, setAuthState] = useState({
    authRequired: false,
    authConfigured: false,
    reviewerUnlocked: false,
  });
  const [apiNotice, setApiNotice] = useState<string | null>(null);

  const [newJobOpen, setNewJobOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [chatOpen, setChatOpen] = useState(false);

  const [batches, setBatches] = useState<BatchJob[]>([]);
  const [activeBatchId, setActiveBatchId] = useState<string | null>(null);
  const latestBatchRef = useRef<BatchJob | null>(null);

  const [isRunning, setIsRunning] = useState(false);
  const pauseRef = useRef(false);
  const startTimeRef = useRef<number>(0);
  const [progress, setProgress] = useState({ done: 0, total: 0 });
  const [currentChunkLabel, setCurrentChunkLabel] = useState("");
  const [speedStats, setSpeedStats] = useState({ rate: 0, etaSec: 0 });

  const [search, setSearch] = useState("");
  const deferredSearch = useDeferredValue(search);
  const [tablePage, setTablePage] = useState(0);
  const [filterTier, setFilterTier] = useState<FilterTier>("all");
  const [viewMode, setViewMode] = useState<"table" | "grouped">("table");
  const [includeRank, setIncludeRank] = useState(true);
  const [includeAddress, setIncludeAddress] = useState(false);
  const [copiedSheets, setCopiedSheets] = useState(false);
  const [pushingSheets, setPushingSheets] = useState(false);
  const [sheetsStatus, setSheetsStatus] = useState("");
  const [copiedEmailRowId, setCopiedEmailRowId] = useState<string | null>(null);
  const [selectedRow, setSelectedRow] = useState<{ row: AnalyzedRow; rank: number } | null>(null);
  const [selectedRowIds, setSelectedRowIds] = useState<Set<string>>(new Set());

  function fetchHealthStatus() {
    fetch("/api/health")
      .then((r) => r.json())
      .then((d) => {
        if (d?.envKeys) setEnvKeys(d.envKeys);
        setAuthState({
          authRequired: Boolean(d?.authRequired),
          authConfigured: Boolean(d?.authConfigured),
          reviewerUnlocked: Boolean(d?.reviewerUnlocked),
        });
      })
      .catch(() => {});
  }

  useEffect(() => {
    try {
      const savedConfig = localStorage.getItem(STORAGE_CONFIG_KEY);
      if (savedConfig) setLlmConfig({ ...DEFAULT_CONFIG, ...JSON.parse(savedConfig) });
      const savedTheme = localStorage.getItem(STORAGE_THEME_KEY) as "dark" | "light" | null;
      if (savedTheme === "light" || savedTheme === "dark") {
        setTheme(savedTheme);
        document.documentElement.classList.toggle("dark", savedTheme === "dark");
      }
    } catch {
      // ignore
    }

    loadAllBatches().then((loaded) => {
      if (loaded.length > 0) {
        setBatches(loaded);
        setActiveBatchId(loaded[0].id);
      }
    });

    fetchHealthStatus();
  }, []);

  function toggleTheme() {
    const next = theme === "dark" ? "light" : "dark";
    setTheme(next);
    document.documentElement.classList.toggle("dark", next === "dark");
    try {
      localStorage.setItem(STORAGE_THEME_KEY, next);
    } catch {
      // ignore
    }
  }

  function saveConfig(cfg: LLMConfig) {
    setLlmConfig(cfg);
    try {
      localStorage.setItem(STORAGE_CONFIG_KEY, JSON.stringify(cfg));
    } catch {
      // ignore
    }
  }

  const parsedInput = useMemo(() => parseAndDedupeUrls(rawInput), [rawInput]);

  const activeBatch = useMemo(
    () => batches.find((b) => b.id === activeBatchId) || null,
    [batches, activeBatchId]
  );

  useEffect(() => {
    if (activeBatch && activeBatch !== latestBatchRef.current) {
      latestBatchRef.current = activeBatch;
      void saveBatch(activeBatch).then((ok) => {
        if (!ok) {
          setApiNotice("Could not save batch to IndexedDB (browser storage full or restricted).");
        }
      });
    }
  }, [activeBatch]);

  const rankedResults = useMemo(() => {
    if (!activeBatch) return [];
    return sortRowsByScore(activeBatch.results);
  }, [activeBatch]);

  const metrics = useMemo(() => {
    const total = rankedResults.length;
    const organizers = rankedResults.filter((r) => r.score >= 70).length;
    const hybrid = rankedResults.filter((r) => r.score >= 50 && r.score < 70).length;
    const agencies = rankedResults.filter((r) => r.score >= 20 && r.score < 50).length;
    const dead = rankedResults.filter((r) => r.score < 20).length;
    const mismatch = rankedResults.filter((r) => r.emailDomainMismatch).length;
    const blocked = rankedResults.filter((r) => isFailedOrBlockedRow(r)).length;
    return { total, organizers, hybrid, agencies, dead, mismatch, blocked };
  }, [rankedResults]);

  const filteredRows = useMemo(() => {
    const q = deferredSearch.trim().toLowerCase();
    return rankedResults
      .map((row, idx) => ({ row, rank: idx + 1 }))
      .filter(({ row }) => {
        if (filterTier === "organizers" && row.score < 70) return false;
        if (filterTier === "hybrid" && (row.score < 50 || row.score >= 70)) return false;
        if (filterTier === "agencies" && (row.score < 20 || row.score >= 50)) return false;
        if (filterTier === "dead" && row.score >= 20) return false;
        if (filterTier === "mismatch" && !row.emailDomainMismatch) return false;
        if (filterTier === "blocked" && !isFailedOrBlockedRow(row)) return false;
        if (!q) return true;
        return (
          row.website.toLowerCase().includes(q) ||
          row.companyOrEventName.toLowerCase().includes(q) ||
          row.type.toLowerCase().includes(q) ||
          row.eventType.toLowerCase().includes(q) ||
          row.organizerName.toLowerCase().includes(q) ||
          row.emails.join(" ").toLowerCase().includes(q) ||
          row.city.toLowerCase().includes(q) ||
          row.country.toLowerCase().includes(q) ||
          row.notes.toLowerCase().includes(q)
        );
      });
  }, [rankedResults, deferredSearch, filterTier]);

  const totalPages = Math.max(1, Math.ceil(filteredRows.length / PAGE_SIZE));
  const safePage = Math.min(tablePage, totalPages - 1);
  const pagedRows = useMemo(
    () => filteredRows.slice(safePage * PAGE_SIZE, (safePage + 1) * PAGE_SIZE),
    [filteredRows, safePage]
  );

  useEffect(() => {
    setTablePage(0);
  }, [deferredSearch, filterTier, activeBatchId]);

  const activeProviderLabel = useMemo(() => {
    if (llmConfig.provider === "heuristic") return "Heuristic · $0";
    const hasGroq = Boolean(llmConfig.groqApiKey?.trim() || envKeys.groq);
    const hasGemini = Boolean(llmConfig.geminiApiKey?.trim() || envKeys.gemini);
    const hasNvidia = Boolean(llmConfig.nvidiaApiKey?.trim() || envKeys.nvidia);
    if (llmConfig.provider === "gemini") return hasGemini ? "Gemini Free" : "Heuristic";
    if (llmConfig.provider === "groq") return hasGroq ? "Groq Free" : "Heuristic";
    if (llmConfig.provider === "nvidia") return hasNvidia ? "NVIDIA Free" : "Heuristic";
    if (hasGroq && hasGemini) return "Groq + Gemini";
    if (hasGroq) return "Groq Free";
    if (hasGemini) return "Gemini Free";
    if (hasNvidia) return "NVIDIA Free";
    return "Heuristic ($0)";
  }, [llmConfig, envKeys]);

  async function runChunkedAnalysis(batch: BatchJob, remainingUrlsOverride?: string[]) {
    pauseRef.current = false;
    setIsRunning(true);
    startTimeRef.current = Date.now();
    const remainingUrls =
      remainingUrlsOverride ?? getRemainingUrls(batch.urls, batch.results);
    const startIndex = Math.max(0, batch.urls.length - remainingUrls.length);
    setProgress({ done: startIndex, total: batch.urls.length });
    setSpeedStats({ rate: 0, etaSec: 0 });

    const effectiveDepth = batch.depth ?? depth;
    const effectiveChunkSize =
      effectiveDepth === 3 ? Math.min(chunkSize, 3) : Math.min(chunkSize, 8);
    const chunks: string[][] = [];
    for (let i = 0; i < remainingUrls.length; i += effectiveChunkSize) {
      chunks.push(remainingUrls.slice(i, i + effectiveChunkSize));
    }

    let accumulated = [...batch.results];
    let completedNow = 0;
    let nextChunkIdx = 0;
    const inFlightLimit = Math.min(3, chunks.length);

    async function processChunk(chunk: string[]) {
      try {
        const res = await fetch("/api/analyze-batch", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            urls: chunk,
            concurrency,
            timeoutMs: 6000,
            depth: batch.depth ?? depth,
            llmConfig,
          }),
        });
        if (res.status === 429 || res.status === 403 || res.status === 401) {
          const errJson = await res.json().catch(() => ({}));
          const msg = errJson.error || `HTTP ${res.status}`;
          setApiNotice(msg);
          if (res.status === 429) pauseRef.current = true;
          throw new Error(msg);
        }
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        return (data.results || []) as AnalyzedRow[];
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return chunk.map((u) => ({
          id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          website: u,
          companyOrEventName: u,
          type: "Error",
          eventType: "",
          score: 0,
          organizerName: "",
          emails: [],
          phones: [],
          address: "",
          city: "",
          state: "",
          country: "",
          notes: `Batch error: ${msg}`,
          status: "error" as const,
          siteState: "dead" as const,
          httpStatus: null,
          emailDomainMismatch: false,
          mismatchedEmailDomains: [],
          positiveSignals: [],
          negativeSignals: [],
          pagesCrawled: [],
          providerUsed: "heuristic",
          processedAt: new Date().toISOString(),
          error: msg,
        }));
      }
    }

    async function worker() {
      while (nextChunkIdx < chunks.length) {
        if (pauseRef.current) return;
        const myIdx = nextChunkIdx++;
        const chunk = chunks[myIdx];
        setCurrentChunkLabel(
          `Screening ${startIndex + completedNow}/${batch.urls.length}`
        );

        const chunkResults = await processChunk(chunk);
        accumulated = [...accumulated, ...chunkResults];
        completedNow += chunk.length;

        const doneCount = Math.min(startIndex + completedNow, batch.urls.length);
        const elapsedSec = Math.max((Date.now() - startTimeRef.current) / 1000, 0.5);
        const rate = completedNow / elapsedSec;
        const etaSec = rate > 0 ? Math.round((batch.urls.length - doneCount) / rate) : 0;

        setProgress({ done: doneCount, total: batch.urls.length });
        setSpeedStats({ rate: Number(rate.toFixed(1)), etaSec });

        setBatches((prev) =>
          prev.map((b) =>
            b.id === batch.id
              ? {
                  ...b,
                  results: accumulated,
                  processedCount: doneCount,
                  status: doneCount >= batch.urls.length ? "completed" : "running",
                  updatedAt: new Date().toISOString(),
                }
              : b
          )
        );
      }
    }

    await Promise.all(Array.from({ length: inFlightLimit }, () => worker()));

    if (pauseRef.current) {
      setBatches((prev) =>
        prev.map((b) =>
          b.id === batch.id
            ? { ...b, status: "paused", updatedAt: new Date().toISOString() }
            : b
        )
      );
      setIsRunning(false);
      setCurrentChunkLabel("Paused");
      return;
    }

    setIsRunning(false);
    setCurrentChunkLabel("");
  }

  async function handleStartBatch() {
    if (parsedInput.urls.length === 0) return;

    const cache = useCache ? buildDomainCache(batches) : new Map<string, AnalyzedRow>();
    const cachedRows: AnalyzedRow[] = [];
    const urlsToFetch: string[] = [];

    for (const u of parsedInput.urls) {
      const hit = cache.get(getDeduplicationKey(u));
      if (hit) {
        cachedRows.push({
          ...hit,
          id: `cache-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        });
      } else {
        urlsToFetch.push(u);
      }
    }

    const newBatch: BatchJob = {
      id: `batch-${Date.now()}`,
      name:
        batchName.trim() ||
        `Screening job · ${new Date().toLocaleDateString("en-GB", {
          day: "numeric",
          month: "short",
        })}`,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      totalUrls: parsedInput.urls.length,
      duplicatesRemoved: parsedInput.duplicatesRemoved,
      processedCount: cachedRows.length,
      status: urlsToFetch.length === 0 ? "completed" : "running",
      provider: llmConfig.provider,
      depth,
      urls: [...cachedRows.map((r) => r.website), ...urlsToFetch],
      results: cachedRows,
    };

    setBatches((prev) => [newBatch, ...prev]);
    setActiveBatchId(newBatch.id);
    setFilterTier("all");
    setSearch("");
    setNav("directory");
    setBatchName("");

    if (urlsToFetch.length === 0) {
      void saveBatch(newBatch);
      return;
    }

    await runChunkedAnalysis(newBatch, urlsToFetch);
  }

  async function handleRetryFailed() {
    if (!activeBatch || isRunning) return;
    const failedRows = activeBatch.results.filter((r) => isFailedOrBlockedRow(r));
    if (failedRows.length === 0) return;

    const failedIds = new Set(failedRows.map((r) => r.id));
    const retryUrls = failedRows.map((r) => r.website);
    const keepRows = activeBatch.results.filter((r) => !failedIds.has(r.id));

    const updatedBatch: BatchJob = {
      ...activeBatch,
      urls: [...keepRows.map((r) => r.website), ...retryUrls],
      results: keepRows,
      processedCount: keepRows.length,
      status: "running",
      updatedAt: new Date().toISOString(),
    };

    setBatches((prev) => prev.map((b) => (b.id === activeBatch.id ? updatedBatch : b)));
    await runChunkedAnalysis(updatedBatch, retryUrls);
  }

  function handleUpdateRow(updated: AnalyzedRow) {
    if (!activeBatch) return;
    setBatches((prev) =>
      prev.map((b) =>
        b.id === activeBatch.id
          ? {
              ...b,
              results: b.results.map((r) => (r.id === updated.id ? updated : r)),
              updatedAt: new Date().toISOString(),
            }
          : b
      )
    );
    setSelectedRow((prev) => (prev && prev.row.id === updated.id ? { ...prev, row: updated } : prev));
  }

  async function handlePushToSheets() {
    if (!activeBatch || rankedResults.length === 0) return;
    if (!llmConfig.sheetsWebhookUrl?.trim()) {
      setSettingsOpen(true);
      return;
    }
    setPushingSheets(true);
    setSheetsStatus("");
    try {
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (llmConfig.sheetsWebhookSecret?.trim()) {
        headers["X-WarpBay-Secret"] = llmConfig.sheetsWebhookSecret.trim();
      }
      const res = await fetch("/api/sheets-push", {
        method: "POST",
        headers,
        body: JSON.stringify({
          webhookUrl: llmConfig.sheetsWebhookUrl.trim(),
          sheetName: activeBatch.name.slice(0, 60),
          rows: rankedResults,
        }),
      });
      const data = await res.json();
      setSheetsStatus(data.ok ? `Pushed ${data.count}!` : data.error || "Failed");
    } catch (err) {
      setSheetsStatus(err instanceof Error ? err.message : "Failed");
    } finally {
      setPushingSheets(false);
      setTimeout(() => setSheetsStatus(""), 4000);
    }
  }

  function handleDownloadCsv() {
    if (!activeBatch || rankedResults.length === 0) return;
    const targetRows = getExportTargetRows();
    const csv = buildCsv(targetRows, { includeRank, includeAddress });
    const blob = new Blob(["\uFEFF" + csv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    const suffix = selectedRowList.length > 0 ? `-selected-${targetRows.length}` : "-ranked";
    a.download = `${activeBatch.name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}${suffix}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  }

  async function handleCopyForSheets() {
    if (rankedResults.length === 0) return;
    const tsv = buildTsvForSheets(getExportTargetRows(), { includeRank, includeAddress });
    await navigator.clipboard.writeText(tsv);
    setCopiedSheets(true);
    setTimeout(() => setCopiedSheets(false), 2000);
  }

  async function handleCopyRowEmails(e: React.MouseEvent, row: AnalyzedRow) {
    e.stopPropagation();
    if (row.emails.length === 0) return;
    await navigator.clipboard.writeText(row.emails.join(", "));
    setCopiedEmailRowId(row.id);
    setTimeout(() => setCopiedEmailRowId(null), 1500);
  }

  function handleDeleteBatch(id: string) {
    void deleteBatchById(id);
    setBatches((prev) => {
      const next = prev.filter((b) => b.id !== id);
      if (activeBatchId === id) setActiveBatchId(next[0]?.id || null);
      return next;
    });
    setSelectedRowIds(new Set());
  }

  function handleDeleteBatches(ids: string[]) {
    const idSet = new Set(ids);
    ids.forEach((id) => void deleteBatchById(id));
    setBatches((prev) => {
      const next = prev.filter((b) => !idSet.has(b.id));
      if (activeBatchId && idSet.has(activeBatchId)) {
        setActiveBatchId(next[0]?.id || null);
      }
      return next;
    });
    setSelectedRowIds(new Set());
  }

  function handleExportBatches(ids: string[]) {
    const idSet = new Set(ids);
    const combined = batches
      .filter((b) => idSet.has(b.id))
      .flatMap((b) => b.results);
    if (combined.length === 0) return;
    const csv = buildCsv(combined, { includeRank, includeAddress });
    const blob = new Blob(["\uFEFF" + csv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `warpbay-selected-${ids.length}-jobs.csv`;
    a.click();
    URL.revokeObjectURL(url);
  }

  function handleClearAllData() {
    void clearAllBatches();
    setBatches([]);
    setActiveBatchId(null);
    setSelectedRowIds(new Set());
    setSelectedRow(null);
    latestBatchRef.current = null;
  }

  const visibleRowIds = filteredRows.map((x) => x.row.id);
  const selectedRowList = Array.from(selectedRowIds).filter((id) =>
    rankedResults.some((r) => r.id === id)
  );
  const allVisibleRowsSelected =
    visibleRowIds.length > 0 && visibleRowIds.every((id) => selectedRowIds.has(id));

  function toggleRowSelect(e: React.MouseEvent, id: string) {
    e.stopPropagation();
    setSelectedRowIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function toggleAllVisibleRows() {
    setSelectedRowIds((prev) => {
      const next = new Set(prev);
      if (allVisibleRowsSelected) {
        visibleRowIds.forEach((id) => next.delete(id));
      } else {
        visibleRowIds.forEach((id) => next.add(id));
      }
      return next;
    });
  }

  function handleDeleteSelectedRows(ids?: string[]) {
    if (!activeBatch) return;
    const targetIds = new Set(ids ?? selectedRowList);
    if (targetIds.size === 0) return;
    setBatches((prev) =>
      prev.map((b) =>
        b.id === activeBatch.id
          ? {
              ...b,
              results: b.results.filter((r) => !targetIds.has(r.id)),
              updatedAt: new Date().toISOString(),
            }
          : b
      )
    );
    setSelectedRowIds((prev) => {
      const next = new Set(prev);
      targetIds.forEach((id) => next.delete(id));
      return next;
    });
    if (selectedRow && targetIds.has(selectedRow.row.id)) setSelectedRow(null);
  }

  function getExportTargetRows(): AnalyzedRow[] {
    if (selectedRowList.length > 0) {
      const idSet = new Set(selectedRowList);
      return rankedResults.filter((r) => idSet.has(r.id));
    }
    return rankedResults;
  }

  function refreshFromStorage() {
    void loadAllBatches().then((loaded) => setBatches(loaded));
  }

  const effectivePct =
    progress.total > 0 ? Math.round((progress.done / progress.total) * 100) : 0;

  return (
    <div className="flex min-h-screen bg-canvas text-ink">
      {/* Left Obsidian Sidebar */}
      <aside className="sticky top-0 hidden h-screen w-[232px] shrink-0 flex-col justify-between border-r border-border-subtle bg-sidebar px-3.5 py-4 md:flex">
        <div>
          {/* Wordmark */}
          <div className="px-2 pb-6">
            <div className="text-[22px] font-bold tracking-tight leading-none">
              <span className="text-ink">Warp</span>
              <span className="text-accent">Bay</span>
            </div>
            <div className="mt-1.5 text-[11px] text-ink-dim">Lead intelligence</div>
          </div>

          {/* Research nav */}
          <div className="space-y-1">
            <div className="px-2.5 pb-1.5 text-[10px] font-medium uppercase tracking-wider text-ink-dim">
              Research
            </div>
            <button
              type="button"
              onClick={() => setNav("jobs")}
              className={`btn-tactile flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-[13px] font-medium ${
                nav === "jobs"
                  ? "border border-violet-500/25 bg-violet-500/15 text-ink"
                  : "border border-transparent text-ink-muted hover:bg-surface-elevated hover:text-ink"
              }`}
            >
              <Layers className={`h-4 w-4 ${nav === "jobs" ? "text-accent" : "text-ink-dim"}`} />
              Screening jobs
            </button>
            <button
              type="button"
              onClick={() => setNav("directory")}
              className={`btn-tactile flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-[13px] font-medium ${
                nav === "directory"
                  ? "border border-violet-500/25 bg-violet-500/15 text-ink"
                  : "border border-transparent text-ink-muted hover:bg-surface-elevated hover:text-ink"
              }`}
            >
              <Building2 className={`h-4 w-4 ${nav === "directory" ? "text-accent" : "text-ink-dim"}`} />
              Lead directory
            </button>
          </div>

          {/* Management nav */}
          <div className="mt-6 space-y-1">
            <div className="px-2.5 pb-1.5 text-[10px] font-medium uppercase tracking-wider text-ink-dim">
              Management
            </div>
            <button
              type="button"
              onClick={() => setChatOpen(true)}
              className="btn-tactile flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-[13px] font-medium text-ink-muted hover:bg-surface-elevated hover:text-ink"
            >
              <MessageSquare className="h-4 w-4 text-ink-dim" />
              Ask Data (AI)
            </button>
            <button
              type="button"
              onClick={() => setSettingsOpen(true)}
              className="btn-tactile flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-[13px] font-medium text-ink-muted hover:bg-surface-elevated hover:text-ink"
            >
              <Settings className="h-4 w-4 text-ink-dim" />
              Admin console
            </button>
          </div>
        </div>

        {/* Sidebar Footer */}
        <div className="space-y-3 border-t border-border-subtle pt-3">
          <div className="flex items-center gap-2 px-2 text-[11px] text-ink-dim">
            <span className="wb-pulse-dot h-1.5 w-1.5 rounded-full bg-emerald-400" aria-hidden="true" />
            <ShieldCheck className="h-3.5 w-3.5 text-emerald-400/80" aria-hidden="true" />
            <span>$0 Free Stack</span>
          </div>
          <div className="flex items-center gap-2.5 rounded-lg px-2 py-1.5">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-surface-elevated text-xs font-semibold text-ink">
              S
            </div>
            <div className="min-w-0">
              <div className="truncate text-xs font-medium text-ink">Administrator</div>
              <div className="truncate font-mono text-[10px] text-ink-dim">
                {activeProviderLabel}
              </div>
            </div>
          </div>
        </div>
      </aside>

      {/* Main Content Area */}
      <div className="flex min-w-0 flex-1 flex-col">
        {/* Top Breadcrumb Bar */}
        <header className="wb-chrome sticky top-0 z-30 flex h-[54px] items-center justify-between border-b border-border-subtle px-5">
          <div className="flex items-center gap-2 text-xs">
            <span className="text-ink-dim">Lead intelligence</span>
            <ChevronRight className="h-3.5 w-3.5 text-ink-dim" aria-hidden="true" />
            <span className="font-medium text-ink">
              {nav === "jobs" ? "Screening jobs" : "Lead directory"}
            </span>
            {isRunning && (
              <span
                aria-live="polite"
                className="animate-fade-in ml-2 inline-flex items-center gap-1.5 rounded-full border border-violet-500/30 bg-violet-500/15 px-2.5 py-0.5 font-mono text-[10px] text-violet-300"
              >
                <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
                {currentChunkLabel} ({effectivePct}%)
                {speedStats.rate > 0 && ` · ${speedStats.rate}/s · ETA ~${speedStats.etaSec}s`}
              </span>
            )}
          </div>

          <div className="flex items-center gap-2">
            {/* Mobile view switcher */}
            <div className="flex rounded-lg border border-border bg-surface p-0.5 md:hidden">
              <button
                type="button"
                onClick={() => setNav("jobs")}
                className={`rounded px-2 py-1 text-[11px] ${nav === "jobs" ? "bg-accent-strong text-white" : "text-ink-muted"}`}
              >
                Jobs
              </button>
              <button
                type="button"
                onClick={() => setNav("directory")}
                className={`rounded px-2 py-1 text-[11px] ${nav === "directory" ? "bg-accent-strong text-white" : "text-ink-muted"}`}
              >
                Leads
              </button>
            </div>
            <button
              type="button"
              onClick={() => setChatOpen(true)}
              className="btn-tactile inline-flex h-8 items-center gap-1.5 rounded-lg border border-border bg-surface px-2.5 text-xs font-medium text-ink-muted hover:border-accent hover:text-ink"
              title="Ask Data (AI)"
            >
              <Sparkles className="h-3.5 w-3.5 text-accent" />
              <span className="hidden sm:inline">Ask Data</span>
            </button>
            <button
              type="button"
              onClick={toggleTheme}
              className="btn-tactile flex h-8 w-8 items-center justify-center rounded-lg border border-border bg-surface text-ink-muted hover:border-accent hover:text-ink"
              aria-label="Toggle dark/light theme"
            >
              {theme === "dark" ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
            </button>
          </div>
        </header>

        <main id="main-content" className="mx-auto flex w-full max-w-[1440px] flex-1 flex-col gap-5 px-5 py-6 sm:px-7">
          {apiNotice && (
            <div
              role="status"
              aria-live="polite"
              className="animate-float-in flex items-center justify-between gap-3 rounded-xl border border-amber-500/35 bg-amber-500/10 px-4 py-2.5 text-xs text-amber-200"
            >
              <div className="flex items-center gap-2">
                <AlertTriangle className="h-4 w-4 shrink-0 text-amber-400" aria-hidden="true" />
                <span>{apiNotice}</span>
              </div>
              <button
                type="button"
                onClick={() => setApiNotice(null)}
                className="text-[11px] font-medium text-amber-300 hover:underline"
              >
                Dismiss
              </button>
            </div>
          )}
          {/* Hero Header matching reference */}
          <div className="flex flex-wrap items-end justify-between gap-4">
            <div>
              <div className="text-[11px] font-medium text-ink-dim">
                Lead intelligence / Research
              </div>
              <h1 className="mt-1 text-3xl font-bold tracking-tight text-ink">
                {nav === "jobs" ? "Screening jobs" : "Lead directory"}
              </h1>
              <p className="mt-1 text-sm text-ink-muted">
                {nav === "jobs"
                  ? "Monitor every screening batch and take action on qualified results."
                  : activeBatch
                  ? `${activeBatch.name} · Ranked highest organiser probability first`
                  : "Browse and export confirmed B2B event organisers."}
              </p>
            </div>

            <div className="flex items-center gap-2.5">
              {isRunning ? (
                <button
                  type="button"
                  onClick={() => {
                    pauseRef.current = true;
                  }}
                  className="btn-tactile inline-flex items-center gap-1.5 rounded-lg border border-amber-500/40 bg-amber-500/15 px-3.5 py-2 text-xs font-semibold text-amber-300"
                >
                  <Pause className="h-3.5 w-3.5" />
                  Pause
                </button>
              ) : (
                activeBatch?.status === "paused" && (
                  <button
                    type="button"
                    onClick={() => void runChunkedAnalysis(activeBatch)}
                    className="btn-tactile inline-flex items-center gap-1.5 rounded-lg border border-emerald-500/40 bg-emerald-500/15 px-3.5 py-2 text-xs font-semibold text-emerald-400"
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                    Resume
                  </button>
                )
              )}
              <button
                type="button"
                onClick={refreshFromStorage}
                className="btn-tactile inline-flex items-center gap-1.5 rounded-lg border border-border bg-surface px-3.5 py-2 text-xs font-medium text-ink hover:bg-surface-elevated"
              >
                <RefreshCw className="h-3.5 w-3.5" />
                Refresh
              </button>
              <button
                type="button"
                onClick={() => setNewJobOpen(true)}
                className="wb-btn-primary inline-flex items-center gap-1.5 rounded-lg px-4 py-2 text-xs font-semibold"
              >
                <Plus className="h-3.5 w-3.5" />
                New job
              </button>
            </div>
          </div>

          {/* VIEW 1: Screening Jobs Overview (faithful to screenshot!) */}
          {nav === "jobs" ? (
            <ScreeningOverview
              batches={batches}
              onOpenBatch={(id) => {
                setActiveBatchId(id);
                setFilterTier("all");
                setNav("directory");
              }}
              onOpenDirectory={(tier) => {
                setFilterTier(tier || "all");
                setNav("directory");
              }}
              onDeleteBatch={handleDeleteBatch}
              onDeleteBatches={handleDeleteBatches}
              onExportBatches={handleExportBatches}
              onClearAllData={handleClearAllData}
              onNewJob={() => setNewJobOpen(true)}
            />
          ) : (
            /* VIEW 2: Full Ranked Lead Directory */
            <div className="flex flex-1 flex-col gap-4 animate-float-in">
              {activeBatch && rankedResults.length > 0 && (
                <ScoreChart rows={rankedResults} onFilterSelect={(t) => setFilterTier(t)} />
              )}

              {/* Results Card */}
              <section className="wb-card flex flex-1 flex-col overflow-hidden rounded-2xl">
                {/* Toolbar */}
                <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border-subtle px-5 py-3.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <div className="relative w-56">
                      <Search className="pointer-events-none absolute left-3 top-2 h-3.5 w-3.5 text-ink-dim" aria-hidden="true" />
                      <input
                        type="text"
                        name="leadSearch"
                        aria-label="Search leads"
                        autoComplete="off"
                        value={search}
                        onChange={(e) => setSearch(e.target.value)}
                        placeholder="Search company, email, city…"
                        className="w-full rounded-lg border border-border bg-surface-elevated py-1.5 pl-8 pr-3 text-xs text-ink placeholder:text-ink-dim focus:border-accent"
                      />
                    </div>

                    <select
                      aria-label="Filter leads by tier"
                      value={filterTier}
                      onChange={(e) => setFilterTier(e.target.value as FilterTier)}
                      className="rounded-lg border border-border bg-surface-elevated px-2.5 py-1.5 text-xs text-ink focus:border-accent"
                    >
                      <option value="all">All ({metrics.total})</option>
                      <option value="organizers">Confirmed 70+ ({metrics.organizers})</option>
                      <option value="hybrid">Needs review 50–69 ({metrics.hybrid})</option>
                      <option value="agencies">Not organiser 20–49 ({metrics.agencies})</option>
                      <option value="mismatch">Domain differs ({metrics.mismatch})</option>
                      <option value="blocked">Blocked ({metrics.blocked})</option>
                      <option value="dead">Failed / Dead &lt;20 ({metrics.dead})</option>
                    </select>

                    {batches.length > 1 && (
                      <select
                        aria-label="Select screening batch"
                        value={activeBatchId || ""}
                        onChange={(e) => {
                          setActiveBatchId(e.target.value);
                          setSelectedRowIds(new Set());
                        }}
                        className="max-w-[200px] rounded-lg border border-border bg-surface-elevated px-2.5 py-1.5 text-xs text-ink focus:border-accent"
                      >
                        {batches.map((b) => (
                          <option key={b.id} value={b.id}>
                            {b.name}
                          </option>
                        ))}
                      </select>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <div className="inline-flex rounded-lg border border-border-subtle bg-canvas p-0.5">
                      <button
                        type="button"
                        onClick={() => setViewMode("table")}
                        className={`inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium transition ${
                          viewMode === "table"
                            ? "bg-surface-elevated text-ink"
                            : "text-ink-dim hover:text-ink"
                        }`}
                      >
                        <Table2 className="h-3 w-3" />
                        Table
                      </button>
                      <button
                        type="button"
                        onClick={() => setViewMode("grouped")}
                        className={`inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium transition ${
                          viewMode === "grouped"
                            ? "bg-surface-elevated text-ink"
                            : "text-ink-dim hover:text-ink"
                        }`}
                      >
                        <Building2 className="h-3 w-3" />
                        Grouped
                      </button>
                    </div>

                    {metrics.blocked > 0 && !isRunning && (
                      <button
                        type="button"
                        onClick={() => void handleRetryFailed()}
                        className="btn-tactile inline-flex items-center gap-1.5 rounded-lg border border-amber-500/35 bg-amber-500/10 px-2.5 py-1.5 text-xs font-medium text-amber-300 hover:bg-amber-500/20"
                      >
                        <RefreshCw className="h-3.5 w-3.5" />
                        Retry ({metrics.blocked})
                      </button>
                    )}

                    <label className="hidden cursor-pointer items-center gap-1.5 text-[11px] text-ink-muted sm:flex">
                      <input
                        type="checkbox"
                        checked={includeRank}
                        onChange={(e) => setIncludeRank(e.target.checked)}
                        className="accent-violet-500"
                      />
                      Rank
                    </label>
                    <label className="hidden cursor-pointer items-center gap-1.5 text-[11px] text-ink-muted sm:flex">
                      <input
                        type="checkbox"
                        checked={includeAddress}
                        onChange={(e) => setIncludeAddress(e.target.checked)}
                        className="accent-violet-500"
                      />
                      Address
                    </label>

                    <button
                      type="button"
                      disabled={rankedResults.length === 0 || pushingSheets}
                      onClick={() => void handlePushToSheets()}
                      className="btn-tactile inline-flex items-center gap-1.5 rounded-lg border border-violet-500/30 bg-violet-500/10 px-2.5 py-1.5 text-xs font-medium text-violet-300 hover:bg-violet-500/20 disabled:opacity-40"
                    >
                      {pushingSheets ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Send className="h-3.5 w-3.5" />
                      )}
                      {sheetsStatus || "Push Sheets"}
                    </button>

                    <button
                      type="button"
                      disabled={rankedResults.length === 0}
                      onClick={() => void handleCopyForSheets()}
                      className="btn-tactile inline-flex items-center gap-1.5 rounded-lg border border-border bg-surface-elevated px-2.5 py-1.5 text-xs font-medium text-ink hover:border-accent disabled:opacity-40"
                    >
                      {copiedSheets ? (
                        <>
                          <Check className="h-3.5 w-3.5 text-emerald-400" />
                          Copied
                        </>
                      ) : (
                        <>
                          <Copy className="h-3.5 w-3.5" />
                          {selectedRowList.length > 0
                            ? `Copy (${selectedRowList.length})`
                            : "Copy TSV"}
                        </>
                      )}
                    </button>

                    <button
                      type="button"
                      disabled={rankedResults.length === 0}
                      onClick={handleDownloadCsv}
                      className="btn-tactile inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-40"
                    >
                      <Download className="h-3.5 w-3.5" />
                      {selectedRowList.length > 0
                        ? `CSV (${selectedRowList.length})`
                        : "CSV"}
                    </button>

                    {selectedRowList.length > 0 && (
                      <button
                        type="button"
                        onClick={() => handleDeleteSelectedRows()}
                        className="btn-tactile inline-flex items-center gap-1.5 rounded-lg border border-rose-500/40 bg-rose-500/15 px-2.5 py-1.5 text-xs font-semibold text-rose-300 hover:bg-rose-500/25"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                        Delete ({selectedRowList.length})
                      </button>
                    )}
                  </div>
                </div>

                {/* Live progress strip */}
                {isRunning && (
                  <div className="border-b border-border-subtle px-5 py-2.5">
                    <div className="h-1.5 w-full overflow-hidden rounded-full bg-surface-elevated">
                      <div
                        className="wb-progress-shimmer h-full w-full origin-left rounded-full bg-accent-strong transition-transform duration-300 ease-out"
                        style={{ transform: `scaleX(${effectivePct / 100})` }}
                      />
                    </div>
                  </div>
                )}

                {filteredRows.length === 0 ? (
                  <div className="flex flex-1 flex-col items-center justify-center py-20 text-center">
                    <p className="text-sm font-semibold text-ink">
                      {rankedResults.length === 0
                        ? "No leads in directory yet"
                        : "No rows match this filter"}
                    </p>
                    <p className="mt-1 text-xs text-ink-dim">
                      {rankedResults.length === 0
                        ? "Start a new screening job to populate your ranked organiser directory."
                        : "Reset your search or status filter above."}
                    </p>
                    {rankedResults.length === 0 && (
                      <button
                        type="button"
                        onClick={() => setNewJobOpen(true)}
                        className="wb-btn-primary mt-4 inline-flex items-center gap-1.5 rounded-lg px-4 py-2 text-xs font-semibold"
                      >
                        <Plus className="h-3.5 w-3.5" />
                        New job
                      </button>
                    )}
                  </div>
                ) : viewMode === "grouped" ? (
                  <ParentOrganizerView
                    items={filteredRows}
                    onSelectRow={(row, rank) => setSelectedRow({ row, rank })}
                  />
                ) : (
                  <div className="max-h-[calc(100vh-310px)] min-h-[360px] overflow-auto">
                    <table className="w-full border-collapse text-left text-xs">
                      <thead className="sticky top-0 z-20 bg-surface shadow-sm">
                        <tr className="border-b border-border text-[10px] font-semibold uppercase tracking-wider text-ink-dim">
                          <th className="sticky left-0 z-30 w-10 bg-surface px-2.5 py-3 text-center">
                            <input
                              type="checkbox"
                              checked={allVisibleRowsSelected}
                              onChange={toggleAllVisibleRows}
                              aria-label="Select all visible rows"
                              className="h-3.5 w-3.5 cursor-pointer accent-violet-500"
                            />
                          </th>
                          {includeRank && (
                            <th className="sticky left-10 z-30 w-12 bg-surface px-3 py-3 text-center">
                              Rank
                            </th>
                          )}
                          <th
                            className={`sticky z-30 min-w-[210px] bg-surface px-3.5 py-3 sticky-col-shadow ${
                              includeRank ? "left-[88px]" : "left-10"
                            }`}
                          >
                            Company / Event
                          </th>
                          <th className="min-w-[160px] px-3 py-3">Website</th>
                          <th className="min-w-[135px] px-3 py-3">Type</th>
                          <th className="min-w-[110px] px-3 py-3">Event Type</th>
                          <th className="w-24 px-3 py-3 text-center">Score</th>
                          <th className="min-w-[175px] px-3 py-3">Organizer Name</th>
                          <th className="min-w-[205px] px-3 py-3">Emails</th>
                          <th className="min-w-[135px] px-3 py-3">Phones</th>
                          {includeAddress && <th className="min-w-[185px] px-3 py-3">Address</th>}
                          <th className="min-w-[100px] px-3 py-3">City</th>
                          <th className="min-w-[90px] px-3 py-3">State</th>
                          <th className="min-w-[90px] px-3 py-3">Country</th>
                          <th className="min-w-[260px] px-3 py-3">Notes</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-border-subtle">
                        {pagedRows.map(({ row, rank }) => {
                          const isSelected = selectedRowIds.has(row.id);
                          return (
                          <tr
                            key={row.id}
                            onClick={() => setSelectedRow({ row, rank })}
                            className={`group cursor-pointer transition-colors ${
                              isSelected
                                ? "bg-violet-500/[0.08]"
                                : "hover:bg-surface-elevated/70"
                            }`}
                          >
                            <td
                              className={`sticky left-0 z-10 px-2.5 py-3 text-center ${
                                isSelected ? "bg-[var(--wb-selected)]" : "bg-surface group-hover:bg-surface-elevated"
                              }`}
                              onClick={(e) => toggleRowSelect(e, row.id)}
                            >
                              <input
                                type="checkbox"
                                checked={isSelected}
                                onChange={() => {}}
                                aria-label={`Select ${row.companyOrEventName}`}
                                className="h-3.5 w-3.5 cursor-pointer accent-violet-500"
                              />
                            </td>
                            {includeRank && (
                              <td
                                className={`sticky left-10 z-10 px-3 py-3 text-center font-mono text-[11px] text-ink-dim tabular-nums ${
                                  isSelected ? "bg-[var(--wb-selected)]" : "bg-surface group-hover:bg-surface-elevated"
                                }`}
                              >
                                {rank}
                              </td>
                            )}
                            <td
                              className={`sticky z-10 px-3.5 py-3 font-medium text-ink sticky-col-shadow ${
                                includeRank ? "left-[88px]" : "left-10"
                              } ${
                                isSelected ? "bg-[var(--wb-selected)]" : "bg-surface group-hover:bg-surface-elevated"
                              }`}
                            >
                              <div className="flex items-center gap-1.5">
                                <span className="max-w-[210px] truncate" title={row.companyOrEventName}>
                                  {row.companyOrEventName}
                                </span>
                                {row.emailDomainMismatch && (
                                  <span
                                    title={`Email domain differs: ${row.mismatchedEmailDomains.join(", ")}`}
                                    className="shrink-0 text-amber-400"
                                  >
                                    <AlertTriangle className="h-3.5 w-3.5" />
                                  </span>
                                )}
                                {row.leadStatus && (
                                  <span
                                    className={`shrink-0 rounded px-1.5 py-0.5 text-[9px] font-semibold uppercase ${
                                      row.leadStatus === "verified"
                                        ? "bg-emerald-500/15 text-emerald-400"
                                        : row.leadStatus === "contacted"
                                        ? "bg-violet-500/15 text-violet-300"
                                        : row.leadStatus === "review"
                                        ? "bg-amber-500/15 text-amber-300"
                                        : "bg-rose-500/15 text-rose-400"
                                    }`}
                                  >
                                    {row.leadStatus}
                                  </span>
                                )}
                              </div>
                            </td>
                            <td className="px-3 py-3 font-mono text-[11px] text-accent">
                              <a
                                href={row.website}
                                target="_blank"
                                rel="noreferrer"
                                onClick={(e) => e.stopPropagation()}
                                className="inline-flex max-w-[175px] items-center gap-1 truncate hover:underline"
                              >
                                <span className="truncate">
                                  {row.website.replace(/^https?:\/\/(www\.)?/i, "")}
                                </span>
                                <ExternalLink className="h-2.5 w-2.5 shrink-0 opacity-60" />
                              </a>
                            </td>
                            <td className="px-3 py-3">
                              <span
                                className={`inline-block rounded-md border px-2 py-0.5 text-[11px] font-medium ${typePillClass(
                                  row.type,
                                  row.score
                                )}`}
                              >
                                {row.type}
                              </span>
                            </td>
                            <td className="px-3 py-3 text-ink-dim">{row.eventType || "—"}</td>
                            <td className="px-3 py-3">
                              <div className="flex flex-col items-center gap-1">
                                <span
                                  className={`inline-block min-w-[40px] rounded-full border px-2 py-0.5 text-center font-mono text-[11px] font-semibold tabular-nums ${scoreBadgeClass(
                                    row.score
                                  )}`}
                                >
                                  {row.score}
                                </span>
                                <div className="h-1 w-12 overflow-hidden rounded-full bg-surface-elevated">
                                  <div
                                    className={`h-full w-full origin-left rounded-full ${scoreBarClass(row.score)}`}
                                    style={{ transform: `scaleX(${Math.max(0.04, row.score / 100)})` }}
                                  />
                                </div>
                              </div>
                            </td>
                            <td className="px-3 py-3 text-ink">
                              <div className="flex items-center gap-1.5">
                                <span className="max-w-[160px] truncate" title={row.organizerName}>
                                  {row.organizerName || "—"}
                                </span>
                                {row.emailDomainMismatch && (
                                  <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-wide text-amber-300">
                                    differs
                                  </span>
                                )}
                              </div>
                            </td>
                            <td className="px-3 py-3 font-mono text-[11px] text-ink-muted">
                              {row.emails.length > 0 ? (
                                <div className="flex items-center gap-1.5">
                                  <span className="max-w-[185px] truncate" title={row.emails.join(", ")}>
                                    {row.emails.join(", ")}
                                  </span>
                                  <button
                                    type="button"
                                    onClick={(e) => void handleCopyRowEmails(e, row)}
                                    className="shrink-0 rounded p-1 text-ink-dim opacity-0 transition-opacity hover:bg-surface-elevated hover:text-ink group-hover:opacity-100 focus-visible:opacity-100"
                                    aria-label={`Copy emails for ${row.companyOrEventName}`}
                                    title="Copy emails"
                                  >
                                    {copiedEmailRowId === row.id ? (
                                      <Check className="h-3 w-3 text-emerald-400" />
                                    ) : (
                                      <Mail className="h-3 w-3" />
                                    )}
                                  </button>
                                </div>
                              ) : (
                                <span className="text-ink-dim">—</span>
                              )}
                            </td>
                            <td className="px-3 py-3 font-mono text-[11px] text-ink-muted">
                              <div className="max-w-[145px] truncate" title={row.phones.join(", ")}>
                                {row.phones.join(", ") || "—"}
                              </div>
                            </td>
                            {includeAddress && (
                              <td className="px-3 py-3 text-ink-dim">
                                <div className="max-w-[195px] truncate" title={row.address}>
                                  {row.address || "—"}
                                </div>
                              </td>
                            )}
                            <td className="px-3 py-3 text-ink-muted">{row.city || "—"}</td>
                            <td className="px-3 py-3 text-ink-dim">{row.state || "—"}</td>
                            <td className="px-3 py-3 text-ink-muted">{row.country || "—"}</td>
                            <td className="px-3 py-3 text-ink-dim">
                              <div className="flex items-center gap-2">
                                <span className="max-w-[230px] truncate" title={row.notes}>
                                  {row.notes || "—"}
                                </span>
                                <span
                                  className={`shrink-0 rounded px-1.5 py-0.5 font-mono text-[9px] ${
                                    row.quoteVerified
                                      ? "bg-emerald-500/15 text-emerald-400"
                                      : "bg-surface-elevated text-ink-dim"
                                  }`}
                                  title={`Scored by ${row.providerUsed}${row.fallbackReason ? ` (${row.fallbackReason})` : ""}${row.quoteVerified ? " · Verified quote" : ""}`}
                                >
                                  {row.providerUsed.startsWith("groq")
                                    ? "Groq"
                                    : row.providerUsed.startsWith("gemini")
                                    ? "Gemini"
                                    : row.providerUsed.startsWith("nvidia")
                                    ? "NVIDIA"
                                    : row.providerUsed.startsWith("openrouter")
                                    ? "OR"
                                    : row.fallbackReason
                                    ? `Rule (${row.fallbackReason.slice(0, 10)})`
                                    : "Rule"}
                                </span>
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    handleDeleteSelectedRows([row.id]);
                                  }}
                                  className="ml-auto shrink-0 rounded p-1 text-ink-dim opacity-0 transition-opacity hover:bg-rose-500/15 hover:text-rose-400 group-hover:opacity-100 focus-visible:opacity-100"
                                  aria-label={`Delete ${row.companyOrEventName}`}
                                  title="Delete row"
                                >
                                  <Trash2 className="h-3.5 w-3.5" />
                                </button>
                              </div>
                            </td>
                          </tr>
                          );
                        })}
                      </tbody>
                    </table>
                    {totalPages > 1 && (
                      <div className="flex items-center justify-between border-t border-border-subtle bg-surface px-4 py-2.5 text-[11px] text-ink-dim">
                        <span className="font-mono tabular-nums">
                          Showing {safePage * PAGE_SIZE + 1}–
                          {Math.min((safePage + 1) * PAGE_SIZE, filteredRows.length)} of{" "}
                          {filteredRows.length.toLocaleString()}
                        </span>
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            disabled={safePage === 0}
                            onClick={() => setTablePage((p) => Math.max(0, p - 1))}
                            className="rounded-md border border-border bg-surface-elevated px-2.5 py-1 text-ink disabled:opacity-40"
                          >
                            Prev
                          </button>
                          <span className="font-mono tabular-nums">
                            {safePage + 1} / {totalPages}
                          </span>
                          <button
                            type="button"
                            disabled={safePage >= totalPages - 1}
                            onClick={() => setTablePage((p) => Math.min(totalPages - 1, p + 1))}
                            className="rounded-md border border-border bg-surface-elevated px-2.5 py-1 text-ink disabled:opacity-40"
                          >
                            Next
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </section>
            </div>
          )}
        </main>
      </div>

      <NewJobModal
        open={newJobOpen}
        onClose={() => setNewJobOpen(false)}
        rawInput={rawInput}
        setRawInput={setRawInput}
        batchName={batchName}
        setBatchName={setBatchName}
        depth={depth}
        setDepth={setDepth}
        chunkSize={chunkSize}
        setChunkSize={setChunkSize}
        concurrency={concurrency}
        setConcurrency={setConcurrency}
        useCache={useCache}
        setUseCache={setUseCache}
        onStart={() => void handleStartBatch()}
      />

      <SettingsModal
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        config={llmConfig}
        onSave={saveConfig}
        envKeys={envKeys}
        authState={authState}
        onAuthChange={fetchHealthStatus}
      />

      <RowDetailDrawer
        row={selectedRow?.row || null}
        rank={selectedRow?.rank ?? null}
        onClose={() => setSelectedRow(null)}
        onUpdateRow={handleUpdateRow}
      />

      <DataChatDrawer
        open={chatOpen}
        onClose={() => setChatOpen(false)}
        rows={rankedResults}
        llmConfig={llmConfig}
      />
    </div>
  );
}
