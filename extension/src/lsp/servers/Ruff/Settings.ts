/**
 * Reads Ruff's editor settings for each workspace folder and for loose files.
 * @module
 */
import * as NodeOs from "node:os";

import { Config, Effect, FileSystem } from "effect";
import type * as vscode from "vscode";

import * as VsCode from "../../../platform/VsCode.ts";

/**
 * Builds the same initialization options as the Ruff extension.
 *
 * Each folder gets its own effective VS Code settings. A notebook outside
 * those folders inherits only user settings and extension defaults.
 * @see https://github.com/astral-sh/ruff-vscode/blob/main/src/common/settings.ts
 */
export const read = Effect.gen(function* () {
  const code = yield* VsCode.Service;
  const folders = yield* code.workspace.getWorkspaceFolders;
  const fs = yield* FileSystem.FileSystem;

  // Ruff launches one process from the shortest existing workspace path.
  let root = folders[0]?.uri;
  if (folders.length > 1) {
    const byLength = folders.toSorted(
      (a, b) => a.uri.fsPath.length - b.uri.fsPath.length,
    );
    for (const folder of byLength) {
      if (yield* Effect.isSuccess(fs.access(folder.uri.fsPath))) {
        root = folder.uri;
        break;
      }
    }
  }
  const cwd = root?.fsPath ?? process.cwd();
  const config = yield* code.workspace.getConfiguration("ruff", root);

  const expand = Effect.fnUntraced(function* (path: string, directory: string) {
    let expanded = path
      .replaceAll("${userHome}", NodeOs.homedir())
      .replaceAll("${cwd}", process.cwd())
      .replaceAll("${workspaceFolder}", directory);
    for (const folder of folders) {
      expanded = expanded.replaceAll(
        `\${workspaceFolder:${folder.name}}`,
        folder.uri.fsPath,
      );
    }
    for (const [variable, name] of expanded.matchAll(/\$\{env:([^}]+)\}/g)) {
      const value = yield* Config.String(name).pipe(
        Effect.orElseSucceed(() => ""),
      );
      expanded = expanded.replace(variable, value);
    }
    return expanded;
  });

  const serverSettings = Effect.fnUntraced(function* (
    folder?: vscode.WorkspaceFolder,
  ) {
    const settings = yield* code.workspace.getConfiguration(
      "ruff",
      folder?.uri,
    );
    const get = (key: string) => {
      if (folder) {
        return settings.get(key);
      }
      const values = settings.inspect(key);
      return values?.globalValue ?? values?.defaultValue;
    };

    let configuration = get("configuration");
    if (typeof configuration === "string") {
      if (folder) {
        configuration = yield* expand(configuration, folder.uri.fsPath);
      } else if (configuration.includes("${workspaceFolder")) {
        // A loose file has no folder against which Ruff can resolve this path.
        configuration = null;
      }
    }

    return {
      cwd: folder?.uri.fsPath ?? process.cwd(),
      workspace: folder?.uri.toString() ?? process.cwd(),
      configuration,
      configurationPreference: get("configurationPreference"),
      lineLength: get("lineLength"),
      exclude: get("exclude"),
      lint: {
        enable: get("lint.enable"),
        preview: get("lint.preview"),
        select: get("lint.select"),
        extendSelect: get("lint.extendSelect"),
        ignore: get("lint.ignore"),
      },
      format: {
        preview: get("format.preview"),
        backend: get("format.backend"),
      },
      codeAction: {
        disableRuleComment: get("codeAction.disableRuleComment"),
        fixViolation: get("codeAction.fixViolation"),
      },
      fixAll: get("fixAll"),
      organizeImports: get("organizeImports"),
      showSyntaxErrors: get("showSyntaxErrors"),
      logLevel: get("logLevel"),
      logFile: get("logFile"),
    };
  });

  return {
    cwd,
    root: root ?? code.Uri.file(cwd),
    path: yield* Effect.forEach(config.get<string[]>("path") ?? [], (path) =>
      expand(path, cwd),
    ),
    interpreter: yield* Effect.forEach(
      config.get<string[]>("interpreter") ?? [],
      (path) => expand(path, cwd),
    ),
    importStrategy: config.get<string>("importStrategy"),
    initializationOptions: {
      settings: yield* Effect.forEach(folders, (folder) =>
        serverSettings(folder),
      ),
      globalSettings: yield* serverSettings(),
    },
  };
});
