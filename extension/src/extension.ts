/**
 * Starts and stops the marimo runtime for one VS Code extension host.
 *
 * @module
 */
import { Layer, ManagedRuntime } from "effect";
import type * as vscode from "vscode";

import * as Main from "./Main.ts";
import * as ExtensionContext from "./platform/ExtensionContext.ts";

let disposeRuntime: (() => Promise<void>) | undefined;

/** Resolves once the extension has registered its commands, notebook services, and renderer messaging. */
export async function activate(context: vscode.ExtensionContext) {
  const runtime = ManagedRuntime.make(
    Main.layer.pipe(Layer.provide(ExtensionContext.layer(context))),
  );
  try {
    await runtime.context();
    disposeRuntime = runtime.dispose;
  } catch (error) {
    await runtime.dispose();
    throw error;
  }
}

/** Waits for notebook sessions and extension registrations to close. */
export async function deactivate() {
  const dispose = disposeRuntime;
  disposeRuntime = undefined;
  await dispose?.();
}
