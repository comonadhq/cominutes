import { fileURLToPath } from "node:url";
import { wgslTurbopackRule } from "@vgpu/wgsl/next";
import type { NextConfig } from "next";

const workspace = fileURLToPath(new URL("../..", import.meta.url));
const development = process.env.NODE_ENV === "development";

const policy = [
  "default-src 'self'",
  `script-src 'self' 'unsafe-inline'${development ? " 'unsafe-eval'" : ""}`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");

const config: NextConfig = {
  poweredByHeader: false,
  trailingSlash: false,
  agentRules: false,
  experimental: { agentUpgrade: false },
  transpilePackages: ["@cominutes/ui"],
  outputFileTracingRoot: workspace,
  turbopack: {
    root: workspace,
    rules: {
      "*.css": { loaders: ["@tailwindcss/turbopack"] },
      "*.wgsl": wgslTurbopackRule(),
      "*.tla": { type: "text" },
    },
  },
  async rewrites() {
    return [
      {
        source: "/js/script.js",
        destination:
          "https://plausible.io/js/script.outbound-links.file-downloads.js",
      },
      { source: "/api/event", destination: "https://plausible.io/api/event" },
    ];
  },
  async headers() {
    return [
      {
        source: "/(.*)",
        headers: [
          { key: "Content-Security-Policy", value: policy },
          { key: "Referrer-Policy", value: "no-referrer" },
          { key: "X-Content-Type-Options", value: "nosniff" },
        ],
      },
      {
        source: "/(.*)",
        has: [{ type: "host", value: "(?<host>.*\\.vercel\\.app)" }],
        headers: [{ key: "X-Robots-Tag", value: "noindex, nofollow" }],
      },
    ];
  },
};

export default config;
