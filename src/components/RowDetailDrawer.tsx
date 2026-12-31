"use client";

import { useEffect, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  ExternalLink,
  Globe,
  Mail,
  MapPin,
  Phone,
  Save,
  X,
} from "lucide-react";
import { businessScore } from "@/lib/row-helpers";
import { AnalyzedRow, LeadStatus } from "@/lib/types";

interface RowDetailDrawerProps {
  row: AnalyzedRow | null;
  rank: number | null;
  onClose: () => void;
  onUpdateRow?: (updated: AnalyzedRow) => void;
}

const LEAD_STATUSES: Array<{ value: LeadStatus; label: string; active: string }> = [
  { value: "", label: "Unreviewed", active: "border-border bg-surface-elevated text-ink" },
  { value: "verified", label: "Verified", active: "border-emerald-500/50 bg-emerald-500/15 text-emerald-300" },
  { value: "contacted", label: "Contacted", active: "border-sky-500/50 bg-sky-500/15 text-sky-300" },
  { value: "review", label: "Review", active: "border-amber-500/50 bg-amber-500/15 text-amber-200" },
  { value: "ignore", label: "Ignore", active: "border-rose-500/50 bg-rose-500/15 text-rose-300" },
];

export function RowDetailDrawer({ row, rank, onClose, onUpdateRow }: RowDetailDrawerProps) {
  const [draftScore, setDraftScore] = useState(0);
  const [draftType, setDraftType] = useState("");
  const [draftOrganizer, setDraftOrganizer] = useState("");
  const [draftNotes, setDraftNotes] = useState("");
  const [draftStatus, setDraftStatus] = useState<LeadStatus>("");
  const [savedTick, setSavedTick] = useState(false);

  useEffect(() => {
    if (!row) return;
    setDraftScore(row.score);
    setDraftType(row.type);
    setDraftOrganizer(row.organizerName);
    setDraftNotes(row.notes);
    setDraftStatus(row.leadStatus || "");
    setSavedTick(false);
  }, [row]);

  useEffect(() => {
    if (!row) return;
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") onClose();
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [row, onClose]);

  if (!row) return null;

  const decision = row.classification;
  const acceptedScore = businessScore(row);
  const scoreTone =
    row.score >= 70
      ? "bg-emerald-500/15 text-emerald-400 border-emerald-500/30"
      : row.score >= 50
      ? "bg-amber-500/15 text-amber-300 border-amber-500/30"
      : row.score >= 20
      ? "bg-slate-500/15 text-slate-300 border-slate-500/30"
      : "bg-rose-500/15 text-rose-400 border-rose-500/30";

  function handleSaveEdits() {
    if (!row || !onUpdateRow) return;
    onUpdateRow({
      ...row,
      score: Math.max(0, Math.min(100, Number(draftScore) || 0)),
      type: draftType.trim() || row.type,
      organizerName: draftOrganizer.trim(),
      notes: draftNotes.trim(),
      leadStatus: draftStatus,
    });
    setSavedTick(true);
    setTimeout(() => setSavedTick(false), 1500);
  }

  return (
    <div
      className="animate-fade-in fixed inset-0 z-50 flex justify-end bg-black/55 backdrop-blur-[3px]"
      role="dialog"
      aria-modal="true"
      aria-label={`Lead details for ${row.companyOrEventName}`}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="glass-panel animate-drawer-in flex h-full w-full max-w-lg flex-col border-l border-border shadow-2xl">
        <div className="flex items-start justify-between border-b border-border-subtle p-5">
          <div className="min-w-0 pr-3">
            <div className="mb-1.5 flex items-center gap-2">
              {rank !== null && (
                <span className="rounded bg-surface-elevated px-1.5 py-0.5 font-mono text-[11px] font-semibold text-ink-muted">
                  #{rank}
                </span>
              )}
              <span className={`rounded-full border px-2 py-0.5 font-mono text-xs font-semibold tabular-nums ${scoreTone}`}>
                {acceptedScore === null ? "Unscored" : "Score " + acceptedScore}
              </span>
              <span className="rounded bg-surface-elevated px-2 py-0.5 text-[11px] text-ink-muted">
                {row.providerUsed}
                {row.fallbackReason ? ` · ${row.fallbackReason}` : ""}
              </span>
            </div>
            <h3 className="truncate text-base font-semibold text-ink">{row.companyOrEventName}</h3>
            <a
              href={row.website}
              target="_blank"
              rel="noreferrer"
              className="mt-0.5 inline-flex items-center gap-1 font-mono text-xs text-accent hover:underline"
            >
              {row.website}
              <ExternalLink className="h-3 w-3" />
            </a>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close lead details"
            className="btn-tactile rounded-lg p-1.5 text-ink-muted hover:bg-surface-elevated hover:text-ink"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        <div className="flex-1 space-y-5 overflow-y-auto p-5 text-sm">
          {/* Lead Status Tags */}
          {onUpdateRow && (
            <div>
              <h4 className="mb-2 text-xs font-semibold uppercase tracking-wide text-ink-dim">
                Lead Status
              </h4>
              <div className="flex flex-wrap gap-1.5">
                {LEAD_STATUSES.map((s) => (
                  <button
                    key={s.value || "none"}
                    type="button"
                    onClick={() => {
                      setDraftStatus(s.value);
                      onUpdateRow({ ...row, leadStatus: s.value });
                    }}
                    className={`rounded-full border px-3 py-1 text-[11px] font-medium transition ${
                      draftStatus === s.value
                        ? s.active
                        : "border-border-subtle bg-canvas/50 text-ink-dim hover:text-ink"
                    }`}
                  >
                    {s.label}
                  </button>
                ))}
              </div>
            </div>
          )}

          {decision && (
            <details open className="rounded-lg border border-border-subtle bg-canvas/50 p-3 text-xs">
              <summary className="cursor-pointer font-semibold text-ink">Classification decision</summary>
              <div className="mt-3 space-y-2 text-ink-muted">
                <p className="font-medium text-ink">{decision.acceptedDecision.toLowerCase().replaceAll("_", " ")}</p>
                <p>{decision.explanation}</p>
                <p>Business activity · {decision.businessType}</p>
                {row.organizerName && <p>Organiser · {row.organizerName}</p>}
                <p>Event ownership · {decision.ownership === null ? "unknown" : decision.ownership ? "yes" : "no"}</p>
                <p>Freshness · {decision.freshness.replaceAll("_", " ")}</p>
                <p>Contact completeness · {decision.contactCompleteness}</p>
                <p>Evidence · {decision.validation.replaceAll("_", " ")}{decision.incompleteCoverage ? " · partial site coverage" : ""}</p>
                <p>Classification source · {decision.model || "Website access"}{decision.model ? " · " + decision.mode : ""}</p>
                {acceptedScore === null && decision.proposedScore !== null && <p>Unaccepted proposed score · {decision.proposedScore}</p>}
                {decision.ownedEvents.map((event, index) => (
                  <div key={event.sourceId + index} className="rounded border border-border-subtle p-2">
                    <p className="text-ink">{event.name || "Unnamed event"} · {event.eventType} · {event.role}</p>
                    {(event.date || event.venue) && <p>{[event.date, event.venue].filter(Boolean).join(" · ")}</p>}
                    <a href={event.sourceUrl} target="_blank" rel="noreferrer" className="break-all text-accent hover:underline">{event.sourceUrl}</a>
                    <blockquote>{event.evidenceQuote}</blockquote>
                  </div>
                ))}
                {decision.evidence.map((citation, index) => (
                  <div key={citation.sourceId + index}>
                    <a href={citation.sourceUrl} target="_blank" rel="noreferrer" className="break-all text-accent hover:underline">{citation.sourceUrl}</a>
                    <blockquote>{citation.evidenceQuote}</blockquote>
                  </div>
                ))}
              </div>
            </details>
          )}

          {!decision && (
          <div className="space-y-3 rounded-lg border border-border-subtle bg-canvas/50 p-3.5 text-xs">
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="text-ink-dim">Type</label>
                <input
                  type="text"
                  value={draftType}
                  onChange={(e) => setDraftType(e.target.value)}
                  className="mt-1 w-full rounded-md border border-border bg-surface-elevated px-2.5 py-1.5 text-xs text-ink focus:border-accent"
                />
              </div>
              <div>
                <label className="text-ink-dim">Score (0–100)</label>
                <input
                  type="number"
                  min={0}
                  max={100}
                  value={draftScore}
                  onChange={(e) => setDraftScore(Number(e.target.value))}
                  className="mt-1 w-full rounded-md border border-border bg-surface-elevated px-2.5 py-1.5 font-mono text-xs text-ink focus:border-accent"
                />
              </div>
            </div>
            <div>
              <label className="text-ink-dim">Organizer Name</label>
              <input
                type="text"
                value={draftOrganizer}
                onChange={(e) => setDraftOrganizer(e.target.value)}
                className="mt-1 w-full rounded-md border border-border bg-surface-elevated px-2.5 py-1.5 text-xs text-ink outline-none focus:border-accent"
              />
            </div>
            <div>
              <label className="text-ink-dim">Notes</label>
              <textarea
                rows={2}
                value={draftNotes}
                onChange={(e) => setDraftNotes(e.target.value)}
                className="mt-1 w-full rounded-md border border-border bg-surface-elevated px-2.5 py-1.5 text-xs text-ink outline-none focus:border-accent"
              />
            </div>
            {onUpdateRow && (
              <div className="flex items-center justify-between pt-1">
                <span className="font-mono text-[11px] text-ink-dim">
                  HTTP {row.httpStatus ?? "—"} · {row.siteState}
                </span>
                <button
                  type="button"
                  onClick={handleSaveEdits}
                  className="wb-btn-primary inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold"
                >
                  <Save className="h-3.5 w-3.5" aria-hidden="true" />
                  {savedTick ? "Saved!" : "Save Changes"}
                </button>
              </div>
            )}
          </div>

          )}

          {!decision && row.evidenceQuote && (
            <div
              className={`rounded-xl border p-3 text-xs ${
                row.quoteVerified
                  ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-100"
                  : "border-amber-500/30 bg-amber-500/10 text-amber-100"
              }`}
            >
              <div className="mb-1 flex items-center gap-1.5 font-semibold">
                <CheckCircle2
                  className={`h-3.5 w-3.5 ${
                    row.quoteVerified ? "text-emerald-400" : "text-amber-400"
                  }`}
                />
                {row.quoteVerified
                  ? "Evidence Quote (Verified in page text)"
                  : "Evidence Quote (Unverified — check manually)"}
              </div>
              <blockquote className="italic opacity-90">&ldquo;{row.evidenceQuote}&rdquo;</blockquote>
            </div>
          )}

          {!decision && row.upcomingEvents && row.upcomingEvents.length > 0 && (
            <div>
              <h4 className="mb-1.5 text-xs font-semibold uppercase tracking-wide text-ink-dim">
                Upcoming Events (JSON-LD)
              </h4>
              <div className="space-y-1.5">
                {row.upcomingEvents.map((ev, i) => (
                  <div
                    key={`${ev.name}-${i}`}
                    className="rounded-lg border border-sky-500/20 bg-sky-500/5 px-3 py-2 text-xs"
                  >
                    <div className="font-medium text-ink">{ev.name}</div>
                    <div className="mt-0.5 font-mono text-[11px] text-ink-muted">
                      {[ev.startDate, ev.location].filter(Boolean).join(" · ") || "Upcoming"}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {row.emailDomainMismatch && (
            <div className="flex items-start gap-2.5 rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-200">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
              <div>
                <div className="font-semibold">Email domain differs from website</div>
                <div className="mt-0.5 text-amber-200/80">
                  Detected external domain(s):{" "}
                  <span className="font-mono">{row.mismatchedEmailDomains.join(", ")}</span>.
                </div>
              </div>
            </div>
          )}

          {/* Contacts */}
          <div className="space-y-3">
            <h4 className="text-xs font-semibold uppercase tracking-wide text-ink-dim">
              Extracted Contacts &amp; Location
            </h4>
            <div className="space-y-2 rounded-lg border border-border-subtle bg-canvas/40 p-3 text-xs">
              <div className="flex items-start gap-2">
                <Mail className="mt-0.5 h-3.5 w-3.5 shrink-0 text-ink-dim" />
                <div className="min-w-0 break-all font-mono text-ink">
                  {row.emails.length > 0 ? row.emails.join(", ") : <span className="text-ink-dim">None found</span>}
                </div>
              </div>
              <div className="flex items-start gap-2">
                <Phone className="mt-0.5 h-3.5 w-3.5 shrink-0 text-ink-dim" />
                <div className="font-mono text-ink">
                  {row.phones.length > 0 ? row.phones.join(", ") : <span className="text-ink-dim">None found</span>}
                </div>
              </div>
              <div className="flex items-start gap-2">
                <MapPin className="mt-0.5 h-3.5 w-3.5 shrink-0 text-ink-dim" />
                <div className="text-ink">
                  {[row.address, row.city, row.state, row.country].filter(Boolean).join(", ") || (
                    <span className="text-ink-dim">None found</span>
                  )}
                </div>
              </div>
            </div>
          </div>

          {/* Signals */}
          <div className="space-y-3">
            <h4 className="text-xs font-semibold uppercase tracking-wide text-ink-dim">
              Signal Breakdown
            </h4>
            <div>
              <div className="mb-1.5 flex items-center gap-1.5 text-xs font-medium text-emerald-400">
                <CheckCircle2 className="h-3.5 w-3.5" />
                Positive Organizer Signals ({row.positiveSignals.length})
              </div>
              {row.positiveSignals.length > 0 ? (
                <div className="flex flex-wrap gap-1.5">
                  {row.positiveSignals.map((sig) => (
                    <span
                      key={sig}
                      className="rounded-md border border-emerald-500/20 bg-emerald-500/10 px-2 py-0.5 font-mono text-[11px] text-emerald-300"
                    >
                      {sig}
                    </span>
                  ))}
                </div>
              ) : (
                <p className="text-xs text-ink-dim">No strong B2B organizer signals detected.</p>
              )}
            </div>

            <div>
              <div className="mb-1.5 flex items-center gap-1.5 text-xs font-medium text-rose-400">
                <AlertTriangle className="h-3.5 w-3.5" />
                Negative Signal Categories ({row.negativeSignals.length})
              </div>
              {row.negativeSignals.length > 0 ? (
                <div className="space-y-1.5">
                  {row.negativeSignals.map((hit) => (
                    <div
                      key={hit.category}
                      className="rounded-md border border-rose-500/20 bg-rose-500/5 px-2.5 py-1.5 text-xs"
                    >
                      <div className="font-medium text-rose-300">{hit.category}</div>
                      <div className="mt-0.5 font-mono text-[11px] text-ink-muted">
                        {hit.keywords.join(", ")}
                      </div>
                    </div>
                  ))}
                </div>
              ) : (
                <p className="text-xs text-ink-dim">No negative agency/supplier signals detected.</p>
              )}
            </div>
          </div>

          {row.pagesCrawled.length > 0 && (
            <div>
              <h4 className="mb-1.5 text-xs font-semibold uppercase tracking-wide text-ink-dim">
                Pages Crawled
              </h4>
              <ul className="space-y-1 text-xs">
                {row.pagesCrawled.map((url) => (
                  <li key={url} className="flex items-center gap-1.5 font-mono text-ink-muted">
                    <Globe className="h-3 w-3 shrink-0 text-ink-dim" />
                    <span className="truncate">{url}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
