import * as NodeFs from "node:fs";
import * as NodeProcess from "node:process";

import * as Vite from "vite-plus";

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
  test: {
    include: ["tests/**/*.test.ts"],
    setupFiles: "./tests/lib/setup.ts",
  },
});
