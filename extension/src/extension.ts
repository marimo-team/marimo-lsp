import { Layer } from "effect";

import { makeExtension } from "./Main.ts";
import * as Logger from "./platform/Logger.ts";
import * as OutputChannel from "./platform/OutputChannel.ts";
import * as VsCode from "./platform/VsCode.ts";
import * as PythonExtension from "./python/PythonExtension.ts";
import * as Telemetry from "./telemetry/Telemetry.ts";

export const { activate, deactivate } = makeExtension(
  Layer.empty.pipe(
    Layer.provideMerge(PythonExtension.layer),
    Layer.provide(Logger.layer),
    Layer.provide(OutputChannel.layer),
    // Initialize telemetry before the logger so it can receive error reports.
    Layer.provideMerge(Telemetry.layer),
    Layer.provideMerge(VsCode.layer),
  ),
  "All",
);
