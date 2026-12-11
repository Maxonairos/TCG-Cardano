import { defineConfig } from "vitest/config";

// The devnet end-to-end suite submits real transactions, so the default 5s
// test timeout is far too tight; the suite self-skips when no devnet is up.
export default defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
    testTimeout: 300_000,
    hookTimeout: 300_000,
  },
});
