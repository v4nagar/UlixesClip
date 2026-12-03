import type { NextConfig } from "next";

const API_INTERNAL = process.env.API_INTERNAL_URL ?? "http://127.0.0.1:4000";

/**
 * The browser talks only to this origin; /api/* is proxied to the API so cookies are
 * first-party and no internal hostnames ever reach the browser (spec §3).
 */
const config: NextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  async rewrites() {
    // Only the browser-facing surface is proxied: the versioned API and signed media. Operational endpoints
    // (/health, /ready, /metrics) stay on the internal address.
    return [
      { source: "/api/v1/:path*", destination: `${API_INTERNAL}/v1/:path*` },
      { source: "/api/storage/:path*", destination: `${API_INTERNAL}/storage/:path*` },
    ];
  },
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "same-origin" },
          { key: "X-Frame-Options", value: "DENY" },
        ],
      },
    ];
  },
};

export default config;
