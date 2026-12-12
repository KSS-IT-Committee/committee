import path from "node:path";

import type { NextConfig } from "next";

const MONOREPO_ROOT = path.join(__dirname, "..", "..");

const nextConfig: NextConfig = {
  // Monorepo: let Next trace / bundle files outside this app (the shared
  // library in packages/ and the hoisted root node_modules). The standalone
  // output then mirrors the repo layout: .next/standalone/apps/<app>/server.js.
  outputFileTracingRoot: MONOREPO_ROOT,
  turbopack: { root: MONOREPO_ROOT },
  transpilePackages: ["@kss/shared"],
  // Self-contained build output (.next/standalone + a minimal server.js) so the
  // Docker image ships only traced runtime deps; the runner uses
  // `node server.js` instead of `next start`.
  output: "standalone",
  cacheComponents: true,
  experimental: { authInterrupts: true },
  partialPrefetching: true,
  reactCompiler: true,
};

export default nextConfig;
