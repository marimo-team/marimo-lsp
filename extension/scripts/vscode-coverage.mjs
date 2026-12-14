import * as NodeFs from "node:fs";
import * as NodePath from "node:path";

import * as Coverage from "@vitest/istanbul-lib-coverage";
import * as SourceMaps from "@vitest/istanbul-lib-source-maps";

/** Saves the extension host's counters after the last Mocha suite. */
export async function mochaGlobalTeardown() {
  if (!globalThis.__coverage__) {
    throw new Error("The extension was not instrumented");
  }
  const coverage = Coverage.createCoverageMap(globalThis.__coverage__);
  const mapped =
    await SourceMaps.createSourceMapStore().transformCoverage(coverage);
  NodeFs.mkdirSync(NodePath.dirname(process.env.MARIMO_TEST_COVERAGE), {
    recursive: true,
  });
  NodeFs.writeFileSync(
    process.env.MARIMO_TEST_COVERAGE,
    JSON.stringify(mapped),
  );
}
