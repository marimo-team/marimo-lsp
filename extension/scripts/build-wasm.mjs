// @ts-check
/** Package marimo and the codec with Pyodide so opening a notebook works offline. */
import * as NodeChildProcess from "node:child_process";
import * as NodeFs from "node:fs";
import * as NodeOs from "node:os";
import * as NodePath from "node:path";
import * as NodeUrl from "node:url";

import { loadPyodide, version } from "pyodide";

const extensionDir = NodePath.dirname(
  NodeUrl.fileURLToPath(new URL("../package.json", import.meta.url)),
);
const repositoryDir = NodePath.dirname(extensionDir);
const pyodideDir = NodePath.dirname(
  NodeUrl.fileURLToPath(import.meta.resolve("pyodide")),
);
const outputDir = NodePath.join(extensionDir, "bundled", "wasm");
const uvCacheDir = NodePath.join(NodeOs.tmpdir(), "marimo-lsp-uv-cache");
const runtimeFiles = [
  "pyodide.js",
  "pyodide.asm.mjs",
  "pyodide.asm.wasm",
  "pyodide-lock.json",
  "python_stdlib.zip",
];

try {
  using temp = NodeFs.mkdtempDisposableSync(
    NodePath.join(NodeOs.tmpdir(), "marimo-lsp-wasm-"),
  );
  const buildDir = temp.path;
  NodeFs.rmSync(outputDir, { recursive: true, force: true });
  NodeFs.mkdirSync(outputDir, { recursive: true });
  for (const filename of runtimeFiles) {
    NodeFs.copyFileSync(
      NodePath.join(pyodideDir, filename),
      NodePath.join(outputDir, filename),
    );
  }

  NodeChildProcess.execFileSync(
    "uv",
    ["build", "--wheel", "--out-dir", buildDir],
    {
      cwd: repositoryDir,
      env: { ...process.env, UV_CACHE_DIR: uvCacheDir },
      stdio: "inherit",
    },
  );
  const wheel = NodeFs.readdirSync(buildDir).find(
    (filename) =>
      filename.startsWith("marimo_lsp-") && filename.endsWith(".whl"),
  );
  if (wheel === undefined) throw new Error("uv did not produce a wheel");

  const pyodide = await loadPyodide({
    indexURL: pyodideDir,
    packageBaseUrl: `https://cdn.jsdelivr.net/pyodide/v${version}/full/`,
    packageCacheDir: NodePath.join(buildDir, "package-cache"),
  });
  // Let micropip resolve a WASM wheel for msgspec from marimo-base's requirements.
  await pyodide.loadPackage(["micropip", "narwhals", "pyyaml"]);

  // Stage the wheel in Pyodide. micropip misreads Windows drive letters and
  // percent escapes in file: URLs that point to the host filesystem.
  pyodide.FS.writeFile(
    `/${wheel}`,
    NodeFs.readFileSync(NodePath.join(buildDir, wheel)),
  );
  using micropip = pyodide.pyimport("micropip");
  await micropip.install(`emfs:/${wheel}`);

  pyodide.runPython(`
from pathlib import Path
import shutil
import sysconfig

site_packages = Path(sysconfig.get_path("purelib"))
excluded = ("micropip", "jedi", "parso", "pygments", "docutils")
for package in excluded:
    shutil.rmtree(site_packages / package, ignore_errors=True)
    for metadata in site_packages.glob(f"{package}-*.dist-info"):
        shutil.rmtree(metadata)

if list(site_packages.glob("marimo-*.dist-info")):
    raise RuntimeError("The bundle must not contain the full marimo distribution")

# Exercise the codec after pruning, before Turbo caches the bundle.
from marimo_lsp import codec
codec.encode(codec.decode("", "notebook.py"), "notebook.py")

shutil.make_archive("/marimo-lsp-site-packages", "zip", site_packages)
`);
  NodeFs.writeFileSync(
    NodePath.join(outputDir, "site-packages.zip"),
    pyodide.FS.readFile("/marimo-lsp-site-packages.zip"),
  );
  console.log(`Built the Pyodide bundle in ${outputDir}`);
} catch (error) {
  // Pyodide's uncaught errors include its entire minified runtime source,
  // which can bury the Python exception in CI's truncated output.
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
