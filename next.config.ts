import type { NextConfig } from "next";
import { contentSecurityPolicy } from "./src/lib/content-security-policy";

const nextConfig: NextConfig = {
  devIndicators: false,
  poweredByHeader: false,
  async redirects() {
    return [
      {
        source: "/:path*",
        has: [{ type: "host", value: "relay.stellarsteader.com" }],
        destination: "https://stellarrelay.app/:path*",
        permanent: true,
      },
      {
        source: "/:path*",
        has: [{ type: "host", value: "www.relay.stellarsteader.com" }],
        destination: "https://stellarrelay.app/:path*",
        permanent: true,
      },
    ];
  },
  async rewrites() {
    return [{ source: "/openapi.json", destination: "/api/v1/openapi.json" }];
  },
  async headers() {
    return [
      {
        source: "/(.*)",
        headers: [
          {
            key: "Link",
            value:
              '</agent.md>; rel="describedby"; type="text/markdown", </llms.txt>; rel="help"; type="text/plain", </api/v1/openapi.json>; rel="service-desc"; type="application/json"',
          },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "no-referrer" },
          { key: "X-Frame-Options", value: "DENY" },
          {
            key: "Permissions-Policy",
            value: "camera=(), microphone=(), geolocation=()",
          },
        ],
      },
      {
        // Everything else gets its policy, with a nonce, from src/proxy.ts.
        source: "/(api/.*|_next/static/.*|_next/image)",
        headers: [{ key: "Content-Security-Policy", value: contentSecurityPolicy() }],
      },
      {
        // Everything except the content-hashed build assets, which Next.js marks immutable.
        source: "/((?!_next/static/).*)",
        headers: [{ key: "Cache-Control", value: "private, no-store" }],
      },
    ];
  },
};
export default nextConfig;
