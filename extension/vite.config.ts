import * as NodeFs from "node:fs";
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
      generateBundle() {
        const tools = import.meta.resolve("@marimo-team/tools");
        for (const fileName of ["worker-node.mjs", "marimo_wasm_bg.wasm"]) {
          this.emitFile({
            type: "asset",
            fileName,
            source: NodeFs.readFileSync(new URL(fileName, tools)),
          });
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
