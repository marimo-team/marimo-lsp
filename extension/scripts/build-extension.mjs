/**
 * Bundles the extension for the VS Code extension host.
 * @module
 */
import * as NodeFs from "node:fs";
import * as NodePath from "node:path";
import * as NodeUrl from "node:url";

import * as esbuild from "esbuild";

const extension = {
  entryPoints: ["src/extension.ts"],
  format: "esm",
  platform: "node",
  define: { "import.meta.env.DEV": "false" },
  external: ["vscode"],
  bundle: true,
};

function copyTools(directory) {
  const tools = NodePath.dirname(
    NodeUrl.fileURLToPath(import.meta.resolve("@marimo-team/tools")),
  );
  for (const name of ["worker-node.mjs", "marimo_wasm_bg.wasm"]) {
    NodeFs.copyFileSync(
      NodePath.join(tools, name),
      NodePath.join(directory, name),
    );
  }
}

if (import.meta.main) {
  await esbuild.build({
    ...extension,
    outdir: "dist",
    minify: true,
    sourcemap: true,
  });
  copyTools("dist");
}

/** Builds a separate test extension without overwriting the distributable bundle. */
export async function buildForCoverage() {
  const Instrument = await import("@vitest/istanbul-lib-instrument");
  const Vite = await import("vite-plus");
  const directory = NodeFs.mkdtempSync(
    NodePath.resolve(".vscode-test/coverage-"),
  );
  const manifest = JSON.parse(NodeFs.readFileSync("package.json", "utf8"));
  manifest.main = "./extension.js";
  NodeFs.writeFileSync(
    NodePath.join(directory, "package.json"),
    JSON.stringify(manifest),
  );
  for (const name of [
    "dist",
    "resources",
    "syntaxes",
    "language-configuration.json",
    "images",
  ]) {
    NodeFs.symlinkSync(NodePath.resolve(name), NodePath.join(directory, name));
  }

  const instrumenter = Instrument.createInstrumenter({
    esModules: true,
    coverageGlobalScope: "globalThis",
    coverageGlobalScopeFunc: false,
    ignoreLines: true,
  });
  await esbuild.build({
    ...extension,
    outfile: NodePath.join(directory, manifest.main),
    plugins: [
      {
        name: "istanbul",
        setup(build) {
          build.onLoad({ filter: /\.ts$/ }, async ({ path: file }) => {
            if (!file.startsWith(NodePath.resolve("src") + NodePath.sep)) {
              return undefined;
            }
            // Use the same TypeScript transform as Vitest so the counter locations match.
            const source = NodeFs.readFileSync(file, "utf8");
            const { code, map } = await Vite.transformWithOxc(source, file, {
              define: { "process.env.NODE_ENV": '"test"' },
            });
            return { contents: instrumenter.instrumentSync(code, file, map) };
          });
        },
      },
    ],
  });
  copyTools(directory);
  return directory;
}
