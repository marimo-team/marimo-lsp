import * as NodeProcess from "node:process";

import tailwindcss from "@tailwindcss/vite";
import * as Vite from "vite-plus";

import stylesheet from "./scripts/vite-plugin-virtual-stylesheet.mts";

export default Vite.defineConfig({
  build: {
    outDir: "dist/renderer",
    // Shipped in: Electron 37.7, VSCode 1.106
    target: "chrome138",
    minify: NodeProcess.env.NODE_ENV === "production",
    sourcemap: NodeProcess.env.NODE_ENV === "development" ? "inline" : false,
    lib: {
      entry: { index: "./src/renderer/renderer.ts" },
      formats: ["es"],
    },
  },
  plugins: [tailwindcss(), stylesheet()],
  resolve: {
    dedupe: ["react", "react-dom", "jotai"],
    tsconfigPaths: true,
    alias: {
      "@/": "@marimo-team/frontend/unstable_internal/",
    },
  },
  define: {
    "process.env.NODE_ENV": JSON.stringify(NodeProcess.env.NODE_ENV),
    "import.meta.env.MODE": JSON.stringify("test"),
  },
  test: {
    include: ["tests/**/*.test.ts"],
    setupFiles: "./tests/lib/setup.ts",
  },
});
