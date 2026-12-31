import type { Metadata, Viewport } from "next";
import "./globals.css";
import { ProspectQueryProvider } from "@/components/ProspectQueryProvider";

export const metadata: Metadata = {
  title: "WarpBay Prospect — Lead Intelligence",
  description:
    "A private workspace to screen company websites, verify B2B event organizers, and manage qualified leads.",
  icons: { icon: "/warpbay-icon.svg" },
};

export const viewport: Viewport = {
  themeColor: [
    { media: "(prefers-color-scheme: dark)", color: "#111018" },
    { media: "(prefers-color-scheme: light)", color: "#faf9fd" },
  ],
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en" className="dark" suppressHydrationWarning>
      <body className="min-h-screen bg-canvas font-sans text-ink antialiased">
        <a
          href="#main-content"
          className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-[100] focus:rounded-lg focus:bg-accent-strong focus:px-3.5 focus:py-2 focus:text-xs focus:font-semibold focus:text-white focus:shadow-lg"
        >
          Skip to main content
        </a>
        <ProspectQueryProvider>{children}</ProspectQueryProvider>
      </body>
    </html>
  );
}
