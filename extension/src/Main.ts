/**
 * Assembles the services that open, run, and save marimo notebooks in VS Code.
 *
 * @module
 */
import { NodeServices, NodeWorker } from "@effect/platform-node";
import * as MarimoTools from "@marimo-team/tools";
import { Layer, References } from "effect";
import { FetchHttpClient } from "effect/http";

import * as Commands from "./binding/Commands.ts";
import * as LanguageServers from "./binding/LanguageServers.ts";
import * as Controllers from "./binding/notebook/Controllers.ts";
import * as GraphDiagnostics from "./binding/notebook/GraphDiagnostics.ts";
import * as Host from "./binding/notebook/Host.ts";
import * as OpenNotebooks from "./binding/notebook/OpenNotebooks.ts";
import * as Renderer from "./binding/notebook/Renderer.ts";
import * as Serializer from "./binding/notebook/Serializer.ts";
import * as Source from "./binding/notebook/Source.ts";
import * as Kernel from "./host/notebook/Kernel.ts";
import * as Debug from "./platform/Debug.ts";
import * as Logger from "./platform/Logger.ts";
import * as OutputChannel from "./platform/OutputChannel.ts";
import * as VsCode from "./platform/VsCode.ts";
import * as Environments from "./python/Environments.ts";
import * as Telemetry from "./telemetry/Telemetry.ts";

/** Registers commands, notebook services, and language features for one VS Code window. */
export const bindings = Layer.mergeAll(
  Commands.layer.pipe(Layer.provide(LanguageServers.layer)),
  GraphDiagnostics.layer,
  Serializer.layer,
  Source.layer,
  Renderer.layer,
).pipe(
  Layer.provide(Controllers.layer),
  Layer.provide(OpenNotebooks.layer),
  Layer.provide(Host.layerWithSessions),
  Layer.provide(
    MarimoTools.layerWorker.pipe(Layer.provide(NodeWorker.layerPlatform)),
  ),
  Layer.provide(Kernel.layer),
  Layer.provide(NodeServices.layer),
  Layer.provide(FetchHttpClient.layer),
  Layer.provide(Logger.layer),
  Layer.provide(OutputChannel.layer),
);

/** Supplies the extension host integrations for one activation. */
export const layer = bindings.pipe(
  Layer.provide([Debug.layer, Environments.layer, Telemetry.layer]),
  Layer.provide(VsCode.layer),
  Layer.provide(Layer.succeed(References.MinimumLogLevel, "All")),
);
