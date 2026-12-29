import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "WarpBay — Lead Intelligence",
  description:
    "Screen company websites, identify real B2B conference & exhibition organizers, match email domains, and export clean qualified leads.",
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en" className="dark">
      <body className="min-h-screen bg-canvas font-sans text-ink antialiased">
        {children}
      </body>
    </html>
  );
}
