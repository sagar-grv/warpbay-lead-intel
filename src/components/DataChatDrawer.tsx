"use client";

import { useEffect, useState } from "react";
import { Loader2, Send, Sparkles, X } from "lucide-react";
import { AnalyzedRow, LLMConfig } from "@/lib/types";

interface Message {
  role: "user" | "assistant";
  text: string;
  provider?: string;
}

interface DataChatDrawerProps {
  open: boolean;
  onClose: () => void;
  rows: AnalyzedRow[];
  llmConfig: LLMConfig;
}

const SUGGESTIONS = [
  "List organizers (70+) with emails in Mumbai or Delhi",
  "Which sites have email domain mismatches?",
  "Summarize the top parent organizers",
  "Which blocked sites should I check manually?",
];

export function DataChatDrawer({ open, onClose, rows, llmConfig }: DataChatDrawerProps) {
  const [messages, setMessages] = useState<Message[]>([]);
  const [input, setInput] = useState("");
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!open) return;
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") onClose();
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  async function ask(question: string) {
    const trimmed = question.trim();
    if (!trimmed || loading) return;
    setMessages((prev) => [...prev, { role: "user", text: trimmed }]);
    setInput("");
    setLoading(true);
    try {
      const compactRows = rows.slice(0, 220).map((r) => ({
        website: r.website,
        companyOrEventName: r.companyOrEventName.slice(0, 180),
        type: r.type.slice(0, 80),
        eventType: (r.eventType || "").slice(0, 80),
        score: r.score,
        organizerName: (r.organizerName || "").slice(0, 120),
        emails: (r.emails || []).slice(0, 5),
        phones: (r.phones || []).slice(0, 4),
        city: (r.city || "").slice(0, 80),
        state: (r.state || "").slice(0, 80),
        country: (r.country || "").slice(0, 80),
        emailDomainMismatch: Boolean(r.emailDomainMismatch),
        leadStatus: (r.leadStatus || "").slice(0, 30),
        notes: (r.notes || "").slice(0, 240),
      }));
      const res = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          question: trimmed,
          rows: compactRows,
          llmConfig: {
            geminiApiKey: llmConfig.geminiApiKey,
            groqApiKey: llmConfig.groqApiKey,
            nvidiaApiKey: llmConfig.nvidiaApiKey,
            openrouterApiKey: llmConfig.openrouterApiKey,
          },
        }),
      });
      const data = await res.json();
      setMessages((prev) => [
        ...prev,
        {
          role: "assistant",
          text: data.answer || data.error || "Could not answer right now.",
          provider: data.providerUsed,
        },
      ]);
    } catch (err) {
      setMessages((prev) => [
        ...prev,
        { role: "assistant", text: err instanceof Error ? err.message : "Network error." },
      ]);
    } finally {
      setLoading(false);
    }
  }

  return (
    <div
      className="animate-fade-in fixed inset-0 z-50 flex justify-end bg-black/55 backdrop-blur-[3px]"
      role="dialog"
      aria-modal="true"
      aria-label="Ask Your Data AI Assistant"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="glass-panel animate-drawer-in flex h-full w-full max-w-md flex-col border-l border-border shadow-2xl">
        <div className="flex items-center justify-between border-b border-border-subtle px-5 py-4">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-xl border border-violet-500/30 bg-violet-500/15 text-accent">
              <Sparkles className="h-4 w-4" aria-hidden="true" />
            </div>
            <div>
              <h3 className="text-sm font-semibold tracking-tight text-ink">
                Ask Your Data
              </h3>
              <p className="font-mono text-[10px] tracking-wide text-ink-dim tabular-nums">
                AI · {rows.length} rows indexed
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="btn-tactile rounded-lg p-1.5 text-ink-muted hover:bg-surface-elevated hover:text-ink"
            aria-label="Close data chat"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        <div className="flex-1 space-y-3 overflow-y-auto p-4 text-xs">
          {messages.length === 0 ? (
            <div className="space-y-4 pt-6">
              <p className="text-center text-xs leading-relaxed text-ink-muted">
                Ask natural-language questions about your active batch — zero hallucinations,
                answers strictly from your scraped rows.
              </p>
              <div className="space-y-2">
                {SUGGESTIONS.map((s) => (
                  <button
                    key={s}
                    type="button"
                    onClick={() => void ask(s)}
                    className="btn-tactile flex w-full items-center justify-between gap-2 rounded-xl border border-border-subtle bg-canvas/55 px-3.5 py-2.5 text-left text-xs text-ink hover:border-violet-500/40 hover:bg-violet-500/10"
                  >
                    <span>{s}</span>
                    <Sparkles className="h-3.5 w-3.5 shrink-0 text-accent" aria-hidden="true" />
                  </button>
                ))}
              </div>
            </div>
          ) : (
            messages.map((m, idx) => (
              <div
                key={idx}
                className={`animate-float-in rounded-2xl px-3.5 py-2.5 leading-relaxed ${
                  m.role === "user"
                    ? "ml-8 border border-violet-500/30 bg-violet-500/15 text-ink"
                    : "mr-4 border border-border-subtle bg-surface-elevated/70 text-ink-muted"
                }`}
              >
                <div className="whitespace-pre-wrap">{m.text}</div>
                {m.provider && (
                  <div className="mt-1.5 font-mono text-[9px] uppercase tracking-wider text-ink-dim">
                    {m.provider}
                  </div>
                )}
              </div>
            ))
          )}
          {loading && (
            <div
              aria-live="polite"
              className="animate-fade-in mr-8 flex items-center gap-2 rounded-2xl border border-border-subtle bg-surface-elevated/60 px-3.5 py-2.5 text-ink-muted"
            >
              <Loader2 className="h-3.5 w-3.5 animate-spin text-accent" aria-hidden="true" />
              Analyzing your rows…
            </div>
          )}
        </div>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            void ask(input);
          }}
          className="border-t border-border-subtle p-3.5"
        >
          <div className="flex items-center gap-2 rounded-xl border border-border bg-canvas/70 px-3 py-1.5 transition-colors focus-within:border-accent focus-within:ring-2 focus-within:ring-violet-500/30">
            <input
              type="text"
              name="chatQuestion"
              aria-label="Ask about your leads"
              autoComplete="off"
              value={input}
              onChange={(e) => setInput(e.target.value)}
              placeholder="Ask about scores, emails, cities…"
              className="flex-1 bg-transparent py-1 text-xs text-ink placeholder:text-ink-dim focus-visible:shadow-none"
            />
            <button
              type="submit"
              disabled={!input.trim() || loading}
              className="wb-btn-primary flex h-7 w-7 items-center justify-center rounded-lg disabled:opacity-40"
              aria-label="Send question"
            >
              <Send className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
