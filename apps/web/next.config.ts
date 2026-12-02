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
    return [{ source: "/api/:path*", destination: `${API_INTERNAL}/:path*` }];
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
