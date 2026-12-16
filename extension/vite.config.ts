import * as NodeFs from "node:fs";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";

import tailwindcss from "@tailwindcss/vite";
import * as Vite from "vite-plus";

import stylesheet from "./scripts/vite-plugin-virtual-stylesheet.mts";

export default Vite.defineConfig({
  // Build both environments when running `vp build`.
  builder: {},
  environments: {
    client: {
      build: {
        outDir: "dist/renderer",
        // Shipped in: Electron 37.7, VSCode 1.106
        target: "chrome138",
        minify: NodeProcess.env.NODE_ENV === "production",
        sourcemap:
          NodeProcess.env.NODE_ENV === "development" ? "inline" : false,
        lib: {
          entry: { index: "./src/renderer/renderer.ts" },
          formats: ["es"],
        },
      },
      define: {
        "process.env.NODE_ENV": JSON.stringify(NodeProcess.env.NODE_ENV),
        "import.meta.env.MODE": JSON.stringify("test"),
      },
    },
    extension: {
      input: "src/extension.ts",
      resolve: { noExternal: true },
      build: {
        // The renderer also writes to dist/.
        emptyOutDir: false,
        minify: true,
        sourcemap: true,
        rolldownOptions: {
          external: ["vscode"],
          output: { codeSplitting: false },
        },
      },
    },
  },
  plugins: [
    tailwindcss(),
    stylesheet(),
    {
      name: "notebook-tools",
      applyToEnvironment: ({ name }) => name === "extension",
      writeBundle() {
        const tools = import.meta.resolve("@marimo-team/tools");
        const { outDir } = this.environment.config.build;
        for (const name of ["worker-node.mjs", "marimo_wasm_bg.wasm"]) {
          NodeFs.copyFileSync(
            new URL(name, tools),
            NodePath.join(outDir, name),
          );
        }
      },
    },
  ],
  resolve: {
    dedupe: ["react", "react-dom", "jotai"],
    tsconfigPaths: true,
    alias: {
      "@/": "@marimo-team/frontend/unstable_internal/",
    },
  },
  test: {
    include: ["tests/**/*.test.ts"],
    setupFiles: "./tests/lib/setup.ts",
  },
});
