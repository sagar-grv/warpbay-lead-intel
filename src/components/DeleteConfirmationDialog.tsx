"use client";

import { useEffect, useRef } from "react";
import { AlertTriangle, Trash2 } from "lucide-react";

interface DeleteConfirmationDialogProps {
  title: string;
  description: string;
  confirmLabel: string;
  busy: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}

export function DeleteConfirmationDialog({ title, description, confirmLabel, busy, onCancel, onConfirm }: DeleteConfirmationDialogProps) {
  const cancelButton = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    cancelButton.current?.focus();
    return () => {
      document.body.style.overflow = previousOverflow;
      previousFocus?.focus();
    };
  }, []);

  function handleKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
    if (event.key === "Escape") {
      event.preventDefault();
      if (!busy) onCancel();
      return;
    }
    if (event.key !== "Tab") return;
    const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"));
    if (!buttons.length) return;
    const first = buttons[0];
    const last = buttons[buttons.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }

  return (
    <div className="fixed inset-0 z-[70] flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm" onClick={(event) => { if (event.target === event.currentTarget && !busy) onCancel(); }}>
      <div role="alertdialog" aria-modal="true" aria-labelledby="delete-confirmation-title" aria-describedby="delete-confirmation-description" onKeyDown={handleKeyDown} className="glass-panel w-full max-w-md rounded-2xl border border-rose-500/25 p-6 shadow-2xl">
        <div className="mb-5 flex h-11 w-11 items-center justify-center rounded-xl border border-rose-500/25 bg-rose-500/10 text-rose-300"><AlertTriangle size={21} aria-hidden="true" /></div>
        <h2 id="delete-confirmation-title" className="text-xl font-semibold text-ink">{title}</h2>
        <p id="delete-confirmation-description" className="mt-2 text-sm leading-6 text-ink-muted">{description}</p>
        <div className="mt-7 flex justify-end gap-3">
          <button ref={cancelButton} type="button" disabled={busy} onClick={onCancel} className="btn-tactile rounded-lg border border-border bg-surface-elevated px-4 py-2.5 text-sm font-medium text-ink disabled:opacity-50">Cancel</button>
          <button type="button" disabled={busy} onClick={onConfirm} className="btn-tactile inline-flex items-center gap-2 rounded-lg bg-rose-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-rose-500 disabled:opacity-50"><Trash2 size={15} aria-hidden="true" />{busy ? "Deleting…" : confirmLabel}</button>
        </div>
      </div>
    </div>
  );
}
