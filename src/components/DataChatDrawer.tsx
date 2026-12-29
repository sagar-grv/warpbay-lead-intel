"use client";

import { useState } from "react";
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
    <div className="fixed inset-0 z-50 flex justify-end bg-black/50 backdrop-blur-[3px] animate-fade-in">
      <div className="glass-panel flex h-full w-full max-w-md flex-col border-l border-white/15 shadow-2xl animate-drawer-in">
        <div className="flex items-center justify-between border-b border-white/10 px-5 py-4">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-xl border border-sky-400/30 bg-gradient-to-br from-sky-400/20 to-emerald-400/15 text-sky-300">
              <Sparkles className="h-4 w-4" />
            </div>
            <div>
              <h3 className="text-sm font-semibold tracking-tight text-ink">
                Ask Your Data
              </h3>
              <p className="font-mono text-[10px] tracking-wide text-ink-dim">
                AI · {rows.length} rows indexed
              </p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="btn-tactile rounded-lg p-1.5 text-ink-muted hover:bg-white/10 hover:text-ink"
            aria-label="Close data chat"
          >
            <X className="h-4 w-4" />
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
                    className="btn-tactile flex w-full items-center justify-between rounded-xl border border-white/10 bg-white/[0.04] px-3.5 py-2.5 text-left text-xs text-ink transition hover:border-sky-400/40 hover:bg-sky-400/10"
                  >
                    <span>{s}</span>
                    <Sparkles className="h-3.5 w-3.5 shrink-0 text-sky-300/80" />
                  </button>
                ))}
              </div>
            </div>
          ) : (
            messages.map((m, idx) => (
              <div
                key={idx}
                className={`rounded-2xl px-3.5 py-2.5 leading-relaxed ${
                  m.role === "user"
                    ? "ml-8 border border-sky-400/30 bg-sky-500/15 text-ink"
                    : "mr-4 border border-white/10 bg-white/[0.05] text-ink-muted"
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
            <div className="mr-8 flex items-center gap-2 rounded-2xl border border-white/10 bg-white/[0.04] px-3.5 py-2.5 text-ink-muted">
              <Loader2 className="h-3.5 w-3.5 animate-spin text-sky-400" />
              Analyzing your rows...
            </div>
          )}
        </div>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            void ask(input);
          }}
          className="border-t border-white/10 p-3.5"
        >
          <div className="flex items-center gap-2 rounded-xl border border-white/15 bg-black/30 px-3 py-1.5 focus-within:border-sky-400/60">
            <input
              type="text"
              value={input}
              onChange={(e) => setInput(e.target.value)}
              placeholder="Ask about scores, emails, cities..."
              className="flex-1 bg-transparent py-1 text-xs text-ink placeholder:text-ink-dim outline-none"
            />
            <button
              type="submit"
              disabled={!input.trim() || loading}
              className="btn-tactile flex h-7 w-7 items-center justify-center rounded-lg bg-sky-500 text-white transition hover:bg-sky-400 disabled:opacity-40"
              aria-label="Send question"
            >
              <Send className="h-3.5 w-3.5" />
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
