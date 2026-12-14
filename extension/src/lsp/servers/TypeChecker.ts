/**
 * Runs a notebook session alongside an installed Python type checker extension.
 * @module
 */
import * as NodeOs from "node:os";
import * as NodePath from "node:path";

import { Effect, Layer, Option, type Schema, Stream } from "effect";
import { ChildProcess } from "effect/process";
import type * as vscode from "vscode";

import * as OpenNotebooks from "../../binding/notebook/OpenNotebooks.ts";
import * as VsCode from "../../platform/VsCode.ts";
import * as Environments from "../../python/Environments.ts";
import * as LanguageServer from "../client/LanguageServer.ts";
import * as Executable from "./Executable.ts";

/** Describes how a VS Code extension launches and configures its type checker. */
export interface Options {
  /** The executable name and the VS Code section containing launch settings. */
  readonly name: string;
  /** The VS Code extension that supplies the bundled executable. */
  readonly extensionId: string;
  /** Directory containing the executable, relative to the extension root. */
  readonly bundledDirectory: string;
  /** The section the server requests through `workspace/configuration`. */
  readonly configurationSection: string;
  /** Checks whether the user has enabled notebook support. */
  readonly isEnabled?: (config: vscode.WorkspaceConfiguration) => boolean;
  /** Reads the executable preferences and server arguments from the launch settings. */
  readonly getCommand: (config: vscode.WorkspaceConfiguration) => Effect.Effect<
    {
      readonly path?: string;
      readonly useBundled: boolean;
      readonly interpreter?: string;
      readonly fallbackEnvironment?: string;
      readonly searchPath: boolean;
      readonly args: readonly string[];
    },
    Schema.SchemaError
  >;
  /** Selects the settings to return for the requested scope and active interpreter. */
  readonly getServerSettings: (
    config: vscode.WorkspaceConfiguration,
    environment: Environments.Environment | undefined,
  ) => unknown;
}

/**
 * Runs a notebook language server when its VS Code extension is installed.
 *
 * The first open marimo notebook starts the server. Closing the last one
 * releases its process and providers. Changes to folders, settings, or
 * the selected interpreter replace the session.
 */
export const layer = (options: Options) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const code = yield* VsCode.Service;
      const extension = yield* code.subscribeExtensionPath(options.extensionId);

      const notebooks = yield* OpenNotebooks.Service;
      const python = yield* Environments.Service;
      const configurationChanges =
        yield* code.workspace.subscribeConfigurationChanges;
      const folderChanges =
        yield* code.workspace.subscribeWorkspaceFolderChanges;
      const executableName =
        process.platform === "win32" ? options.name + ".exe" : options.name;

      const watchEnvironment = Effect.fnUntraced(function* (
        cwd: string,
        extensionPath: string,
      ) {
        const bundledPath = NodePath.join(
          extensionPath,
          options.bundledDirectory,
          executableName,
        );
        const root = code.Uri.file(cwd);
        if (options.isEnabled) {
          const settings = yield* code.workspace.getConfiguration(
            options.configurationSection,
            root,
          );
          if (!options.isEnabled(settings)) return;
        }
        const launchSettings = yield* code.workspace.getConfiguration(
          options.name,
          root,
        );
        const command = yield* options.getCommand(launchSettings);
        const expand = (path: string) =>
          path
            .replaceAll("${workspaceFolder}", cwd)
            .replace(/^~(?=[/\\]|$)/, NodeOs.homedir());

        const runServer = Effect.fnUntraced(function* (
          environment: Environments.Environment | undefined,
        ) {
          let executable = bundledPath;
          if (command.path) {
            executable = expand(command.path);
          } else if (!command.useBundled) {
            const interpreter =
              command.interpreter ||
              environment?.command.executable ||
              command.fallbackEnvironment;
            executable =
              (yield* Executable.find(executableName, {
                interpreter: interpreter
                  ? NodePath.resolve(cwd, expand(interpreter))
                  : undefined,
                searchPath: command.searchPath,
              })) ?? bundledPath;
          }
          yield* LanguageServer.run({
            fallbackWorkspace: {
              name: NodePath.basename(cwd),
              uri: root.toString(),
            },
            command: ChildProcess.make(executable, command.args, { cwd }),
            resolveConfiguration: Effect.fnUntraced(function* ({
              section,
              scopeUri,
            }) {
              if (section !== options.configurationSection) return undefined;
              const config = yield* code.workspace.getConfiguration(
                section,
                scopeUri ? code.Uri.parse(scopeUri) : root,
              );
              return options.getServerSettings(config, environment);
            }),
          }).pipe(
            Effect.ignore({
              log: "Error",
              message: "Type checker stopped",
            }),
            Effect.annotateLogs({ server: options.name }),
          );
        });
        yield* python.selection(root).pipe(
          Stream.map((selection) =>
            Option.getOrUndefined(selection.environment),
          ),
          Stream.changes,
          Stream.switchMap((environment) =>
            Stream.fromEffectDrain(runServer(environment)),
          ),
          Stream.runDrain,
        );
      });

      const sessions = (extensionPath: string) =>
        notebooks.changes.pipe(
          Stream.mapEffect(
            Effect.fnUntraced(function* (documents) {
              if (documents.length === 0) return undefined;
              const [folder] = yield* code.workspace.getWorkspaceFolders;
              if (folder) return folder.uri.fsPath;

              // The extension host can start in /. Give loose files their own
              // root and keep untitled notebooks within the extension directory.
              const file = documents.find(
                (document) => document.uri.scheme === "file",
              );
              return file ? NodePath.dirname(file.uri.fsPath) : extensionPath;
            }),
          ),
          Stream.changes,
          Stream.switchMap((cwd) =>
            cwd === undefined
              ? Stream.empty
              : Stream.fromEffectDrain(
                  watchEnvironment(cwd, extensionPath).pipe(
                    Effect.ignore({
                      log: "Error",
                      message: "Invalid type checker settings",
                    }),
                  ),
                ),
          ),
        );

      yield* configurationChanges.pipe(
        Stream.filter(
          (event) =>
            event.affectsConfiguration(options.name) ||
            event.affectsConfiguration(options.configurationSection),
        ),
        Stream.merge(folderChanges),
        Stream.prepend([undefined]),
        Stream.zipLatest(extension),
        Stream.switchMap(([, path]) => (path ? sessions(path) : Stream.empty)),
        Stream.runDrain,
        Effect.forkScoped,
      );
    }),
  );
