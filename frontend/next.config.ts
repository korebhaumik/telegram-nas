import type { NextConfig } from "next";

const isExport = process.env.NEXT_EXPORT === "true";
const backendUrl = (process.env.BACKEND_URL || process.env.NEXT_PUBLIC_API_URL || "http://127.0.0.1:8080").replace(/\/+$/, "");

const nextConfig: NextConfig = {
  reactStrictMode: true,
  output: isExport ? "export" : undefined,
};

// Static exports cannot proxy API requests; the backend serves the export directly.
if (!isExport) nextConfig.rewrites = async () => [
  { source: "/api/:path*", destination: `${backendUrl}/api/:path*` },
];

export default nextConfig;
