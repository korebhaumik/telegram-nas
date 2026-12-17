import type { Metadata, Viewport } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import "./globals.css";

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

export const metadata: Metadata = {
  title: "Telegram-NAS | Encrypted Cloud Storage",
  description: "Backend-managed encrypted storage backed by Telegram",
  referrer: "no-referrer",
  applicationName: "Telegram NAS",
  appleWebApp: { capable: true, statusBarStyle: "black-translucent", title: "Telegram NAS" },
  robots: { index: false, follow: false },
  icons: {
    icon: [
      { url: "/icon.svg", type: "image/svg+xml" },
      { url: "/favicon.ico", sizes: "any" },
    ],
    shortcut: "/icon.svg",
    apple: [{ url: "/icons/apple-touch-icon.png", sizes: "180x180", type: "image/png" }],
  },
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
  colorScheme: "dark",
  themeColor: "#0a1114",
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html
      lang="en"
      className={`${geistSans.variable} ${geistMono.variable} dark h-full antialiased`}
    >
      <body className="min-h-full flex flex-col bg-[#0a1114] text-neutral-100 selection:bg-emerald-500/30 selection:text-emerald-200">
        <div className="ambient-glow" aria-hidden="true" />
        <div className="ambient-dots" aria-hidden="true" />
        <div className="ambient-orbit" aria-hidden="true"><div className="orbit-ring ring-one" /><div className="orbit-ring ring-two" /><div className="orbit-ring ring-three" /></div>
        <div className="relative z-10 flex-1 flex">{children}</div>
      </body>
    </html>
  );
}
