/**
 * Exposes the state and metadata of the extension VS Code activated.
 *
 * @module
 */
import { Context, Layer, Option, Schema } from "effect";
import type * as vscode from "vscode";

const ExtensionMode: typeof vscode.ExtensionMode = {
  Production: 1,
  Development: 2,
  Test: 3,
};

type State = Pick<
  vscode.ExtensionContext,
  "workspaceState" | "globalState" | "extensionUri"
>;

export interface Interface extends State {
  readonly development: boolean;
  readonly version: Option.Option<string>;
}

export class Service extends Context.Service<Service, Interface>()(
  "@marimo/ExtensionContext",
) {}

const decodePackage = Schema.decodeUnknownOption(
  Schema.Struct({ version: Schema.String }),
);

/** Reads the installed version from this activation's manifest. */
export const layer = (
  context: State &
    Pick<vscode.ExtensionContext, "extensionMode"> & {
      readonly extension: { readonly packageJSON: unknown };
    },
) =>
  Layer.succeed(
    Service,
    Service.of({
      workspaceState: context.workspaceState,
      globalState: context.globalState,
      extensionUri: context.extensionUri,
      development:
        context.extensionMode === ExtensionMode.Development ||
        context.extensionMode === ExtensionMode.Test,
      version: Option.map(
        decodePackage(context.extension.packageJSON),
        (pkg) => pkg.version,
      ),
    }),
  );
