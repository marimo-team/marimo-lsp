import * as NodeFs from "node:fs";
import * as NodePath from "node:path";

import * as Instrument from "@vitest/istanbul-lib-instrument";
import * as Vite from "vite-plus";

/** Builds a separate test extension without overwriting the distributable bundle. */
export async function buildForCoverage() {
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
  const src = Vite.normalizePath(NodePath.resolve("src")) + "/";
  const builder = await Vite.createBuilder({
    environments: {
      extension: {
        build: { outDir: directory, minify: false, sourcemap: false },
      },
    },
    plugins: [
      {
        name: "istanbul",
        enforce: "pre",
        async transform(source, id) {
          if (!id.startsWith(src) || !id.endsWith(".ts")) return undefined;
          // Match Vitest's transform before bundling can move the counters.
          const { code, map } = await Vite.transformWithOxc(source, id, {
            define: { "process.env.NODE_ENV": '"test"' },
          });
          return instrumenter.instrumentSync(code, id, map);
        },
      },
    ],
  });
  await builder.build(builder.environments.extension);
  return directory;
}
