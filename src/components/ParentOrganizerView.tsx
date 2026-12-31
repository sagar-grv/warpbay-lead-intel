"use client";

import { businessScore } from "@/lib/row-helpers";

import { useMemo, useState } from "react";
import { Building2, ChevronDown, ChevronRight, ExternalLink, Mail } from "lucide-react";
import { AnalyzedRow } from "@/lib/types";

interface ParentOrganizerViewProps {
  items: Array<{ row: AnalyzedRow; rank: number }>;
  onSelectRow: (row: AnalyzedRow, rank: number) => void;
}

interface OrganizerGroup {
  key: string;
  name: string;
  rows: Array<{ row: AnalyzedRow; rank: number }>;
  avgScore: number;
  maxScore: number;
  emails: string[];
  countries: string[];
}

export function ParentOrganizerView({ items, onSelectRow }: ParentOrganizerViewProps) {
  const [expanded, setExpanded] = useState<Set<string>>(new Set());

  const groups = useMemo<OrganizerGroup[]>(() => {
    const map = new Map<string, OrganizerGroup>();
    items.forEach(({ row, rank }) => {
      if (businessScore(row) === null) return;
      const label = (row.organizerName || row.companyOrEventName || "Unknown").trim();
      const key =
        label
          .toLowerCase()
          .replace(/\s+(pvt\.?|ltd\.?|private|limited|llp|inc\.?)\b/gi, "")
          .trim() || label.toLowerCase();
      const existing = map.get(key);
      if (!existing) {
        map.set(key, {
          key,
          name: label,
          rows: [{ row, rank }],
          avgScore: row.score,
          maxScore: row.score,
          emails: [...row.emails],
          countries: row.country ? [row.country] : [],
        });
      } else {
        existing.rows.push({ row, rank });
        existing.maxScore = Math.max(existing.maxScore, row.score);
        const total = existing.rows.reduce((sum, item) => sum + item.row.score, 0);
        existing.avgScore = Math.round(total / existing.rows.length);
        for (const em of row.emails) {
          if (!existing.emails.includes(em)) existing.emails.push(em);
        }
        if (row.country && !existing.countries.includes(row.country)) {
          existing.countries.push(row.country);
        }
      }
    });

    return Array.from(map.values()).sort((a, b) => {
      if (b.maxScore !== a.maxScore) return b.maxScore - a.maxScore;
      return b.rows.length - a.rows.length;
    });
  }, [items]);

  function toggle(key: string) {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  if (groups.length === 0) {
    return (
      <div className="py-16 text-center text-xs text-ink-dim">
        No organizers to group yet.
      </div>
    );
  }

  return (
    <div className="max-h-[calc(100vh-260px)] min-h-[340px] divide-y divide-border-subtle overflow-y-auto">
      {groups.map((g) => {
        const isOpen = expanded.has(g.key) || g.rows.length > 1;
        const multi = g.rows.length > 1;
        return (
          <div key={g.key} className="bg-surface/60">
            <button
              type="button"
              onClick={() => toggle(g.key)}
              aria-expanded={isOpen}
              className="btn-tactile flex w-full flex-wrap items-center justify-between gap-3 px-4 py-3 text-left hover:bg-surface-elevated/60"
            >
              <div className="flex min-w-0 items-center gap-2.5">
                {isOpen ? (
                  <ChevronDown className="h-3.5 w-3.5 shrink-0 text-ink-dim" aria-hidden="true" />
                ) : (
                  <ChevronRight className="h-3.5 w-3.5 shrink-0 text-ink-dim" aria-hidden="true" />
                )}
                <Building2 className="h-4 w-4 shrink-0 text-accent" aria-hidden="true" />
                <span className="truncate text-sm font-semibold text-ink">{g.name}</span>
                <span
                  className={`rounded-full px-2 py-0.5 font-mono text-[10px] font-semibold ${
                    multi
                      ? "border border-sky-500/30 bg-sky-500/15 text-sky-300"
                      : "bg-surface-elevated text-ink-dim"
                  }`}
                >
                  {g.rows.length} {g.rows.length === 1 ? "site" : "shows"}
                </span>
                {g.countries.length > 0 && (
                  <span className="hidden text-[11px] text-ink-dim sm:inline">
                    {g.countries.join(", ")}
                  </span>
                )}
              </div>

              <div className="flex items-center gap-3 text-xs">
                {g.emails.length > 0 && (
                  <span className="hidden items-center gap-1 font-mono text-[11px] text-ink-muted md:inline-flex">
                    <Mail className="h-3 w-3 text-ink-dim" />
                    {g.emails.length} email{g.emails.length === 1 ? "" : "s"}
                  </span>
                )}
                <span
                  className={`rounded-full border px-2 py-0.5 font-mono text-[11px] font-semibold tabular-nums ${
                    g.maxScore >= 70
                      ? "border-emerald-500/30 bg-emerald-500/15 text-emerald-300"
                      : g.maxScore >= 50
                      ? "border-amber-500/30 bg-amber-500/15 text-amber-200"
                      : "border-slate-500/30 bg-slate-500/15 text-slate-300"
                  }`}
                >
                  Max {g.maxScore}
                </span>
              </div>
            </button>

            {isOpen && (
              <div className="animate-fade-in divide-y divide-border-subtle/60 border-t border-border-subtle/60 bg-canvas/40">
                {g.rows.map(({ row, rank }) => (
                  <div
                    key={row.id}
                    role="button"
                    tabIndex={0}
                    onClick={() => onSelectRow(row, rank)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        onSelectRow(row, rank);
                      }
                    }}
                    className="flex cursor-pointer flex-wrap items-center justify-between gap-2 px-10 py-2.5 text-xs transition-colors hover:bg-surface-elevated/50"
                  >
                    <div className="flex min-w-0 items-center gap-2.5">
                      <span className="w-7 font-mono text-[11px] text-ink-dim tabular-nums">
                        #{rank}
                      </span>
                      <span className="truncate font-medium text-ink">
                        {row.companyOrEventName}
                      </span>
                      <a
                        href={row.website}
                        target="_blank"
                        rel="noreferrer"
                        onClick={(e) => e.stopPropagation()}
                        className="inline-flex items-center gap-1 font-mono text-[11px] text-accent hover:underline"
                      >
                        {row.website.replace(/^https?:\/\/(www\.)?/i, "")}
                        <ExternalLink className="h-2.5 w-2.5 opacity-60" />
                      </a>
                    </div>
                    <div className="flex items-center gap-3">
                      <span className="text-ink-dim">{row.type}</span>
                      <span className="font-mono font-semibold text-ink tabular-nums">
                        {row.score}
                      </span>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
