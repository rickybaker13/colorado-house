import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Machine-readable discovery files for AI agents and payment indexers.
  async rewrites() {
    return [
      { source: "/.well-known/x402", destination: "/api/well-known/x402" },
      { source: "/.well-known/mcp.json", destination: "/api/well-known/mcp" },
      { source: "/.well-known/receipt-keys.json", destination: "/api/well-known/receipt-keys" },
    ];
  },
  turbopack: {
    root: ".",
  },
  images: {
    qualities: [75, 85, 90],
    remotePatterns: [
      {
        protocol: "https",
        hostname: "images.unsplash.com",
      },
      {
        protocol: "https",
        hostname: "images.pexels.com",
      },
      {
        protocol: "https",
        hostname: "hcjtqfpjprxebotaqegz.supabase.co",
      },
    ],
  },
};

export default nextConfig;
