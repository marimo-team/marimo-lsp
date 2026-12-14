/**
 * Bundles the extension for the VS Code extension host.
 * @module
 */
import fs from "node:fs";
import path from "node:path";

import { build } from "esbuild";

const extension = {
  entryPoints: ["src/extension.ts"],
  format: "cjs",
  platform: "node",
  define: { "import.meta.env.DEV": "false" },
  external: ["vscode"],
  bundle: true,
};

if (import.meta.main) {
  await build({ ...extension, outdir: "dist", minify: true, sourcemap: true });
}

/** Builds a separate test extension without overwriting the distributable bundle. */
export async function buildForCoverage() {
  const { createInstrumenter } =
    await import("@vitest/istanbul-lib-instrument");
  const { transformWithOxc } = await import("vite");
  const directory = fs.mkdtempSync(path.resolve(".vscode-test/coverage-"));
  const manifest = JSON.parse(fs.readFileSync("package.json", "utf8"));
  manifest.main = "./extension.js";
  fs.writeFileSync(
    path.join(directory, "package.json"),
    JSON.stringify(manifest),
  );
  for (const name of [
    "dist",
    "resources",
    "syntaxes",
    "language-configuration.json",
    "images",
  ]) {
    fs.symlinkSync(path.resolve(name), path.join(directory, name));
  }

  const instrumenter = createInstrumenter({
    esModules: true,
    coverageGlobalScope: "globalThis",
    coverageGlobalScopeFunc: false,
    ignoreLines: true,
  });
  await build({
    ...extension,
    outfile: path.join(directory, manifest.main),
    plugins: [
      {
        name: "istanbul",
        setup(build) {
          build.onLoad({ filter: /\.ts$/ }, async ({ path: file }) => {
            if (!file.startsWith(path.resolve("src") + path.sep)) {
              return undefined;
            }
            // Use the same TypeScript transform as Vitest so the counter locations match.
            const source = fs.readFileSync(file, "utf8");
            const { code, map } = await transformWithOxc(source, file, {
              define: { "process.env.NODE_ENV": '"test"' },
            });
            return { contents: instrumenter.instrumentSync(code, file, map) };
          });
        },
      },
    ],
  });
  return directory;
}
