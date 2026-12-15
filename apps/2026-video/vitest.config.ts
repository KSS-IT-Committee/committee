import path from "node:path";
import { fileURLToPath } from "node:url";

import { defineConfig } from "vitest/config";

const dirname = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  test: {
    environment: "node",
    include: ["**/*.test.ts"],
    exclude: ["node_modules/**", ".next/**", "drizzle/**"],
    clearMocks: true,
    restoreMocks: true,
    unstubEnvs: true,
  },
  resolve: {
    alias: [
      {
        find: "server-only",
        replacement: path.resolve(dirname, "test/stubs/server-only.ts"),
      },
      { find: /^@\/(.*)$/, replacement: path.resolve(dirname, "$1") },
    ],
  },
});
