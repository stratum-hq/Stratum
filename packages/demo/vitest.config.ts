import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "jsdom",
    globals: true,
    include: ["web/src/**/*.test.{ts,tsx}"],
    setupFiles: ["web/src/test-setup.ts"],
    // A slow CI runner needs more than the default 5 seconds for the Dashboard tests.
    testTimeout: 30_000,
  },
});
