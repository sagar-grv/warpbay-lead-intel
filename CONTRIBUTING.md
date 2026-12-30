# Contributing to WarpBay Lead Intelligence

Thanks for contributing! WarpBay is intentionally built on a **\$0 free-tier stack** with strict security, generalization, and regression-testing standards.

---

## 1. Local Setup

```bash
git clone https://github.com/sagar-grv/warpbay-lead-intel.git
cd warpbay-lead-intel
npm install
cp .env.example .env.local   # Optional: add free Groq / Gemini / NVIDIA keys
npm run dev
```

The app runs in **Heuristic (`\$0`)** mode out of the box with zero API keys.

---

## 2. Branch & Commit Workflow

- Work on a focused feature/fix branch off `main` (e.g., `fix/email-validator`, `feat/ui-polish`).
- Write clear Conventional Commits (`feat:`, `fix:`, `docs:`, `test:`, `chore:`).
- Do **not** force-push `main` or rewrite published history.
- Never commit `.env.local`, API keys, scratch outputs, or temporary scripts.

---

## 3. Mandatory Pre-PR Checks

All three commands must exit **`0`** before opening or merging a PR:

```bash
npm test            # Zero-dependency Node test runner (211 tests across 19 suites)
npx tsc --noEmit    # Strict TypeScript typecheck
npm run build       # Production Next.js 15 build
```

---

## 4. Engineering Guardrails

1. **Zero hard-coded validation literals:** Fixes in `src/lib/` and regression tests must be **generic**. Never hard-code domain names, company names, venues, or event names to pass a specific row.
2. **Preserve security controls:** Do not weaken SSRF/DNS checks (`url-safety.ts`), manual redirect validation, response size caps, timeouts, Origin CSRF checks, rate limits, HMAC cookies, prompt-injection isolation (`<untrusted_webpage_data>`), secret redaction (`logger.ts`), or CSV formula neutralization (`export.ts`).
3. **Keep it `\$0`:** Do not introduce paid SaaS dependencies, paid scraping APIs, or bloated runtime packages where native APIs/CSS work.
4. **Preserve backward compatibility:** Keep CSV/TSV export column order, IndexedDB schema (`warpbay_organizer_intel_db`), and `/api/*` response contracts compatible. New fields must be optional.
5. **UI & motion discipline:** Follow [`docs/FRONTEND.md`](./docs/FRONTEND.md) — GPU-only `transform`/`opacity`, exact easing tokens, `:focus-visible` rings, `aria-label`s, and `prefers-reduced-motion` / `prefers-reduced-transparency` support.

---

## 5. Adding Tests

- Use Node's built-in `node:test` and `node:assert/strict` (loaded via `tests/loader.mjs`).
- Place offline mocked-HTML fixtures in `tests/regression-*.test.ts` using synthetic `.example` domains.
- Test both positive and negative boundaries (e.g., verify a cap triggers AND a genuine flagship organizer is still preserved).
