"use client";

import { AlertTriangle, RotateCcw } from "lucide-react";

export default function AppError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <div className="flex min-h-screen items-center justify-center bg-canvas px-5 text-ink">
      <div className="wb-card max-w-md rounded-2xl p-7 text-center">
        <div className="mx-auto flex h-11 w-11 items-center justify-center rounded-xl border border-rose-500/30 bg-rose-500/10 text-rose-400">
          <AlertTriangle className="h-5 w-5" />
        </div>
        <h2 className="mt-4 text-lg font-semibold tracking-tight text-ink">
          Something went wrong
        </h2>
        <p className="mt-2 text-xs leading-relaxed text-ink-muted">
          {error.message || "An unexpected UI error occurred. Your saved batches in IndexedDB are safe."}
        </p>
        <button
          type="button"
          onClick={reset}
          className="wb-btn-primary mt-5 inline-flex items-center gap-1.5 rounded-lg px-4 py-2 text-xs font-semibold"
        >
          <RotateCcw className="h-3.5 w-3.5" />
          Try again
        </button>
      </div>
    </div>
  );
}
