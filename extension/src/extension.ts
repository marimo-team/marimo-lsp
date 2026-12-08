import { Layer } from "effect";

import { makeExtension } from "./Main.ts";
import { LoggerLive } from "./platform/Logger.ts";
import * as OutputChannel from "./platform/OutputChannel.ts";
import * as VsCode from "./platform/VsCode.ts";
import * as PythonExtension from "./python/PythonExtension.ts";
import * as Telemetry from "./telemetry/Telemetry.ts";

export const { activate, deactivate } = makeExtension(
  Layer.empty.pipe(
    Layer.provideMerge(PythonExtension.layer),
    Layer.provide(LoggerLive),
    Layer.provide(OutputChannel.layer),
    // Below LoggerLive so the logger's error sink can come from Telemetry;
    // Telemetry's own construction therefore logs without it.
    Layer.provideMerge(Telemetry.layer),
    Layer.provideMerge(VsCode.layer),
  ),
  "All",
);
