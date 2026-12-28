import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts", "packages/*/test/**/*.test.ts", "cli/test/**/*.test.ts"],
    environment: "node",
    testTimeout: 30000,
    hookTimeout: 30000,
    retry: 0,
    coverage: {
      provider: "v8",
      reporter: ["text", "json-summary"],
      include: ["src/**/*.ts"],
      exclude: [
        "src/server.ts",
        "src/worker.ts",
        "src/jobs/run*.ts",
        "src/db/run*.ts",
        "src/types/**",
      ],
      thresholds: {
        lines: 70,
        statements: 70,
        functions: 70,
      },
    },
  },
});
