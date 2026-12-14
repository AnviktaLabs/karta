import { defineConfig } from "vitest/config";

export default defineConfig({
  cacheDir: "node_modules/.vite",
  test: {
    include: ["bench/mock-portals/**/*.test.ts"],
    environment: "node",
    testTimeout: 30_000,
  },
});
