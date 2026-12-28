import js from "@eslint/js";
import security from "eslint-plugin-security";
import globals from "globals";
import tseslint from "typescript-eslint";

export default [
  {
    ignores: [
      "dist/**",
      "packages/*/dist/**",
      "cli/dist/**",
      "cli/node_modules/**",
      "node_modules/**",
      "coverage/**",
    ],
  },
  js.configs.recommended,
  security.configs.recommended,
  ...tseslint.configs.recommended.map((cfg) => ({
    ...cfg,
    files: ["**/*.ts"],
  })),
  {
    languageOptions: {
      ecmaVersion: 2024,
      sourceType: "commonjs",
      globals: {
        ...globals.node,
      },
    },
    rules: {
      "no-unused-vars": ["error", { argsIgnorePattern: "^_" }],
      "security/detect-object-injection": "off",
    },
  },
  {
    files: ["**/*.ts"],
    languageOptions: {
      sourceType: "module",
    },
    rules: {
      "no-unused-vars": "off",
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_" }],
    },
  },
  {
    files: ["eslint.config.mjs", "vitest.config.mts", "cli/scripts/*.mjs"],
    languageOptions: {
      sourceType: "module",
    },
  },
  {
    files: ["docs/perf/k6-smoke.js"],
    languageOptions: {
      sourceType: "module",
      globals: {
        __ENV: "readonly",
      },
    },
  },
  {
    files: ["cli/**/*.ts", "cli/scripts/*.mjs"],
    rules: {
      "security/detect-non-literal-fs-filename": "off",
    },
  },
];
