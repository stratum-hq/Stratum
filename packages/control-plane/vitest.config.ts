import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/__tests__/**/*.test.ts"],
    env: {
      JWT_SECRET: "test-jwt-secret-for-unit-tests",
      // The server needs the variable. Port 1 refuses each connection.
      DATABASE_ADMIN_URL: "postgres://stratum_admin@127.0.0.1:1/stratum",
    },
  },
});
