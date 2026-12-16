/**
 * Builds marimo's output components and the declarations used by the renderer.
 * @module
 */
import * as NodeFs from "node:fs";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";

import tailwindcss from "@tailwindcss/vite";
import * as Vite from "vite-plus";

const root = import.meta.dirname;
const { NODE_ENV = "production" } = NodeProcess.env;

if (!NodeProcess.argv.includes("--types-only")) {
  await Vite.build({
    root,
    configFile: false,
    plugins: [tailwindcss()],
    resolve: { dedupe: ["react", "react-dom", "jotai"], tsconfigPaths: true },
    define: {
      "process.env.NODE_ENV": JSON.stringify(NODE_ENV),
      "import.meta.env.MODE": JSON.stringify("test"),
    },
    build: {
      target: "chrome138",
      minify: false,
      sourcemap: NODE_ENV === "development" ? "inline" : false,
      lib: { entry: "index.ts", formats: ["es"], fileName: "index" },
    },
  });
}

// Type checks only need the public signatures, even before the first build.
const entry = NodePath.join(root, "src/marimo-frontend.tsx");
const { declaration } = await Vite.transformWithOxc(
  NodeFs.readFileSync(entry, "utf8"),
  entry,
  { typescript: { declaration: {} } },
);
if (!declaration) throw new Error("Oxc did not emit the frontend declarations");
NodeFs.mkdirSync(NodePath.join(root, "dist"), { recursive: true });
NodeFs.writeFileSync(NodePath.join(root, "dist/index.d.ts"), declaration);
