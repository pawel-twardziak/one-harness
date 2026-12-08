import { defineConfig } from "vitest/config";

// Unit tests only: integration tests (*.itest.ts) call real models and run via
// vitest.integration.config.ts (npm run test:integration).
export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    exclude: ["**/node_modules/**", "**/*.itest.ts"],
    passWithNoTests: true,
  },
});
