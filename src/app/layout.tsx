import type { Metadata, Viewport } from "next";
import { Poppins } from "next/font/google";
import "./globals.css";
// Area stylesheets, after the global one (they may override it).
import "./css/admin-apps.css";
import "./css/compose-settings.css";
import "./css/chat.css";
import "./css/streams-polls.css";
import "./css/ui-extras.css";
import "./css/smart-views.css";

// Self-hosted at build time by next/font (no runtime request to Google).
const poppins = Poppins({ subsets: ["latin"], weight: ["300", "400", "500", "600"], display: "swap", variable: "--font-poppins" });

export const metadata: Metadata = {
  title: "Bishnoi", description: "Business email, calendar and collaboration",
  // Added to the iPhone / iPad Home Screen it runs as an app (and can receive push notifications).
  appleWebApp: { capable: true, title: "Bishnoi", statusBarStyle: "default" },
};
export const viewport: Viewport = { width: "device-width", initialScale: 1, themeColor: "#0566f2" };

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={poppins.variable} suppressHydrationWarning>
      <body>{children}</body>
    </html>
  );
}
