import path from "node:path";

import type { NextConfig } from "next";

const MONOREPO_ROOT = path.join(__dirname, "..", "..");

const nextConfig: NextConfig = {
  // Monorepo: let Next trace / bundle files outside this app (the shared
  // library in packages/ and the hoisted root node_modules). The standalone
  // output then mirrors the repo layout: .next/standalone/apps/<app>/server.js.
  outputFileTracingRoot: MONOREPO_ROOT,
  turbopack: { root: MONOREPO_ROOT },
  transpilePackages: ["@kss/shared", "@kss/db"],
  // Load `postgres` with plain Node require instead of bundling it, so the
  // standalone image ships it in node_modules/. scripts/add-uploader.mjs is run
  // inside the app container and needs to import it from there.
  serverExternalPackages: ["postgres"],
  // Self-contained build output (.next/standalone + a minimal server.js) so the
  // production Docker image ships only traced runtime deps.
  output: "standalone",
  // Private committee tool: browser source maps stay off (also Next's default,
  // pinned here so nobody flips it on by accident).
  productionBrowserSourceMaps: false,
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          // Never embeddable in another site.
          {
            key: "Content-Security-Policy",
            value: "frame-ancestors 'none'",
          },
          { key: "X-Frame-Options", value: "DENY" },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "same-origin" },
          { key: "X-Robots-Tag", value: "noindex, nofollow" },
        ],
      },
    ];
  },
};

export default nextConfig;
