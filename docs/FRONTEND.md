# Frontend Architecture

WarpBay's frontend is a **Next.js 15.5 App Router** + **React 19** + **TypeScript 5.7** + **Tailwind CSS 3.4** client workspace designed for crisp visual hierarchy, off-main-thread motion, and 10,000+ row responsiveness.

---

## Directory Structure

```text
src/
├── app/
│   ├── layout.tsx          # Root HTML shell, viewport theme-color, skip-to-content link
│   ├── globals.css         # Theme CSS variables, surface primitives, motion tokens, a11y rules
│   ├── page.tsx            # Entry route mounting <OrganizerDashboard />
│   ├── error.tsx           # Route-level error boundary (preserves IndexedDB data)
│   └── global-error.tsx    # Root error boundary fallback
└── components/
    ├── OrganizerDashboard.tsx   # Main shell: sidebar, chrome header, chunked runner, directory table
    ├── ScreeningOverview.tsx    # Job queue overview: SVG outcomes donut, quota meters, bulk actions
    ├── ScoreChart.tsx           # Interactive 5-bucket score distribution filter bar
    ├── ParentOrganizerView.tsx  # Collapsible parent-organizer entity grouping view
    ├── NewJobModal.tsx          # Bulk URL paste/CSV drop modal with 3-depth selector
    ├── RowDetailDrawer.tsx      # Slide-over lead inspector, inline edits, status tags, evidence quotes
    ├── DataChatDrawer.tsx       # "Ask Your Data" AI query drawer over the active batch
    └── SettingsModal.tsx        # BYOK provider keys, model test buttons, passcode unlock, Sheets URL
```

---

## State & Client Persistence

- **Primary storage:** Browser **IndexedDB** (`warpbay_organizer_intel_db`, version `1`, object store `batches`, keyed by `id`) via singleton handle in [`src/lib/storage.ts`](../src/lib/storage.ts).
- **LocalStorage keys (preferences only):**
  - `warpbay_llm_config_v1` — User-provided BYOK API keys, preferred provider, model overrides, Google Sheets webhook URL/secret.
  - `warpbay_theme_v1` — `"dark"` | `"light"` theme preference.
  - `warpbay_batches_v1` — Legacy fallback migration key (read once if IndexedDB is empty).
- **Scale & responsiveness:**
  - `useDeferredValue(search)` keeps typing responsive while filtering large batches.
  - `Lead directory` paginates at **`100` rows/page** while select-all, bulk delete, and CSV/TSV export target the full filtered/selected set.
  - **Pause/Resume** computes remaining URLs by set-difference (`getRemainingUrls`) so parallel chunks completing out of order never skip or duplicate domains.
  - **Cross-batch cache** (`buildDomainCache`) reuses prior healthy classifications while never caching transient `error`, `blocked`, or `timeout` rows.

---

## Design System & Theme Tokens

Defined in [`src/app/globals.css`](../src/app/globals.css) and mapped in [`tailwind.config.ts`](../tailwind.config.ts).

| Token | Dark (Obsidian & Violet) | Light | Purpose |
|---|---|---|---|
| `--wb-sidebar` | `#0d0c13` | `#f6f5fa` | Navigation rail |
| `--wb-canvas` | `#111018` | `#faf9fd` | Page background with subtle radial depth |
| `--wb-surface` | `#181721` | `#ffffff` | Card, table, modal, and drawer surfaces |
| `--wb-elevated` | `#211f2d` | `#f1eff8` | Inputs, pills, hover states |
| `--wb-border` | `#2c2a3a` | `#e3e0ee` | Card and control borders |
| `--wb-ink` | `#f4f4f7` | `#171525` | Primary text |
| `--wb-ink-muted` | `#a6a3b8` | `#5a5670` | Secondary copy |
| `--wb-ink-dim` | `#7b7790` | `#736f88` | Metadata, labels, placeholders |
| `--wb-violet` | `#a855f7` | `#7c3aed` | Accent, links, focus ring |
| `--wb-violet-strong` | `#8b5cf6` | `#6d28d9` | Primary CTAs, active progress bars |

---

## Motion System

Zero external animation dependencies — all motion runs in pure CSS off the main thread so scraping and streaming never drop frames:

- **Timing curves:**
  - `--ease-out: cubic-bezier(0.23, 1, 0.32, 1)` — entrances, modals, tactile settle
  - `--ease-in-out: cubic-bezier(0.77, 0, 0.175, 1)` — on-screen movement
  - `--ease-drawer: cubic-bezier(0.32, 0.72, 0, 1)` — slide-over drawers
- **Compositor-only properties:** `transform`, `opacity`, and SVG `stroke-dashoffset` (`scaleX` bars instead of `width` transitions; no `transition: all`; no `scale(0)` entrances).
- **Live feedback:** `.wb-progress-shimmer` sweep on running progress bars, `.wb-pulse-dot` status beacon, and `scale(0.97)` `:active` press feedback.
- **Accessibility media queries:**
  - `@media (prefers-reduced-motion: reduce)` — replaces transform slides/shimmers/pulses with short opacity fades.
  - `@media (prefers-reduced-transparency: reduce)` — solidifies translucent `.wb-chrome` header chrome.
  - `@media (hover: hover) and (pointer: fine)` — gates hover lifts to true pointer devices.

---

## Accessibility & UX Standards

- Skip-to-content link (`#main-content`) and `viewport.themeColor` for dark/light browser chrome.
- `color-scheme: light` / `dark` and explicit `<select>`/`<option>` colors for native Windows dark mode.
- Global `:focus-visible` violet ring replacing bare `outline-none`.
- `Escape` key and backdrop-click dismissal, `role="dialog"`, `aria-modal="true"`, and `overscroll-behavior: contain` on all modals and drawers.
- `aria-label` on icon-only buttons and inputs; `aria-live="polite"` on async progress badges, notices, and loading states; `tabular-nums` on every count, rank, date, and score.
