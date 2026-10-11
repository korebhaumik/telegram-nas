import type { MetadataRoute } from "next";

export const dynamic = "force-static";

export default function manifest(): MetadataRoute.Manifest {
  return {
    id: "/",
    name: "Telegram NAS · Your personal vault",
    short_name: "Telegram NAS",
    description: "Your personal NAS vault, backed by Telegram.",
    start_url: "/",
    scope: "/",
    display: "standalone",
    background_color: "#0a1114",
    theme_color: "#0a1114",
    icons: [
      { src: "/icons/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
      { src: "/icons/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
      { src: "/icons/icon-maskable.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
    ],
  };
}
