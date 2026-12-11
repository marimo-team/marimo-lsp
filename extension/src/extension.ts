import { Layer, ManagedRuntime } from "effect";

import * as Main from "./Main.ts";
import * as ExtensionContext from "./platform/ExtensionContext.ts";

let disposeRuntime: (() => Promise<void>) | undefined;

export async function activate(context: ExtensionContext.Interface) {
  const runtime = ManagedRuntime.make(
    Main.layer.pipe(
      Layer.provide(Layer.succeed(ExtensionContext.Service, context)),
    ),
  );
  try {
    await runtime.context();
    disposeRuntime = runtime.dispose;
  } catch (error) {
    await runtime.dispose();
    throw error;
  }
}

export async function deactivate() {
  const dispose = disposeRuntime;
  disposeRuntime = undefined;
  await dispose?.();
}
