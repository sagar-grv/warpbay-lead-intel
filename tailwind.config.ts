import type { Config } from "tailwindcss";

const config: Config = {
  darkMode: "class",
  content: [
    "./src/pages/**/*.{js,ts,jsx,tsx,mdx}",
    "./src/components/**/*.{js,ts,jsx,tsx,mdx}",
    "./src/app/**/*.{js,ts,jsx,tsx,mdx}",
  ],
  theme: {
    extend: {
      colors: {
        canvas: "var(--wb-canvas)",
        sidebar: "var(--wb-sidebar)",
        surface: "var(--wb-surface)",
        "surface-elevated": "var(--wb-elevated)",
        border: "var(--wb-border)",
        "border-subtle": "var(--wb-border-subtle)",
        ink: "var(--wb-ink)",
        "ink-muted": "var(--wb-ink-muted)",
        "ink-dim": "var(--wb-ink-dim)",
        accent: "var(--wb-violet)",
        "accent-strong": "var(--wb-violet-strong)",
      },
      fontFamily: {
        sans: ["Inter", "ui-sans-serif", "system-ui", "-apple-system", "Segoe UI", "sans-serif"],
        mono: ["JetBrains Mono", "ui-monospace", "SFMono-Regular", "Consolas", "monospace"],
      },
    },
  },
  plugins: [],
};
export default config;
