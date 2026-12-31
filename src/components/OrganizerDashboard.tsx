"use client";

import { useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  Building2,
  Check,
  ChevronRight,
  Copy,
  Download,
  ExternalLink,
  Layers,
  LogOut,
  Loader2,
  Mail,
  Maximize2,
  MessageSquare,
  Minimize2,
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
import { businessScore, classificationDecision, summarizeClassifications, getRemainingUrls, isFailedOrBlockedRow, isLegacyBatchTransportError, markInterruptedLegacyJobs, prepareLegacyRetry } from "@/lib/row-helpers";
import {
  buildDomainCache,
  clearAllBatches,
  deleteBatchById,
  loadAllBatches,
  saveBatch,
} from "@/lib/storage";
import { AnalyzedRow, BatchJob, CrawlDepth, LLMConfig } from "@/lib/types";
import { getDeduplicationKey, parseAndDedupeUrls } from "@/lib/url-utils";
import { minimumLegacyEtaSeconds, reserveLegacyBatchSlot } from "@/lib/legacy-batch-pacing";
import { DataChatDrawer } from "./DataChatDrawer";
import { DeleteConfirmationDialog } from "./DeleteConfirmationDialog";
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
  | "blocked"
  | "not_organiser"
  | "insufficient"
  | "unavailable";

type DeleteIntent = (
  | { kind: "jobs"; ids: string[] }
  | { kind: "rows"; jobId: string; ids: string[] }
  | { kind: "all" }
) & { title: string; description: string; confirmLabel: string };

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

function formatEta(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "calculating";
  const totalSeconds = Math.ceil(seconds);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const remainingSeconds = totalSeconds % 60;
  if (hours > 0) return `${hours}h ${minutes}m ${remainingSeconds}s`;
  if (minutes > 0) return `${minutes}m ${remainingSeconds}s`;
  return `${remainingSeconds}s`;
}

export function OrganizerDashboard({ account, onSignOut, accountNotice, onDismissAccountNotice }: {
  account?: { id: string; username: string }; onSignOut?: () => void;
  accountNotice?: string; onDismissAccountNotice?: () => void;
} = {}) {
  const queryClient = useQueryClient();
  const [nav, setNav] = useState<ActiveNav>("jobs");
  const [theme, setTheme] = useState<"dark" | "light">("dark");

  const [rawInput, setRawInput] = useState("");
  const [batchName, setBatchName] = useState("");
  const [depth, setDepth] = useState<CrawlDepth>(2);
  const [chunkSize, setChunkSize] = useState(6);
  const [concurrency, setConcurrency] = useState(4);
  const [useCache, setUseCache] = useState(false);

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
  const [submissionUsage, setSubmissionUsage] = useState<{ daily: number; monthly: number } | null>(null);
  const [importingHistory, setImportingHistory] = useState(false);

  const [newJobOpen, setNewJobOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [chatOpen, setChatOpen] = useState(false);

  const [batches, setBatches] = useState<BatchJob[]>([]);
  const [durableEnabled, setDurableEnabled] = useState(false);
  const [remotePage, setRemotePage] = useState(0);
  const [remoteCursors, setRemoteCursors] = useState<Array<string | null>>([null]);
  const [remoteNextCursor, setRemoteNextCursor] = useState<string | null>(null);
  const [remoteResultCount, setRemoteResultCount] = useState(0);
  const remoteLoadSeq = useRef(0);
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
  const [freshnessFilter, setFreshnessFilter] = useState("");
  const [contactFilter, setContactFilter] = useState("");
  const [viewMode, setViewMode] = useState<"table" | "grouped">("table");
  const [isTableExpanded, setIsTableExpanded] = useState(false);
  const [includeRank, setIncludeRank] = useState(true);
  const [includeAddress, setIncludeAddress] = useState(false);
  const [copiedSheets, setCopiedSheets] = useState(false);
  const [pushingSheets, setPushingSheets] = useState(false);
  const [sheetsStatus, setSheetsStatus] = useState("");
  const [copiedEmailRowId, setCopiedEmailRowId] = useState<string | null>(null);
  const [selectedRow, setSelectedRow] = useState<{ row: AnalyzedRow; rank: number } | null>(null);
  const [selectedRowIds, setSelectedRowIds] = useState<Set<string>>(new Set());
  const [deleteIntent, setDeleteIntent] = useState<DeleteIntent | null>(null);
  const [deleting, setDeleting] = useState(false);

  useEffect(() => {
    if (!isTableExpanded) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setIsTableExpanded(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isTableExpanded]);

  useEffect(() => {
    if (nav !== "directory") setIsTableExpanded(false);
  }, [nav]);

  async function invalidateRemote(jobId?: string) {
    await queryClient.invalidateQueries({ queryKey: ["jobs", account?.id] });
    if (jobId) {
      await queryClient.invalidateQueries({ queryKey: ["job", account?.id, jobId] });
      await queryClient.invalidateQueries({ queryKey: ["results", account?.id, jobId] });
    }
  }

  async function refreshServerJobs() {
    try {
      const data = await queryClient.fetchQuery({ queryKey: ["jobs", account?.id], staleTime: 2000,
        queryFn: async () => {
          const response = await fetch("/api/jobs", { cache: "no-store" });
          if (!response.ok) throw new Error(`Job backend HTTP ${response.status}`);
          return response.json() as Promise<{ jobs: Array<Partial<BatchJob> & { id: string; name: string; status: BatchJob["status"]; totalUrls: number; processedCount: number; createdAt: string; updatedAt: string }>;
            usage?: { daily: number; monthly: number } }>;
        } });
      if (data.usage) setSubmissionUsage(data.usage);
      setBatches((prev) => {
        const existing = new Map(prev.map((b) => [b.id, b]));
        const remote = data.jobs.map((j) => ({
          ...existing.get(j.id),
          ...j,
          id: j.id, name: j.name, createdAt: j.createdAt, updatedAt: j.updatedAt,
          totalUrls: j.totalUrls, duplicatesRemoved: j.duplicatesRemoved || 0,
          processedCount: j.processedCount, status: j.status, provider: j.provider || "auto",
          depth: j.depth || 2, urls: [], results: existing.get(j.id)?.results || [], remote: true,
          failedCount: j.failedCount || 0, resultCount: j.resultCount || 0,
          organizerCount: j.organizerCount || 0, hybridCount: j.hybridCount || 0,
          agencyCount: j.agencyCount || 0, lowScoreCount: j.lowScoreCount || 0, insufficientCount: j.insufficientCount || 0,
          mismatchCount: j.mismatchCount || 0, retryableCount: j.retryableCount || 0,
          failedResultCount: j.failedResultCount || 0, upcomingEventsCount: j.upcomingEventsCount || 0,
        } satisfies BatchJob));
        return [...remote, ...prev.filter((b) => !b.remote)];
      });
      setActiveBatchId((id) => id || data.jobs[0]?.id || null);
    } catch (error) {
      setApiNotice(error instanceof Error ? error.message : "Job backend unavailable");
    }
  }

  async function loadRemotePage(jobId: string, page = 0, cursor: string | null = null) {
    const sequence = ++remoteLoadSeq.current;
    const query = new URLSearchParams({ limit: String(PAGE_SIZE) });
    if (cursor) query.set("cursor", cursor);
    if (deferredSearch.trim()) query.set("search", deferredSearch.trim());
    if (filterTier !== "all") query.set("tier", filterTier);
    if (freshnessFilter) query.set("freshness", freshnessFilter);
    if (contactFilter) query.set("contact", contactFilter);
    const data = await queryClient.fetchQuery({ queryKey: ["results", account?.id, jobId, query.toString()], staleTime: 2000,
      queryFn: async () => {
        const response = await fetch(`/api/jobs/${jobId}/results?${query}`, { cache: "no-store" });
        if (!response.ok) throw new Error(`Results HTTP ${response.status}`);
        return response.json() as Promise<{ results: AnalyzedRow[]; nextCursor: string | null; totalCount: number }>;
      } });
    if (sequence !== remoteLoadSeq.current) return;
    setBatches((prev) => prev.map((b) => b.id === jobId ? { ...b, results: data.results } : b));
    setRemotePage(page);
    setRemoteNextCursor(data.nextCursor);
    setRemoteResultCount(data.totalCount);
    setRemoteCursors((prev) => { const next = [...prev]; next[page] = cursor; return next; });
  }

  async function refreshRemoteJob(jobId: string, reloadResults = true) {
    const status = await queryClient.fetchQuery({ queryKey: ["job", account?.id, jobId], staleTime: 2000,
      queryFn: async () => {
        const response = await fetch(`/api/jobs/${jobId}`, { cache: "no-store" });
        if (!response.ok) throw new Error(`Job status HTTP ${response.status}`);
        return response.json() as Promise<Partial<BatchJob> & { processedCount: number; totalUrls: number; status: BatchJob["status"] }>;
      } });
    setBatches((prev) => prev.map((b) => b.id === jobId ? { ...b, ...status, remote: true, urls: [] } : b));
    setProgress({ done: status.processedCount, total: status.totalUrls });
    setIsRunning(status.status === "running");
    setCurrentChunkLabel(status.status === "running" ? "Screening on server" : "");
    if (reloadResults) await loadRemotePage(jobId, 0, null);
  }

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
        if (d?.durableJobsConfigured) {
          setDurableEnabled(true);
          void refreshServerJobs();
        } else if (account) {
          setApiNotice("Cloud job backend is not configured. Your private records will not be stored in this browser.");
        }
      })
      .catch(() => {});
  }

  useEffect(() => {
    try {
      const savedConfig = account ? null : localStorage.getItem(STORAGE_CONFIG_KEY);
      if (savedConfig) setLlmConfig({ ...DEFAULT_CONFIG, ...JSON.parse(savedConfig) });
      const savedTheme = localStorage.getItem(STORAGE_THEME_KEY) as "dark" | "light" | null;
      if (savedTheme === "light" || savedTheme === "dark") {
        setTheme(savedTheme);
        document.documentElement.classList.toggle("dark", savedTheme === "dark");
      }
    } catch {
      // ignore
    }

    if (!account) {
      loadAllBatches().then((loaded) => {
        loaded = markInterruptedLegacyJobs(loaded);
        if (loaded.length > 0) {
          setBatches((prev) => [...prev.filter((b) => b.remote), ...loaded.filter((b) => !b.remote)]);
          setActiveBatchId((id) => id || loaded[0].id);
        }
      });
    }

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
    if (account) return; // Keep per-account provider credentials in memory only.
    try {
      localStorage.setItem(STORAGE_CONFIG_KEY, JSON.stringify(cfg));
    } catch {
      // ignore
    }
  }

  async function importLocalHistory() {
    if (!account || !durableEnabled || importingHistory) return;
    setImportingHistory(true);
    try {
      const historical = (await loadAllBatches()).filter((batch) => !batch.remote);
      if (!historical.length) { setApiNotice("No local screening history was found in this browser."); return; }
      let imported = 0;
      for (const batch of historical) {
        const rows = batch.results.length ? batch.results : [];
        for (let offset = 0; offset < Math.max(1, rows.length); offset += 50) {
          const response = await fetch("/api/account/import", {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ legacyJobId: batch.id, name: batch.name, depth: batch.depth,
              provider: batch.provider, createdAt: batch.createdAt, rows: rows.slice(offset, offset + 50) }),
          });
          if (!response.ok) throw new Error(`Import stopped at ${batch.name}: HTTP ${response.status}`);
        }
        imported++;
      }
      await invalidateRemote();
      await refreshServerJobs();
      setApiNotice(`Imported ${imported} local screening job${imported === 1 ? "" : "s"} into this account. Your local copy remains in this browser.`);
    } catch (error) {
      setApiNotice(error instanceof Error ? error.message : "History import failed");
    } finally { setImportingHistory(false); }
  }

  const parsedInput = useMemo(() => parseAndDedupeUrls(rawInput), [rawInput]);

  const activeBatch = useMemo(
    () => batches.find((b) => b.id === activeBatchId) || null,
    [batches, activeBatchId]
  );

  const activeRemoteJobId = activeBatch?.remote ? activeBatch.id : null;

  useEffect(() => {
    if (!durableEnabled || !activeRemoteJobId) return;
    setRemotePage(0);
    setRemoteCursors([null]);
    setRemoteNextCursor(null);
    void refreshRemoteJob(activeRemoteJobId).catch((error) => setApiNotice(String(error)));
  }, [durableEnabled, activeRemoteJobId]);

  useEffect(() => {
    if (!durableEnabled || !activeBatch?.remote || activeBatch.status !== "running") return;
    const timer = setInterval(() => {
      if (document.visibilityState !== "visible") return;
      void refreshRemoteJob(activeBatch.id, remotePage === 0).catch((error) => setApiNotice(String(error)));
    }, 2500);
    return () => clearInterval(timer);
  }, [durableEnabled, activeBatchId, activeBatch?.status, remotePage]);

  useEffect(() => {
    if (!account && activeBatch && !activeBatch.remote && activeBatch !== latestBatchRef.current) {
      latestBatchRef.current = activeBatch;
      void saveBatch(activeBatch).then((ok) => {
        if (!ok) {
          setApiNotice("Could not save batch to IndexedDB (browser storage full or restricted).");
        }
      });
    }
  }, [activeBatch]);

  const recentSuccess = activeBatch?.screeningMetrics?.recent ?? 0;
  const measuredRate = activeBatch?.remote && activeBatch.status === "running" &&
    Date.now() - new Date(activeBatch.createdAt).getTime() >= 300_000 && recentSuccess >= 5 &&
    !activeBatch.geminiPause && !activeBatch.providerRateLimitedCount && !activeBatch.providerConfigurationErrors ? recentSuccess / 5 : null;

  const rankedResults = useMemo(() => {
    if (!activeBatch) return [];
    return sortRowsByScore(activeBatch.results);
  }, [activeBatch]);
  const localClassificationSummary = useMemo(() => summarizeClassifications(activeBatch?.remote ? [] : rankedResults), [activeBatch?.remote, rankedResults]);
  const classificationSummary = activeBatch?.remote ? activeBatch.classificationSummary : localClassificationSummary;
  const showDirectorySummary = Boolean(activeBatch && !isTableExpanded);

  const metrics = useMemo(() => {
    if (activeBatch?.remote) return {
      total: activeBatch.resultCount || 0, organizers: activeBatch.organizerCount || 0,
      hybrid: activeBatch.hybridCount || 0, agencies: activeBatch.agencyCount || 0,
      dead: activeBatch.lowScoreCount || 0, mismatch: activeBatch.mismatchCount || 0,
      blocked: activeBatch.retryableCount || activeBatch.failedCount || 0,
    };
    const total = rankedResults.length;
    const organizers = localClassificationSummary.confirmed;
    const hybrid = localClassificationSummary.review;
    const agencies = localClassificationSummary.scoreBands[3];
    const dead = localClassificationSummary.scoreBands[4];
    const mismatch = rankedResults.filter((r) => r.emailDomainMismatch).length;
    const blocked = rankedResults.filter((r) => isFailedOrBlockedRow(r)).length;
    return { total, organizers, hybrid, agencies, dead, mismatch, blocked };
  }, [rankedResults, activeBatch, localClassificationSummary]);

  const filteredRows = useMemo(() => {
    if (activeBatch?.remote) return rankedResults.map((row, idx) => ({ row, rank: idx + 1 + remotePage * PAGE_SIZE }));
    const q = deferredSearch.trim().toLowerCase();
    return rankedResults
      .map((row, idx) => ({ row, rank: idx + 1 + (activeBatch?.remote ? remotePage * PAGE_SIZE : 0) }))
      .filter(({ row }) => {
        const decision = classificationDecision(row);
        if (filterTier === "organizers" && decision !== "CONFIRMED_ORGANISER") return false;
        if (filterTier === "hybrid" && decision !== "NEEDS_REVIEW") return false;
        if (filterTier === "not_organiser" && decision !== "NOT_ORGANISER") return false;
        if (filterTier === "agencies" && (decision !== "NOT_ORGANISER" || row.score < 20)) return false;
        if (filterTier === "dead" && (decision !== "NOT_ORGANISER" || row.score >= 20)) return false;
        if (filterTier === "insufficient" && decision !== "INSUFFICIENT_EVIDENCE") return false;
        if (filterTier === "unavailable" && row.status !== "dead") return false;
        if (freshnessFilter && row.classification?.freshness !== freshnessFilter) return false;
        if (contactFilter && row.classification?.contactCompleteness !== contactFilter) return false;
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
  }, [rankedResults, deferredSearch, filterTier, freshnessFilter, contactFilter, activeBatch?.remote, remotePage]);

  const totalPages = activeBatch?.remote
    ? Math.max(1, Math.ceil(remoteResultCount / PAGE_SIZE))
    : Math.max(1, Math.ceil(filteredRows.length / PAGE_SIZE));
  const safePage = Math.min(tablePage, totalPages - 1);
  const pagedRows = useMemo(
    () => activeBatch?.remote ? filteredRows : filteredRows.slice(safePage * PAGE_SIZE, (safePage + 1) * PAGE_SIZE),
    [filteredRows, safePage, activeBatch?.remote]
  );

  useEffect(() => {
    setTablePage(0);
    setRemotePage(0);
    setRemoteCursors([null]);
    setRemoteNextCursor(null);
    const active = batches.find((batch) => batch.id === activeBatchId);
    if (active?.remote) void loadRemotePage(active.id, 0, null).catch((error) => setApiNotice(String(error)));
  }, [deferredSearch, filterTier, freshnessFilter, contactFilter, activeBatchId]);

  const activeProviderLabel = useMemo(() => {
    if (llmConfig.provider === "heuristic") return "Heuristic · $0";
    const hasGroq = Boolean(llmConfig.groqApiKey?.trim() || envKeys.groq);
    const hasGemini = Boolean(llmConfig.geminiApiKey?.trim() || envKeys.gemini);
    const hasNvidia = Boolean(llmConfig.nvidiaApiKey?.trim() || envKeys.nvidia);
    if (llmConfig.provider === "gemini" || llmConfig.provider === "auto") return hasGemini ? "Gemini configured" : "Gemini configuration required";
    if (llmConfig.provider === "groq") return hasGroq ? "Groq Free" : "Heuristic";
    if (llmConfig.provider === "nvidia") return hasNvidia ? "NVIDIA Free" : "Heuristic";
    if (hasGroq && hasGemini) return "Groq + Gemini";
    if (hasGroq) return "Groq Free";
    if (hasGemini) return "Gemini configured";
    if (hasNvidia) return "NVIDIA Free";
    return "Heuristic ($0)";
  }, [llmConfig, envKeys]);

  async function runChunkedAnalysis(batch: BatchJob, remainingUrlsOverride?: string[]) {
    pauseRef.current = false;
    setIsRunning(true);
    startTimeRef.current = Date.now();
    const retainedRows = batch.results.filter((row) => !isLegacyBatchTransportError(row));
    if (retainedRows.length !== batch.results.length) {
      setBatches((prev) => prev.map((item) => item.id === batch.id
        ? { ...item, results: retainedRows, processedCount: retainedRows.length, updatedAt: new Date().toISOString() }
        : item));
    }
    const remainingUrls =
      remainingUrlsOverride ?? getRemainingUrls(batch.urls, retainedRows);
    const startIndex = Math.max(0, batch.urls.length - remainingUrls.length);
    setProgress({ done: startIndex, total: batch.urls.length });

    const effectiveDepth = batch.depth ?? depth;
    const effectiveChunkSize =
      effectiveDepth === 3 ? Math.min(chunkSize, 3) : Math.min(chunkSize, 8);
    const chunks: string[][] = [];
    for (let i = 0; i < remainingUrls.length; i += effectiveChunkSize) {
      chunks.push(remainingUrls.slice(i, i + effectiveChunkSize));
    }
    setSpeedStats({ rate: 0, etaSec: Math.ceil(minimumLegacyEtaSeconds(remainingUrls.length, effectiveChunkSize)) });

    let accumulated = [...retainedRows];
    let completedNow = 0;
    let nextChunkIdx = 0;
    let nextRequestAt = 0;
    const inFlightLimit = Math.min(3, chunks.length);

    async function waitForRequestSlot() {
      const now = Date.now();
      const slot = reserveLegacyBatchSlot(now, nextRequestAt);
      const scheduledAt = slot.scheduledAt;
      nextRequestAt = slot.nextRequestAt;
      if (scheduledAt > now) await new Promise((resolve) => setTimeout(resolve, scheduledAt - now));
    }

    async function waitWhileActive(ms: number) {
      const until = Date.now() + ms;
      while (!pauseRef.current && Date.now() < until) {
        await new Promise((resolve) => setTimeout(resolve, Math.min(500, until - Date.now())));
      }
    }

    async function processChunk(chunk: string[]): Promise<AnalyzedRow[] | null> {
      let lastError = "Batch request failed";
      for (let attempt = 0; attempt < 5;) {
        try {
          await waitForRequestSlot();
          if (pauseRef.current) return null;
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
          if (res.status === 429) {
            const errJson = await res.json().catch(() => ({}));
            const retryAfter = Number(res.headers.get("Retry-After"));
            const message = errJson.error || "Batch limit reached";
            if (!Number.isFinite(retryAfter) || retryAfter <= 0) {
              setApiNotice(message);
              pauseRef.current = true;
              return null;
            }
            const waitSeconds = Math.min(120, retryAfter);
            lastError = message;
            setApiNotice(`${message} Waiting ${waitSeconds} seconds before retrying.`);
            await waitWhileActive(waitSeconds * 1000);
            continue;
          }
          if (res.status >= 400 && res.status < 500) {
            const errJson = await res.json().catch(() => ({}));
            setApiNotice(errJson.error || `HTTP ${res.status}`);
            pauseRef.current = true;
            return null;
          }
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const data = await res.json();
          if (!Array.isArray(data.results) || data.results.length !== chunk.length) {
            throw new Error("Batch response did not contain every URL result");
          }
          setApiNotice(null);
          return data.results as AnalyzedRow[];
        } catch (error) {
          lastError = error instanceof Error ? error.message : String(error);
          attempt++;
          if (attempt < 5) {
            setApiNotice(`Batch request failed; retrying without losing URLs (${attempt}/5). ${lastError}`);
            await waitWhileActive(Math.min(30_000, 2000 * 2 ** attempt));
          }
        }
      }
      pauseRef.current = true;
      setApiNotice(`${lastError}. Job paused; all unprocessed URLs are preserved. Resume to retry.`);
      return null;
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
        if (chunkResults === null) return;
        accumulated = [...accumulated, ...chunkResults];
        completedNow += chunk.length;

        const doneCount = Math.min(startIndex + completedNow, batch.urls.length);
        const elapsedSec = Math.max((Date.now() - startTimeRef.current) / 1000, 0.5);
        const rate = completedNow / elapsedSec;
        const remainingCount = batch.urls.length - doneCount;
        const pacedMinimum = minimumLegacyEtaSeconds(remainingCount, effectiveChunkSize);
        const etaSec = Math.ceil(Math.max(remainingCount / rate, pacedMinimum));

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

  async function handleStartBatch(): Promise<{ ok: boolean; error?: string }> {
    if (parsedInput.urls.length === 0) return { ok: false, error: "Add at least one website URL to start screening." };
    if (account && !durableEnabled) {
      return { ok: false, error: "Job backend is not configured. Your upload is still here; try again after the backend is available." };
    }
    if (durableEnabled) {
      try {
        const provider = llmConfig.provider === "auto" ? "gemini" : llmConfig.provider;
        const name = batchName.trim() || `Screening job ${new Date().toLocaleDateString("en-GB")}`;
        const response = await fetch("/api/jobs", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            name, urls: parsedInput.urls, sources: parsedInput.sources, depth, provider,
            llmConfig: {
              geminiApiKey: llmConfig.geminiApiKey, groqApiKey: llmConfig.groqApiKey,
              nvidiaApiKey: llmConfig.nvidiaApiKey, openrouterApiKey: llmConfig.openrouterApiKey,
              geminiModel: llmConfig.geminiModel, groqModel: llmConfig.groqModel,
              nvidiaModel: llmConfig.nvidiaModel, openrouterModel: llmConfig.openrouterModel,
            },
          }),
        });
        const data = await response.json().catch(() => null) as { id?: string; totalUrls?: number; duplicatesRemoved?: number; error?: string } | null;
        if (!response.ok) throw new Error(data?.error || `Could not create job (HTTP ${response.status}).`);
        const id = data?.id;
        const totalUrls = data?.totalUrls;
        if (!id || typeof totalUrls !== "number") throw new Error("Server did not confirm job creation. Refresh the job list before trying again.");
        const job: BatchJob = {
          id, name, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
          totalUrls, duplicatesRemoved: data?.duplicatesRemoved ?? 0, processedCount: 0,
          status: "running", provider, depth, urls: [], results: [], remote: true,
        };
        setBatches((prev) => [job, ...prev]);
        setSubmissionUsage((prev) => prev ? { daily: prev.daily + totalUrls, monthly: prev.monthly + totalUrls } : prev);
        setActiveBatchId(job.id);
        setFilterTier("all"); setSearch(""); setNav("directory"); setBatchName("");
        setProgress({ done: 0, total: job.totalUrls });
        setIsRunning(true);
        setCurrentChunkLabel("Screening on server");
        void invalidateRemote().catch((error) => setApiNotice(error instanceof Error ? error.message : "Could not refresh the job list."));
        return { ok: true };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : "Could not create server job." };
      }
    }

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
      return { ok: true };
    }

    void runChunkedAnalysis(newBatch, urlsToFetch).catch((error) => setApiNotice(error instanceof Error ? error.message : "Screening stopped unexpectedly."));
    return { ok: true };
  }

  async function handleClassificationRecovery(probe = false) {
    if (!activeBatch?.remote) return;
    const endpoint = "/api/jobs/" + activeBatch.id + "/recover-classification";
    try {
      if (probe) {
        const response = await fetch(endpoint, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ limit: 20, probe: true }) });
        if (!response.ok) throw new Error("Could not resume Gemini classification.");
        const result = await response.json();
        setApiNotice(result.probeScheduled ? "A controlled Gemini retry was scheduled." : "No manual Gemini retry was needed. Check the backend configuration and job status.");
        await refreshRemoteJob(activeBatch.id);
        return;
      }
      const preview = await fetch(endpoint, { cache: "no-store" });
      const counts = await preview.json();
      if (!preview.ok) throw new Error(counts.error || "Could not preview recovery.");
      if (!counts.freshEvidence) {
        setApiNotice("No failed AI classifications with fresh evidence. " + counts.olderEvidence + " older checkpoints retained. " + counts.deferred + " already queued for AI.");
        return;
      }
      const limit = Math.min(20, counts.freshEvidence);
      if (!window.confirm("Retry " + limit + " failed AI classifications from saved evidence? " + counts.olderEvidence + " older checkpoints and " + counts.needsScrape + " sites without usable evidence will be left intact.")) return;
      const response = await fetch(endpoint, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ limit }) });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || "Could not recover classifications.");
      setApiNotice(result.requeued + " AI classifications queued from saved evidence.");
      await invalidateRemote(activeBatch.id);
      await refreshRemoteJob(activeBatch.id);
    } catch (error) { setApiNotice(error instanceof Error ? error.message : "Could not recover classifications."); }
  }

  async function handleRetryFailed() {
    if (!activeBatch || isRunning) return;
    if (activeBatch.remote) {
      try {
        const response = await fetch(`/api/jobs/${activeBatch.id}/retry`, { method: "POST" });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || "Retry failed");
        setApiNotice(`Retrying ${data.retried} failed URLs on the server.`);
        await invalidateRemote(activeBatch.id);
        await refreshRemoteJob(activeBatch.id);
      } catch (error) { setApiNotice(String(error)); }
      return;
    }
    const failedRows = activeBatch.results.filter((r) => isFailedOrBlockedRow(r));
    if (failedRows.length === 0) return;

    const updatedBatch = prepareLegacyRetry(activeBatch);

    setBatches((prev) => prev.map((b) => (b.id === activeBatch.id ? updatedBatch : b)));
    await runChunkedAnalysis(updatedBatch);
  }

  function handleUpdateRow(updated: AnalyzedRow) {
    if (!activeBatch) return;
    if (activeBatch.remote) {
      void fetch(`/api/jobs/${activeBatch.id}/results/${updated.id}`, {
        method: "PATCH", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ score: updated.score, type: updated.type, organizerName: updated.organizerName, notes: updated.notes, leadStatus: updated.leadStatus || "" }),
      }).then(async (response) => {
        if (!response.ok) throw new Error((await response.json()).error || "Could not save row");
        await invalidateRemote(activeBatch.id);
      }).catch((error) => setApiNotice(String(error)));
    }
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
      if (activeBatch.remote) {
        let partition = 0;
        let count = 0;
        while (true) {
          const response = await fetch(`/api/jobs/${activeBatch.id}/sheets`, {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ webhookUrl: llmConfig.sheetsWebhookUrl.trim(), secret: llmConfig.sheetsWebhookSecret?.trim() || "", partition }),
          });
          const result = await response.json();
          if (!response.ok) throw new Error(result.error || `Sheets partition ${partition} failed`);
          count += result.count || 0;
          setSheetsStatus(`Pushed ${count} rows`);
          if (result.nextPartition === null) break;
          partition = result.nextPartition;
        }
        setSheetsStatus(`Pushed ${count} rows!`);
        return;
      }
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
    if (!activeBatch) return;
    if (activeBatch.remote ? remoteResultCount === 0 : filteredRows.length === 0) return;
    if (activeBatch.remote && selectedRowList.length === 0) {
      const query = new URLSearchParams({ rank: includeRank ? "1" : "0", address: includeAddress ? "1" : "0" });
      if (filterTier !== "all") query.set("tier", filterTier);
      if (freshnessFilter) query.set("freshness", freshnessFilter);
      if (contactFilter) query.set("contact", contactFilter);
      if (search.trim()) query.set("search", search.trim());
      const link = document.createElement("a");
      link.href = `/api/jobs/${activeBatch.id}/export.csv?${query}`;
      link.download = `${activeBatch.name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-ranked.csv`;
      link.click();
      return;
    }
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

  async function deleteBatches(ids: string[]) {
    const deleted = new Set<string>();
    const failed: string[] = [];
    for (const id of ids) {
      try {
        if (batches.find((batch) => batch.id === id)?.remote) {
          const response = await fetch(`/api/jobs/${id}`, { method: "DELETE" });
          if (!response.ok) throw new Error(`Could not delete job: HTTP ${response.status}`);
        } else if (!(await deleteBatchById(id))) {
          throw new Error("Could not delete local job");
        }
        deleted.add(id);
      } catch { failed.push(id); }
    }
    if (deleted.size) {
      setBatches((prev) => {
        const next = prev.filter((batch) => !deleted.has(batch.id));
        if (activeBatchId && deleted.has(activeBatchId)) setActiveBatchId(next[0]?.id || null);
        return next;
      });
      setSelectedRowIds(new Set());
      await invalidateRemote();
      if (durableEnabled) await refreshServerJobs();
    }
    if (failed.length) setApiNotice(`${failed.length} job${failed.length === 1 ? "" : "s"} could not be deleted. Refresh and retry.`);
  }

  function requestDeleteBatches(ids: string[]) {
    const targets = batches.filter((batch) => ids.includes(batch.id));
    if (!targets.length) return;
    const count = targets.length;
    setDeleteIntent({
      kind: "jobs", ids: targets.map((batch) => batch.id),
      title: count === 1 ? "Delete this job?" : `Delete ${count} jobs?`,
      description: count === 1
        ? `“${targets[0].name}” and all its leads will be permanently deleted. This cannot be undone.`
        : `All leads belonging to these ${count} jobs will be permanently deleted. This cannot be undone.`,
      confirmLabel: count === 1 ? "Delete job" : `Delete ${count} jobs`,
    });
  }

  function requestDeleteBatch(id: string) {
    requestDeleteBatches([id]);
  }

  function handleExportBatches(ids: string[]) {
    const idSet = new Set(ids);
    for (const batch of batches.filter((b) => idSet.has(b.id) && b.remote)) {
      const link = document.createElement("a");
      link.href = `/api/jobs/${batch.id}/export.csv?rank=${includeRank ? 1 : 0}&address=${includeAddress ? 1 : 0}`;
      link.download = `${batch.name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-ranked.csv`;
      link.click();
    }
    const combined = batches
      .filter((b) => idSet.has(b.id) && !b.remote)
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

  async function deleteAllData() {
    try {
      if (durableEnabled) {
        const response = await fetch("/api/jobs/archive-all", { method: "POST" });
        if (!response.ok) throw new Error(`Could not delete server jobs: HTTP ${response.status}`);
        await invalidateRemote();
      }
      await clearAllBatches();
      setBatches([]);
      setActiveBatchId(null);
      setSelectedRowIds(new Set());
      setSelectedRow(null);
      latestBatchRef.current = null;
    } catch (error) { setApiNotice(String(error)); }
  }

  function requestDeleteAllData() {
    if (!batches.length) return;
    setDeleteIntent({
      kind: "all",
      title: "Delete all jobs and leads?",
      description: `This will permanently delete all ${batches.length} jobs and their leads from your account and clear local history. This cannot be undone.`,
      confirmLabel: "Delete all data",
    });
  }

  const visibleRowIds = filteredRows.map((x) => x.row.id);
  const selectedRowList = Array.from(selectedRowIds).filter((id) =>
    filteredRows.some(({ row }) => row.id === id)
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

  function requestDeleteRows(ids?: string[], name?: string) {
    if (!activeBatch) return;
    const targetIds = [...new Set(ids ?? selectedRowList)];
    if (!targetIds.length) return;
    setDeleteIntent({
      kind: "rows", jobId: activeBatch.id, ids: targetIds,
      title: targetIds.length === 1 ? "Delete this lead?" : `Delete ${targetIds.length} leads?`,
      description: targetIds.length === 1
        ? `${name ? `“${name}”` : "This lead"} will be permanently deleted from this job. This cannot be undone.`
        : `These ${targetIds.length} leads will be permanently deleted from this job. This cannot be undone.`,
      confirmLabel: targetIds.length === 1 ? "Delete lead" : `Delete ${targetIds.length} leads`,
    });
  }

  async function deleteRows(jobId: string, ids: string[]) {
    const batch = batches.find((item) => item.id === jobId);
    if (!batch) return;
    const targetIds = new Set(ids);
    if (targetIds.size === 0) return;
    if (batch.remote) {
      try {
        const response = await fetch(`/api/jobs/${batch.id}/results`, {
          method: "DELETE", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ids: [...targetIds] }),
        });
        if (!response.ok) throw new Error(`Could not delete results: HTTP ${response.status}`);
        const data = await response.json() as { deleted: number };
        if (data.deleted !== targetIds.size) throw new Error("Some results were not found. Refresh and retry.");
        await invalidateRemote(batch.id);
      } catch (error) {
        setApiNotice(String(error));
        return;
      }
    }
    setBatches((prev) =>
      prev.map((b) =>
        b.id === batch.id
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
    if (batch.remote) {
      setRemoteCursors([null]);
      await Promise.all([loadRemotePage(batch.id, 0, null), refreshServerJobs()])
        .catch((error) => setApiNotice(String(error)));
    }
  }

  async function confirmDeletion() {
    if (!deleteIntent || deleting) return;
    const intent = deleteIntent;
    setDeleting(true);
    try {
      if (intent.kind === "jobs") await deleteBatches(intent.ids);
      else if (intent.kind === "rows") await deleteRows(intent.jobId, intent.ids);
      else await deleteAllData();
    } catch (error) {
      setApiNotice(error instanceof Error ? error.message : "Could not complete deletion.");
    } finally {
      setDeleting(false);
      setDeleteIntent(null);
    }
  }

  function getExportTargetRows(): AnalyzedRow[] {
    if (selectedRowList.length > 0) {
      const idSet = new Set(selectedRowList);
      return rankedResults.filter((r) => idSet.has(r.id));
    }
    return filteredRows.map(({ row }) => row);
  }

  function refreshFromStorage() {
    if (durableEnabled) {
      void invalidateRemote(activeBatch?.remote ? activeBatch.id : undefined)
        .then(async () => {
          await refreshServerJobs();
          if (activeBatch?.remote) await refreshRemoteJob(activeBatch.id);
        })
        .catch((error) => setApiNotice(String(error)));
      return;
    }
    if (account) return;
    void loadAllBatches().then((loaded) => setBatches(markInterruptedLegacyJobs(loaded)));
  }

  const effectivePct =
    progress.total > 0 ? Math.round((progress.done / progress.total) * 100) : 0;

  return (
    <div className={`flex bg-canvas text-ink ${nav === "directory" ? "h-dvh overflow-hidden" : "min-h-screen"}`}>
      {/* Left Obsidian Sidebar */}
      <aside className="sticky top-0 hidden h-screen w-[232px] shrink-0 flex-col justify-between border-r border-border-subtle bg-sidebar px-3.5 py-4 md:flex">
        <div>
          {/* Wordmark */}
          <div className="px-2 pb-6">
            <div className="flex items-center gap-2.5">
              <img src="/warpbay-icon.svg" alt="" className="h-8 w-8 rounded-lg" />
              <div><div className="text-[17px] font-bold tracking-tight leading-none text-ink">WarpBay <span className="text-accent">Prospect</span></div><div className="mt-1 text-[10px] text-ink-dim">Lead intelligence</div></div>
            </div>
          </div>

          {/* Research nav */}
          <div className="space-y-1">
            <div className="px-2.5 pb-1.5 text-[10px] font-medium uppercase tracking-wider text-ink-dim">
              Research
            </div>
            <button
              type="button"
              onClick={() => setNav("jobs")}
              aria-current={nav === "jobs" ? "page" : undefined}
              className={`btn-tactile flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-[13px] font-medium ${
                nav === "jobs"
                  ? "wb-nav-active border border-transparent"
                  : "border border-transparent text-ink-muted hover:bg-surface-elevated hover:text-ink"
              }`}
            >
              <Layers className={`h-4 w-4 ${nav === "jobs" ? "text-accent" : "text-ink-dim"}`} />
              Screening jobs
            </button>
            <button
              type="button"
              onClick={() => setNav("directory")}
              aria-current={nav === "directory" ? "page" : undefined}
              className={`btn-tactile flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-[13px] font-medium ${
                nav === "directory"
                  ? "wb-nav-active border border-transparent"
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
            <span>Private research workspace</span>
          </div>
          <div className="flex items-center gap-2.5 rounded-lg px-2 py-1.5">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-surface-elevated text-xs font-semibold text-ink">
              {(account?.username || "A").slice(0, 1).toUpperCase()}
            </div>
            <div className="min-w-0">
              <div className="truncate text-xs font-medium text-ink">{account?.username || "Administrator"}</div>
              <div className="truncate font-mono text-[10px] text-ink-dim">
                {activeProviderLabel}
              </div>
            </div>
          </div>
          {account && <button type="button" onClick={onSignOut} className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-xs text-ink-muted hover:bg-surface-elevated hover:text-ink"><LogOut className="h-3.5 w-3.5" /> Sign out</button>}
        </div>
      </aside>

      {/* Main Content Area */}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        {/* Top Breadcrumb Bar */}
        <header className="wb-chrome sticky top-0 z-30 flex h-[54px] items-center justify-between border-b border-border-subtle px-5">
          <div className="flex items-center gap-2 text-xs">
            <span className="text-ink-dim">WarpBay Prospect</span>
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
                {currentChunkLabel} {activeBatch?.remote
                  ? `${progress.done.toLocaleString()}/${progress.total.toLocaleString()} (${progress.done > 0 && effectivePct === 0 ? "<1" : effectivePct}%)`
                  : `(${effectivePct}%)`}
                {!activeBatch?.remote && ` · ${speedStats.rate > 0 ? `${speedStats.rate}/s · ETA ~` : "Minimum ~"}${formatEta(speedStats.etaSec)}`}
              </span>
            )}
          </div>

          <div className="flex items-center gap-2">
            {activeBatch?.remote && activeBatch.screeningMetrics && (
              <details className="relative text-xs text-ink-muted">
                <summary className="cursor-pointer rounded-md px-2 py-1 focus-visible:outline">
                  {activeBatch.screeningMetrics.fresh} new, {activeBatch.screeningMetrics.cached} cached
                </summary>
                <div className="absolute right-0 z-30 mt-2 w-64 space-y-2 rounded-lg border border-border bg-surface p-3 shadow-lg">
                  {activeBatch.successfullyScrapedCount !== undefined && <p>{activeBatch.successfullyScrapedCount} successfully scraped</p>}
                  <p>{classificationSummary?.gemini ?? 0} Gemini-classified</p>
                  <p>{activeBatch.totalUrls} submitted</p>
                  {classificationSummary && <p>{classificationSummary.confirmed} confirmed · {classificationSummary.review} needs review · {classificationSummary.negative} not organisers · {classificationSummary.insufficient} insufficient</p>}
                  <p>{activeBatch.screeningMetrics.unavailable ?? 0} unavailable | {activeBatch.screeningMetrics.technical ?? 0} technical failures</p>
                  <p>{activeBatch.screeningMetrics.blocked} blocked · {activeBatch.failedResultCount ?? 0} failed or blocked</p>
                  {activeBatch.status === "running" && (
                    <>
                      <p>{activeBatch.scrapingCount ?? 0} scraping · {activeBatch.awaitingClassificationCount ?? 0} awaiting Gemini</p>
                      <p>{activeBatch.classifyingCount ?? 0} classifying · {activeBatch.providerPausedCount ?? 0} provider paused</p>
                      {measuredRate === null ? <p>Waiting for enough successful results to estimate speed.</p> : (
                        <p>{measuredRate.toFixed(1)} new sites/min · ETA {formatEta(Math.max(0, progress.total - progress.done) * 60 / measuredRate)}</p>
                      )}
                    </>
                  )}
                  {activeBatch.providerConfigurationErrors ? <p>Check the Gemini API key, model or permissions.</p> :
                    activeBatch.providerRateLimitedCount ? <p>Gemini rate limit reached. Retrying automatically.</p> : null}
                  {activeBatch.status === "cancelled" && <p>Screening cancelled.</p>}
                </div>
              </details>
            )}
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
            {account && <button type="button" onClick={onSignOut} aria-label="Sign out" className="flex h-8 w-8 items-center justify-center rounded-lg border border-border bg-surface text-ink-muted md:hidden"><LogOut className="h-4 w-4" /></button>}
          </div>
        </header>

        <main id="main-content" className={`mx-auto flex w-full max-w-[1440px] flex-1 flex-col gap-5 px-5 py-6 sm:px-7 ${nav === "directory" ? "min-h-0 overflow-hidden" : ""}`}>
          {activeBatch?.status === "running" && activeBatch.geminiPause && (
            <div role="status" className="rounded-xl border border-amber-500/35 bg-amber-500/10 px-4 py-3 text-sm text-amber-200">
              <p className="font-semibold">{activeBatch.geminiPause.category === "RECOVERING" ? "Gemini classification is resuming." : activeBatch.geminiPause.retryAt ? "Gemini classification is temporarily paused." : "Gemini configuration requires attention."}</p>
              <p>{activeBatch.geminiPause.category !== "RECOVERING" && (activeBatch.geminiPause.category.replaceAll("_", " ").toLowerCase() + ". ")}Scraped website data has been preserved.</p>
              {activeBatch.geminiPause.retryAt && <p>Processing will resume when Gemini is available.</p>}
              {(!activeBatch.geminiPause.retryAt || activeBatch.geminiPause.category === "DAILY_QUOTA_EXHAUSTED") && (
                <button type="button" onClick={() => void handleClassificationRecovery(true)} className="mt-2 underline">
                  Retry Gemini now
                </button>
              )}
            </div>
          )}
          {(apiNotice || accountNotice) && (
            <div
              role="status"
              aria-live="polite"
              className="animate-float-in flex items-center justify-between gap-3 rounded-xl border border-amber-500/35 bg-amber-500/10 px-4 py-2.5 text-xs text-amber-200"
            >
              <div className="flex items-center gap-2">
                <AlertTriangle className="h-4 w-4 shrink-0 text-amber-400" aria-hidden="true" />
                <span>{apiNotice || accountNotice}</span>
              </div>
              <button
                type="button"
                onClick={() => { setApiNotice(null); onDismissAccountNotice?.(); }}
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
                    if (activeBatch?.remote) {
                      void fetch(`/api/jobs/${activeBatch.id}/cancel`, { method: "POST" })
                        .then(async (response) => { if (!response.ok) throw new Error("Cancellation failed"); await refreshRemoteJob(activeBatch.id); })
                        .catch((error) => setApiNotice(String(error)));
                    } else pauseRef.current = true;
                  }}
                  className="btn-tactile inline-flex items-center gap-1.5 rounded-lg border border-amber-500/40 bg-amber-500/15 px-3.5 py-2 text-xs font-semibold text-amber-300"
                >
                  <Pause className="h-3.5 w-3.5" />
                  {activeBatch?.remote ? "Cancel" : "Pause"}
                </button>
              ) : (
                activeBatch?.status === "paused" && !activeBatch.remote && (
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
              {account && durableEnabled && (
                <button type="button" onClick={() => void importLocalHistory()} disabled={importingHistory}
                  className="btn-tactile rounded-lg border border-border bg-surface px-3.5 py-2 text-xs font-medium text-ink hover:bg-surface-elevated disabled:opacity-50">
                  {importingHistory ? "Importing…" : "Import local history"}
                </button>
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
              serverManaged={durableEnabled}
              submissionUsage={submissionUsage}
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
              onDeleteBatch={requestDeleteBatch}
              onDeleteBatches={requestDeleteBatches}
              onExportBatches={handleExportBatches}
              onClearAllData={requestDeleteAllData}
              onNewJob={() => setNewJobOpen(true)}
            />
          ) : (
            /* VIEW 2: Full Ranked Lead Directory */
            <div className={`flex min-h-0 flex-1 flex-col gap-4 ${isTableExpanded ? "" : "animate-float-in"} ${showDirectorySummary ? "overflow-y-auto" : ""}`}>
              {showDirectorySummary && activeBatch && (
                <ScoreChart
                  summary={classificationSummary}
                  submitted={activeBatch.totalUrls}
                  processed={activeBatch.processedCount}
                  successful={activeBatch.remote ? activeBatch.screeningMetrics?.successful : localClassificationSummary.confirmed + localClassificationSummary.review + localClassificationSummary.negative + localClassificationSummary.insufficient}
                  confirmed={activeBatch.remote ? activeBatch.organizerCount : localClassificationSummary.confirmed}
                  failed={activeBatch.remote ? activeBatch.failedResultCount : localClassificationSummary.blocked + localClassificationSummary.unavailable + localClassificationSummary.technical}
                  onFilterSelect={setFilterTier}
                />
              )}

              {/* Results Card */}
              <section className={`wb-card flex min-h-0 flex-col overflow-hidden ${showDirectorySummary ? "h-full shrink-0" : "flex-1"} ${isTableExpanded ? "fixed inset-0 z-40 rounded-none md:inset-4 md:rounded-2xl" : "rounded-2xl"}`}>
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
                        maxLength={100}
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
                      <option value="hybrid">Needs review ({metrics.hybrid})</option>
                      <option value="insufficient">Insufficient evidence ({classificationSummary?.insufficient ?? 0})</option>
                      <option value="not_organiser">Not organiser ({classificationSummary?.negative ?? 0})</option>
                      <option value="agencies">Not organiser 20–49 ({metrics.agencies})</option>
                      <option value="mismatch">Domain differs ({metrics.mismatch})</option>
                      <option value="blocked">Blocked ({metrics.blocked})</option>
                      <option value="dead">Not organiser 0–19 ({metrics.dead})</option>
                      <option value="unavailable">Unavailable ({classificationSummary?.unavailable ?? 0})</option>
                    </select>

                    <select aria-label="Filter by event freshness" value={freshnessFilter} onChange={(e) => setFreshnessFilter(e.target.value)}
                      className="rounded-lg border border-border bg-surface-elevated px-2 py-1.5 text-xs text-ink">
                      <option value="">Any event freshness</option>
                      <option value="upcoming_within_12_months">Upcoming within 12 months</option>
                      <option value="upcoming_beyond_12_months">Upcoming beyond 12 months</option>
                      <option value="historical_only">Historical only</option>
                      <option value="stale">Stale</option>
                      <option value="unknown">Unknown dates</option>
                    </select>
                    <select aria-label="Filter by contact completeness" value={contactFilter} onChange={(e) => setContactFilter(e.target.value)}
                      className="rounded-lg border border-border bg-surface-elevated px-2 py-1.5 text-xs text-ink">
                      <option value="">Any contact completeness</option>
                      <option value="complete">Complete contacts</option>
                      <option value="partial">Partial contacts</option>
                      <option value="missing">Contacts missing</option>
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
                    <button
                      type="button"
                      onClick={() => setIsTableExpanded((expanded) => !expanded)}
                      aria-label={isTableExpanded ? "Restore lead table size" : "Expand lead table"}
                      aria-pressed={isTableExpanded}
                      title={isTableExpanded ? "Restore table (Esc)" : "Expand table"}
                      className="btn-tactile inline-flex items-center gap-1.5 rounded-lg border border-border bg-surface-elevated px-2.5 py-1.5 text-xs font-medium text-ink hover:border-accent"
                    >
                      {isTableExpanded ? <Minimize2 className="h-3.5 w-3.5" aria-hidden="true" /> : <Maximize2 className="h-3.5 w-3.5" aria-hidden="true" />}
                      <span className="hidden sm:inline">{isTableExpanded ? "Restore" : "Expand"}</span>
                    </button>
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

                    {activeBatch?.remote && activeBatch.status !== "cancelled" && (activeBatch.failedResultCount ?? 0) > 0 && (
                      <button type="button" onClick={() => void handleClassificationRecovery()} className="btn-tactile rounded-lg border border-border px-2.5 py-1.5 text-xs">Retry AI Classification</button>
                    )}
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
                      disabled={filteredRows.length === 0}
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
                            : activeBatch?.remote ? "Copy page TSV" : "Copy TSV"}
                        </>
                      )}
                    </button>

                    <button
                      type="button"
                      disabled={activeBatch?.remote ? remoteResultCount === 0 : filteredRows.length === 0}
                      onClick={handleDownloadCsv}
                      aria-label={selectedRowList.length > 0 ? `Download ${selectedRowList.length} selected leads as CSV` : `Download ${activeBatch?.remote ? remoteResultCount : filteredRows.length} filtered leads as CSV`}
                      className="btn-tactile inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-40"
                    >
                      <Download className="h-3.5 w-3.5" />
                      {selectedRowList.length > 0
                        ? `CSV (${selectedRowList.length})`
                        : `CSV (${activeBatch?.remote ? remoteResultCount : filteredRows.length})`}
                    </button>

                    {selectedRowList.length > 0 && (
                      <button
                        type="button"
                        onClick={() => requestDeleteRows()}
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
                  <div className="flex min-h-0 flex-1 flex-col items-center justify-center overflow-auto px-4 py-8 text-center">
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
                  <div className="min-h-0 flex-1 overflow-auto">
                    <ParentOrganizerView
                      items={filteredRows}
                      onSelectRow={(row, rank) => setSelectedRow({ row, rank })}
                    />
                  </div>
                ) : (
                  <div className="flex min-h-0 min-w-0 flex-1 flex-col">
                    <div className="min-h-0 flex-1 overflow-auto">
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
                                  {businessScore(row) ?? "—"}
                                </span>
                                <div className="h-1 w-12 overflow-hidden rounded-full bg-surface-elevated">
                                  <div
                                    className={`h-full w-full origin-left rounded-full ${scoreBarClass(row.score)}`}
                                    style={{ transform: `scaleX(${(businessScore(row) ?? 0) / 100})` }}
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
                                    : row.classification?.source === "technical"
                                    ? "Technical"
                                    : row.fallbackReason
                                    ? `Rule (${row.fallbackReason.slice(0, 10)})`
                                    : "Rule"}
                                </span>
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    requestDeleteRows([row.id], row.companyOrEventName);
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
                    </div>
                    {activeBatch?.remote && (
                      <p className="border-t border-border-subtle px-4 py-2 text-[11px] text-ink-dim">
                        Search and filters cover the full job. Grouping and selected-row actions apply to this page. CSV follows the current filter; Sheets sends every stored result.
                      </p>
                    )}
                  </div>
                )}
                    <div className="flex min-h-12 shrink-0 items-center justify-between gap-3 border-t border-border-subtle bg-surface px-4 py-2.5 text-[11px] text-ink-dim">
                        <span className="font-mono tabular-nums">
                          Showing {(activeBatch?.remote ? remotePage : safePage) * PAGE_SIZE + (filteredRows.length ? 1 : 0)}–
                          {activeBatch?.remote ? (remotePage * PAGE_SIZE + rankedResults.length) : Math.min((safePage + 1) * PAGE_SIZE, filteredRows.length)} of{" "}
                          {(activeBatch?.remote ? remoteResultCount : filteredRows.length).toLocaleString()}
                        </span>
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            disabled={activeBatch?.remote ? remotePage === 0 : safePage === 0}
                            onClick={() => activeBatch?.remote
                              ? void loadRemotePage(activeBatch.id, remotePage - 1, remoteCursors[remotePage - 1] || null).catch((error) => setApiNotice(String(error)))
                              : setTablePage((p) => Math.max(0, p - 1))}
                            className="rounded-md border border-border bg-surface-elevated px-2.5 py-1 text-ink disabled:opacity-40"
                          >
                            Prev
                          </button>
                          <span className="font-mono tabular-nums">
                            {(activeBatch?.remote ? remotePage : safePage) + 1} / {totalPages}
                          </span>
                          <button
                            type="button"
                            disabled={activeBatch?.remote ? !remoteNextCursor : safePage >= totalPages - 1}
                            onClick={() => activeBatch?.remote
                              ? void loadRemotePage(activeBatch.id, remotePage + 1, remoteNextCursor).catch((error) => setApiNotice(String(error)))
                              : setTablePage((p) => Math.min(totalPages - 1, p + 1))}
                            className="rounded-md border border-border bg-surface-elevated px-2.5 py-1 text-ink disabled:opacity-40"
                          >
                            Next
                          </button>
                        </div>
                      </div>
              </section>
            </div>
          )}
        </main>
      </div>

      <NewJobModal
        open={newJobOpen}
        serverManaged={durableEnabled}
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
        onStart={handleStartBatch}
      />

      <SettingsModal
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        config={llmConfig}
        onSave={saveConfig}
        envKeys={envKeys}
        authState={authState}
        onAuthChange={fetchHealthStatus}
        activeJobId={activeBatch?.remote ? activeBatch.id : undefined}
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

      {deleteIntent && (
        <DeleteConfirmationDialog
          title={deleteIntent.title}
          description={deleteIntent.description}
          confirmLabel={deleteIntent.confirmLabel}
          busy={deleting}
          onCancel={() => setDeleteIntent(null)}
          onConfirm={() => void confirmDeletion()}
        />
      )}
    </div>
  );
}
