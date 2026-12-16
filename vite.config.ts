import * as Vite from "vite-plus";

export default Vite.defineConfig({
  test: {
    projects: ["extension", "packages/*"],
    coverage: {
      provider: "istanbul",
      reporter: ["text-summary", "json"],
      reportsDirectory: "extension/coverage/typescript-vitest",
      reportOnFailure: true,
      include: ["extension/src/**/*.{ts,tsx,mts}"],
      // The renderer runs in a separate webview, outside the extension host.
      exclude: ["**/*.d.ts", "**/renderer/**"],
    },
  },
  fmt: {
    experimentalSortImports: {},
    ignorePatterns: [".github", ".pre-commit-config.yaml", "docs", "pyproject.toml"],
    overrides: [{ files: ["extension/**"], options: { printWidth: 80 } }],
  },
  lint: {
    ignorePatterns: ["extension/tests/vscode/disabled"],
    categories: { correctness: "error", suspicious: "error", perf: "warn" },
    jsPlugins: ["./scripts/marimo-plugin.mjs"],
    plugins: [
      "typescript",
      "react",
      "import",
      // SAFETY: `effect-tsgo vp` loads an Oxlint build that registers this plugin.
      // Only the install-time patch adds it to Oxlint's type declarations.
      // @ts-expect-error The stock plugin union omits effecttsgo.
      "effecttsgo",
    ],
    rules: {
      // Platform and test APIs remain unstable within the pinned stable Effect release.
      "effecttsgo/unstable-api-usage": "off",
      "eslint/no-underscore-dangle": "off",
      "react/react-in-jsx-scope": "off",
      "import/extensions": ["error", "always", { ignorePackages: true }],
      "import/no-unassigned-import": ["error", { allow: ["**/*.css", "**/*.scss"] }],
      "marimo/vscode-type-only": "error",
      "marimo/no-at-imports": "error",
      "typescript/no-non-null-assertion": "error",
      "typescript/no-misused-spread": "off",
      "typescript/no-shadow": "off",
    },
    overrides: [
      {
        files: ["extension/src/**"],
        rules: { "marimo/effect-architecture": "error" },
      },
      {
        files: ["extension/**"],
        rules: {
          // VS Code and LSP adapters use structural values and protocol constants.
          "typescript/no-unsafe-class-instance-assignment": "off",
          "typescript/no-unsafe-enum-assignment": "off",
          // Some platform calls only need to distinguish failure from success.
          "effecttsgo/effect-try-without-catch": "off",
        },
      },
      {
        files: ["**/tests/**", "**/*.test.ts", "packages/tools/src/worker.ts"],
        // Workers and tests provide their own layers at the entry point.
        rules: { "effecttsgo/strict-effect-provide": "off" },
      },
    ],
    options: { typeAware: true, typeCheck: true },
  },
});
