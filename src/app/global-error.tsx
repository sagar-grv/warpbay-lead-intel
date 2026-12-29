"use client";

export default function GlobalError({
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <html lang="en" className="dark">
      <body className="flex min-h-screen items-center justify-center bg-[#111018] px-5 text-[#f4f4f7]">
        <div className="max-w-md rounded-2xl border border-[#2a2938] bg-[#191822] p-7 text-center">
          <h2 className="text-lg font-semibold">Application Error</h2>
          <p className="mt-2 text-xs text-[#a19eb4]">
            A critical rendering error occurred. Reload or try again — local IndexedDB batches remain preserved.
          </p>
          <button
            type="button"
            onClick={reset}
            className="mt-5 rounded-lg bg-[#8b5cf6] px-4 py-2 text-xs font-semibold text-white hover:bg-[#9333ea]"
          >
            Reload view
          </button>
        </div>
      </body>
    </html>
  );
}
